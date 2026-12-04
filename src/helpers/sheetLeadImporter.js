/**
 * Live per-user Google Sheet -> CRM lead import.
 *
 * Each linked user has their own sheet with this layout (row 1 = headers):
 *   A Contact Name | B Business Name | C Phone | D City | E Industry | F Services Required | G Social Links
 *   H CRM Status   | I Lead ID       | J Imported At          (written by the CRM)
 *
 * Every minute a completed row (A-F filled) that has no status yet is turned into a lead owned by the sheet's user.
 * A row is imported only after it has been unchanged for two checks in a row, so half-typed rows are not imported.
 */
const db = require('../config/db');
const A = require('./leadAccess');
const sheetSync = require('../controllers/googleSheetSync.controller');

const SERVICE_OPTIONS = [
  'Social Media Marketing', 'Personal Branding', 'Search Engine Optimization',
  'Performance Marketing', 'Influencer Marketing', 'Website Development',
  'Brandings & Design',
];

const HEADERS = [
  'Contact Name', 'Business Name', 'Phone', 'City', 'Industry', 'Services Required', 'Social Links',
  'CRM Status', 'Lead ID', 'Imported At',
];
const REQUIRED = [
  [0, 'Contact Name'], [1, 'Business Name'], [2, 'Phone'], [3, 'City'], [4, 'Industry'], [5, 'Services Required'],
];

const stableSeen = new Map();   // "linkId:row" -> hash seen on the previous check
const errorHash = new Map();    // "linkId:row" -> hash that already produced an error
let running = false;

const cell = (row, i) => String(row[i] ?? '').trim();
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const istNow = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });

/** Accepts a full Google Sheets URL or a bare id */
function parseSpreadsheetId(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  return /^[a-zA-Z0-9-_]{20,}$/.test(s) ? s : null;
}

function detectPlatform(url) {
  const u = url.toLowerCase();
  if (u.includes('linkedin')) return 'LinkedIn';
  if (u.includes('instagram')) return 'Instagram';
  if (u.includes('facebook') || u.includes('fb.com')) return 'Facebook';
  if (u.includes('twitter') || u.includes('x.com')) return 'Twitter';
  if (u.includes('youtube')) return 'YouTube';
  return 'Website';
}

function parseSocialLinks(text) {
  return String(text || '')
    .split(/[\s,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => /^(https?:\/\/|www\.)|\.[a-z]{2,}(\/|$)/i.test(s))
    .map((url) => ({ platform: detectPlatform(url), url }));
}

async function getIndustries() {
  try {
    const [rows] = await db.query('SELECT name FROM pitch_deck_industries WHERE is_active = 1 ORDER BY sort_order, name');
    return rows.map((r) => r.name);
  } catch (e) {
    return [];
  }
}

/** Turn one complete row into a lead. Returns { ok, lead_id, lead_db_id } or { ok:false, status } */
async function importRow(link, row, industries) {
  const name = cell(row, 0);
  const business = cell(row, 1);
  const phone = cell(row, 2);
  const city = cell(row, 3);
  const industryRaw = cell(row, 4);
  const servicesRaw = cell(row, 5);

  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return { ok: false, status: 'Error: Phone number looks invalid' };

  let industry = industryRaw;
  if (industries.length) {
    const hit = industries.find((i) => norm(i) === norm(industryRaw));
    if (!hit) return { ok: false, status: `Error: Industry "${industryRaw}" is not in the CRM list` };
    industry = hit;
  }

  const services = [];
  for (const part of servicesRaw.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)) {
    const hit = SERVICE_OPTIONS.find((s) => norm(s) === norm(part));
    if (!hit) return { ok: false, status: `Error: Service "${part}" is not in the CRM list` };
    if (!services.includes(hit)) services.push(hit);
  }
  if (!services.length) return { ok: false, status: 'Error: Services Required is empty' };

  const dups = await A.findDuplicateLeads({ phone, business_name: business });
  if (dups.length) {
    const d = dups[0];
    return { ok: false, status: `Duplicate: matches ${d.lead_id || 'an existing lead'} (${(d.matched || []).join(' and ') || 'phone/business'})`, lead_id: d.lead_id || '' };
  }

  const socialLinks = parseSocialLinks(cell(row, 6));
  const leadId = await sheetSync.generateLeadId(null, null);
  const [result] = await db.query(
    `INSERT INTO leads (lead_id, name, business_name, industry, service_required, phone, city,
       temperature, source, status, lead_stage, lead_score, assigned_to, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'cold', 'Google Sheet', 'New', 'New', 1, ?, ?, NOW())`,
    [leadId, name, business, industry, services.join(', '), phone, city, link.user_id, link.user_id]
  );
  const id = result.insertId;

  if (socialLinks.length) {
    await db.query('INSERT INTO lead_social_links (lead_id, platform, url) VALUES ?', [socialLinks.map((s) => [id, s.platform, s.url])]);
  }
  await db.query('INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)', [id, '', 'New', link.user_id]);
  try {
    await db.query(
      'INSERT INTO lead_assignment_history (lead_id, from_user_id, to_user_id, changed_by, reason) VALUES (?, NULL, ?, ?, ?)',
      [id, link.user_id, link.user_id, 'Imported from Google Sheet']
    );
  } catch (e) { /* history is best effort */ }

  return { ok: true, lead_id: leadId, lead_db_id: id };
}

async function resolveSheetTitle(sheets, link) {
  if (link.sheet_name) return link.sheet_name;
  const meta = await sheets.spreadsheets.get({ spreadsheetId: link.spreadsheet_id, fields: 'sheets.properties.title' });
  return meta.data.sheets?.[0]?.properties?.title || 'Sheet1';
}

/** Check one user's sheet and import completed rows. Returns { imported, duplicates, errors } */
async function syncLink(link) {
  const sheets = sheetSync.getSheetsClient(true);
  const title = await resolveSheetTitle(sheets, link);
  const q = `'${title.replace(/'/g, "''")}'`;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: link.spreadsheet_id, range: `${q}!A2:J` });
  const rows = res.data.values || [];
  const industries = await getIndustries();

  const updates = [];
  const out = { imported: 0, duplicates: 0, errors: 0 };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2;
    const key = `${link.id}:${rowNum}`;
    const status = cell(row, 7);
    if (status && !status.startsWith('Error')) { stableSeen.delete(key); continue; } // Imported / Duplicate: done
    if (!REQUIRED.every(([idx]) => cell(row, idx))) { stableSeen.delete(key); continue; } // still being typed

    const hash = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((n) => cell(row, n)));
    if (errorHash.get(key) === hash) continue;          // same content already failed
    if (stableSeen.get(key) !== hash) { stableSeen.set(key, hash); continue; } // wait for a second identical read
    stableSeen.delete(key);

    try {
      const r = await importRow(link, row, industries);
      if (r.ok) {
        errorHash.delete(key);
        out.imported++;
        updates.push({ range: `${q}!H${rowNum}:J${rowNum}`, values: [['Imported', r.lead_id, istNow()]] });
      } else {
        errorHash.set(key, hash);
        if (r.status.startsWith('Duplicate')) out.duplicates++; else out.errors++;
        updates.push({ range: `${q}!H${rowNum}:J${rowNum}`, values: [[r.status, r.lead_id || '', istNow()]] });
      }
    } catch (e) {
      console.error(`[lead-sheets] row ${rowNum} of link ${link.id} failed:`, e.message);
      errorHash.set(key, hash);
      out.errors++;
      updates.push({ range: `${q}!H${rowNum}:J${rowNum}`, values: [['Error: could not save this row, try again later', '', istNow()]] });
    }
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: link.spreadsheet_id,
      requestBody: { valueInputOption: 'RAW', data: updates },
    });
  }
  return out;
}

async function runAll() {
  if (running) return;
  running = true;
  try {
    const [links] = await db.query('SELECT * FROM lead_sheet_links WHERE enabled = 1');
    for (const link of links) {
      try {
        const out = await syncLink(link);
        await db.query('UPDATE lead_sheet_links SET last_synced_at = NOW(), last_error = NULL WHERE id = ?', [link.id]);
        if (out.imported) console.log(`[lead-sheets] user ${link.user_id}: ${out.imported} lead(s) imported`);
      } catch (e) {
        const msg = e.code === 403 || e.code === 404
          ? `Cannot access the sheet. Share it with ${sheetSync.getServiceAccountEmail()} as Editor`
          : String(e.message || e).slice(0, 250);
        await db.query('UPDATE lead_sheet_links SET last_error = ? WHERE id = ?', [msg, link.id]);
      }
    }
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') console.error('[lead-sheets] run failed:', e.message);
  } finally {
    running = false;
  }
}

/** Write the header row, dropdowns and a status column so a blank sheet becomes a ready template */
async function prepareTemplate(link) {
  const sheets = sheetSync.getSheetsClient(true);
  const title = await resolveSheetTitle(sheets, link);
  const q = `'${title.replace(/'/g, "''")}'`;
  const meta = await sheets.spreadsheets.get({ spreadsheetId: link.spreadsheet_id, fields: 'sheets.properties' });
  const props = (meta.data.sheets || []).map((s) => s.properties).find((p) => p.title === title) || meta.data.sheets?.[0]?.properties;
  const sheetId = props.sheetId;

  await sheets.spreadsheets.values.update({
    spreadsheetId: link.spreadsheet_id, range: `${q}!A1:J1`, valueInputOption: 'RAW',
    requestBody: { values: [HEADERS] },
  });

  const industries = await getIndustries();
  const listRule = (values, strict) => ({
    condition: { type: 'ONE_OF_LIST', values: values.map((v) => ({ userEnteredValue: v })) },
    showCustomUi: true, strict,
  });
  const requests = [
    { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.9, green: 0.94, blue: 1 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
    { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
    { setDataValidation: { range: { sheetId, startRowIndex: 1, endRowIndex: 2000, startColumnIndex: 5, endColumnIndex: 6 }, rule: listRule(SERVICE_OPTIONS, false) } },
  ];
  if (industries.length) {
    requests.push({ setDataValidation: { range: { sheetId, startRowIndex: 1, endRowIndex: 2000, startColumnIndex: 4, endColumnIndex: 5 }, rule: listRule(industries, true) } });
  }
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: link.spreadsheet_id, requestBody: { requests } });
}

module.exports = { parseSpreadsheetId, syncLink, runAll, prepareTemplate, SERVICE_OPTIONS, HEADERS };
