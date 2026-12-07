/**
 * Live per-user Google Sheet -> CRM lead import.
 *
 * Sheet layout (row 1 = headers):
 *   A Contact Name | B Business Name | C Phone | D City | E Industry | F Services Required | G Social Links
 *   H-L Research Point 1..5   (typed by the user)
 *   M CRM Status | N Lead ID | O Imported At   (written by the CRM)
 *
 * Older sheets (before research columns existed) have the status columns at H-J. Both layouts are read.
 *
 * Every minute a completed row (A-F filled) with no final status becomes a lead owned by the sheet's user.
 * A row is imported only after it has been unchanged for two checks in a row, so half-typed rows are not imported.
 * Research points typed in H-L are saved on the lead, also when they are added to the row after it was imported.
 */
const db = require('../config/db');
const A = require('./leadAccess');
const { emitEvent } = require('../config/socket');
const sheetSync = require('../controllers/googleSheetSync.controller');

const SERVICE_OPTIONS = [
  'Social Media Marketing', 'Personal Branding', 'Search Engine Optimization',
  'Performance Marketing', 'Influencer Marketing', 'Website Development',
  'Brandings & Design',
];

const RESEARCH_NEEDED = 5;
const WAITING_AFTER_MS = 3 * 60 * 1000;

const HEADERS = [
  'Contact Name', 'Business Name', 'Phone', 'City', 'Industry', 'Services Required', 'Social Links',
  'Research Point 1', 'Research Point 2', 'Research Point 3', 'Research Point 4', 'Research Point 5',
  'CRM Status', 'Lead ID', 'Imported At',
];
const REQUIRED = [
  [0, 'Contact Name'], [1, 'Business Name'], [2, 'Phone'], [3, 'City'], [4, 'Industry'], [5, 'Services Required'],
];

const LAYOUT_NEW = { research: [7, 8, 9, 10, 11], status: 12, leadId: 13, at: 14 };
const LAYOUT_OLD = { research: [], status: 7, leadId: 8, at: 9 };

const stableSeen = new Map();     // "linkId:row" -> hash seen on the previous check
const errorHash = new Map();      // "linkId:row" -> hash that already produced an error
const incompleteSince = new Map(); // "linkId:row" -> { hash, since }
const researchSynced = new Map(); // "linkId:row" -> hash of research cells last saved
const researchSeen = new Map();   // "linkId:row" -> hash of research cells seen on the previous check
const sheetIdCache = new Map();   // linkId -> sheetId
let running = false;

const cell = (row, i) => String(row[i] ?? '').trim();
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const istNow = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
const colLetter = (i) => String.fromCharCode(65 + i);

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

const importedLabel = (n) => (n >= RESEARCH_NEEDED ? 'Imported' : `Imported - research ${n}/${RESEARCH_NEEDED}`);

/** Total research points on a lead */
async function researchCount(leadDbId) {
  const [[r]] = await db.query('SELECT COUNT(*) AS c FROM lead_research_points WHERE lead_id = ?', [leadDbId]);
  return Number(r.c) || 0;
}

/**
 * Save the research cells of a row onto the lead. Each cell maps to a fixed slot (1-5),
 * so editing a cell updates its point and a new cell adds one. An emptied cell leaves the point in place.
 */
async function saveResearchPoints(leadDbId, userId, texts) {
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (!text) continue;
    const slot = i + 1;
    const [ex] = await db.query('SELECT id, point FROM lead_research_points WHERE lead_id = ? AND sheet_slot = ?', [leadDbId, slot]);
    if (ex.length) {
      if (ex[0].point !== text) await db.query('UPDATE lead_research_points SET point = ? WHERE id = ?', [text, ex[0].id]);
    } else {
      await db.query('INSERT INTO lead_research_points (lead_id, point, created_by, sheet_slot) VALUES (?, ?, ?, ?)', [leadDbId, text, userId, slot]);
    }
  }
}

/** Turn one complete row into a lead. Returns { ok, lead_id } or { ok:false, status } */
async function importRow(link, row, layout, industries) {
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
    const owner = d.assigned_to_name ? `with ${d.assigned_to_name}` : 'unassigned';
    return {
      ok: false,
      status: `Duplicate: already ${owner} (${d.lead_id || 'existing lead'}, same ${d.matched_on || 'phone/business'})`,
      lead_id: d.lead_id || '',
    };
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

  const research = layout.research.map((idx) => cell(row, idx));
  await saveResearchPoints(id, link.user_id, research);
  // Same event as a lead typed in the CRM, so open dashboards refresh at once
  emitEvent('leads:created', { id, lead_id: leadId, source: 'Google Sheet' });
  return { ok: true, lead_id: leadId, research_count: await researchCount(id) };
}

async function resolveSheetTitle(sheets, link) {
  if (link.sheet_name) return link.sheet_name;
  const meta = await sheets.spreadsheets.get({ spreadsheetId: link.spreadsheet_id, fields: 'sheets.properties.title' });
  return meta.data.sheets?.[0]?.properties?.title || 'Sheet1';
}

async function resolveSheetId(sheets, link, title) {
  if (sheetIdCache.has(link.id)) return sheetIdCache.get(link.id);
  const meta = await sheets.spreadsheets.get({ spreadsheetId: link.spreadsheet_id, fields: 'sheets.properties' });
  const props = (meta.data.sheets || []).map((s) => s.properties).find((p) => p.title === title) || meta.data.sheets?.[0]?.properties;
  sheetIdCache.set(link.id, props.sheetId);
  return props.sheetId;
}

/** Check one user's sheet and import completed rows. Returns { imported, duplicates, errors, researchSynced } */
async function syncLink(link) {
  const sheets = sheetSync.getSheetsClient(true);
  const title = await resolveSheetTitle(sheets, link);
  const q = `'${title.replace(/'/g, "''")}'`;

  const headerRes = await sheets.spreadsheets.values.get({ spreadsheetId: link.spreadsheet_id, range: `${q}!A1:O1` });
  const header = (headerRes.data.values || [[]])[0] || [];
  const layout = norm(header[7]) === 'crm status' ? LAYOUT_OLD : LAYOUT_NEW;

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: link.spreadsheet_id, range: `${q}!A2:O` });
  const rows = res.data.values || [];
  const industries = await getIndustries();

  const updates = [];
  const importedRows = [];
  const out = { imported: 0, duplicates: 0, errors: 0, researchSynced: 0 };
  const now = Date.now();
  const statusRange = (rowNum, values) => ({
    range: `${q}!${colLetter(layout.status)}${rowNum}:${colLetter(layout.at)}${rowNum}`,
    values: [values],
  });

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2;
    const key = `${link.id}:${rowNum}`;
    const status = cell(row, layout.status);
    const researchCells = layout.research.map((idx) => cell(row, idx));
    const researchHash = JSON.stringify(researchCells);

    // Already imported: keep research points in step with the row
    if (status.startsWith('Imported')) {
      stableSeen.delete(key); incompleteSince.delete(key);
      const leadCode = cell(row, layout.leadId);
      if (layout.research.length && leadCode && researchCells.some(Boolean) && researchSynced.get(key) !== researchHash) {
        if (researchSeen.get(key) !== researchHash) { researchSeen.set(key, researchHash); continue; }
        try {
          const [[lead]] = await db.query('SELECT id FROM leads WHERE lead_id = ? AND deleted = 0', [leadCode]);
          if (lead) {
            await saveResearchPoints(lead.id, link.user_id, researchCells);
            const label = importedLabel(await researchCount(lead.id));
            researchSynced.set(key, researchHash);
            out.researchSynced++;
            if (label !== status) updates.push(statusRange(rowNum, [label, leadCode, cell(row, layout.at) || istNow()]));
          }
        } catch (e) {
          console.error(`[lead-sheets] research sync failed for ${leadCode}:`, e.message);
        }
      }
      continue;
    }
    if (status.startsWith('Duplicate')) { stableSeen.delete(key); incompleteSince.delete(key); continue; }

    // Not final yet (blank, Error or Waiting)
    const missing = REQUIRED.filter(([idx]) => !cell(row, idx)).map(([, label]) => label);
    const hasContent = REQUIRED.some(([idx]) => cell(row, idx)) || cell(row, 6);
    const hash = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((n) => cell(row, n)).concat(researchCells));

    if (missing.length) {
      stableSeen.delete(key);
      if (!hasContent) { incompleteSince.delete(key); continue; }
      const seen = incompleteSince.get(key);
      if (!seen || seen.hash !== hash) { incompleteSince.set(key, { hash, since: now }); continue; }
      if (now - seen.since >= WAITING_AFTER_MS) {
        const msg = `Waiting: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} missing`;
        if (status !== msg) updates.push(statusRange(rowNum, [msg, '', '']));
      }
      continue;
    }
    incompleteSince.delete(key);

    if (errorHash.get(key) === hash) continue;           // same content already failed
    if (stableSeen.get(key) !== hash) { stableSeen.set(key, hash); continue; } // wait for a second identical read
    stableSeen.delete(key);

    try {
      const r = await importRow(link, row, layout, industries);
      if (r.ok) {
        errorHash.delete(key);
        researchSynced.set(key, researchHash);
        out.imported++;
        importedRows.push(rowNum);
        updates.push(statusRange(rowNum, [importedLabel(r.research_count), r.lead_id, istNow()]));
      } else {
        errorHash.set(key, hash);
        if (r.status.startsWith('Duplicate')) out.duplicates++; else out.errors++;
        updates.push(statusRange(rowNum, [r.status, r.lead_id || '', istNow()]));
      }
    } catch (e) {
      console.error(`[lead-sheets] row ${rowNum} of link ${link.id} failed:`, e.message);
      errorHash.set(key, hash);
      out.errors++;
      updates.push(statusRange(rowNum, ['Error: could not save this row, try again later', '', istNow()]));
    }
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: link.spreadsheet_id,
      requestBody: { valueInputOption: 'RAW', data: updates },
    });
  }

  // Grey out the lead details of imported rows as a "do not edit here" cue
  if (importedRows.length) {
    try {
      const sheetId = await resolveSheetId(sheets, link, title);
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: link.spreadsheet_id,
        requestBody: {
          requests: importedRows.map((rowNum) => ({
            repeatCell: {
              range: { sheetId, startRowIndex: rowNum - 1, endRowIndex: rowNum, startColumnIndex: 0, endColumnIndex: 7 },
              cell: { userEnteredFormat: { backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } },
              fields: 'userEnteredFormat.backgroundColor',
            },
          })),
        },
      });
    } catch (e) {
      console.error('[lead-sheets] could not grey imported rows:', e.message);
    }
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

/** Write the header row, dropdowns and warnings so a blank sheet becomes a ready template. Upgrades old sheets. */
async function prepareTemplate(link) {
  const sheets = sheetSync.getSheetsClient(true);
  const title = await resolveSheetTitle(sheets, link);
  const q = `'${title.replace(/'/g, "''")}'`;
  const sheetId = await resolveSheetId(sheets, link, title);

  // An older sheet has "CRM Status" at column H. Insert five columns before it so its data moves right.
  const headerRes = await sheets.spreadsheets.values.get({ spreadsheetId: link.spreadsheet_id, range: `${q}!A1:O1` });
  const header = (headerRes.data.values || [[]])[0] || [];
  if (norm(header[7]) === 'crm status') {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: link.spreadsheet_id,
      requestBody: { requests: [{ insertDimension: { range: { sheetId, dimension: 'COLUMNS', startIndex: 7, endIndex: 12 }, inheritFromBefore: false } }] },
    });
  }

  await sheets.spreadsheets.values.update({
    spreadsheetId: link.spreadsheet_id, range: `${q}!A1:O1`, valueInputOption: 'RAW',
    requestBody: { values: [HEADERS] },
  });

  const industries = await getIndustries();
  const listRule = (values, strict) => ({
    condition: { type: 'ONE_OF_LIST', values: values.map((v) => ({ userEnteredValue: v })) },
    showCustomUi: true, strict,
  });
  const colRange = (start, end) => ({ sheetId, startRowIndex: 1, endRowIndex: 2000, startColumnIndex: start, endColumnIndex: end });

  const requests = [
    { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 7 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.9, green: 0.94, blue: 1 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
    { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 7, endColumnIndex: 12 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.9, green: 0.97, blue: 0.9 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
    { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 12, endColumnIndex: 15 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.93, blue: 0.93 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
    { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
    { setDataValidation: { range: colRange(5, 6), rule: listRule(SERVICE_OPTIONS, false) } },
    { setDataValidation: { range: colRange(2, 3), rule: { condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=REGEXMATCH(TO_TEXT(C2),"^[+0-9 ()-]{7,20}$")' }] }, strict: true, inputMessage: 'Enter a phone number, digits only (7 to 15 digits)' } } },
    // CRM columns: warn before anyone types over them
    { addProtectedRange: { protectedRange: { range: { sheetId, startRowIndex: 1, startColumnIndex: 12, endColumnIndex: 15 }, description: 'Filled by the CRM', warningOnly: true } } },
  ];
  if (industries.length) {
    requests.push({ setDataValidation: { range: colRange(4, 5), rule: listRule(industries, true) } });
  }
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: link.spreadsheet_id, requestBody: { requests } });
}

module.exports = { parseSpreadsheetId, syncLink, runAll, prepareTemplate, SERVICE_OPTIONS, HEADERS };
