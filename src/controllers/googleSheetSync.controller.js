const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');
const db = require('../config/db');

// ─── Helper: Get Financial Year key (Apr–Mar) ────────────────────────────────
function getFinancialYearKey(date) {
  const month = date.getMonth() + 1;
  const year = date.getFullYear();
  const fyStart = month >= 4 ? year : year - 1;
  const fyEnd = fyStart + 1;
  return `${String(fyStart).slice(-2)}${String(fyEnd).slice(-2)}`;
}

// ─── Helper: Generate Lead ID (same logic as leads controller) ───────────────
async function generateLeadId(connection, customDate) {
  const now = customDate ? new Date(customDate) : new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const fyKey = getFinancialYearKey(now);
  const prefix = `LD-${yy}${mm}${dd}`;

  const conn = connection || db;
  await conn.query(
    `INSERT INTO lead_id_sequence (ym_key, last_seq) VALUES (?, 1)
     ON DUPLICATE KEY UPDATE last_seq = last_seq + 1`,
    [fyKey]
  );

  const [rows] = await conn.query(
    'SELECT last_seq FROM lead_id_sequence WHERE ym_key = ?',
    [fyKey]
  );
  const seq = String(rows[0].last_seq).padStart(3, '0');
  return `${prefix}-${seq}`;
}

// ─── Helper: Get service account email ───────────────────────────────────────
function getServiceAccountEmail() {
  if (process.env.GOOGLE_CLIENT_EMAIL) {
    return process.env.GOOGLE_CLIENT_EMAIL;
  }
  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.resolve(__dirname, '../../google-credentials.json');
  if (fs.existsSync(credsPath)) {
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      if (creds.client_email) return creds.client_email;
    } catch (e) {
      // ignore
    }
  }
  return 'crm-sheets-sync@live-crm-498812.iam.gserviceaccount.com';
}

// ─── Helper: Get authenticated Google Sheets client ──────────────────────────
function getSheetsClient(write = false) {
  const SCOPE = write ? 'https://www.googleapis.com/auth/spreadsheets' : 'https://www.googleapis.com/auth/spreadsheets.readonly';
  // Option 1: Use a key file path from env
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    const auth = new google.auth.GoogleAuth({
      keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      scopes: [SCOPE],
    });
    return google.sheets({ version: 'v4', auth });
  }

  // Option 2: Use default credentials file in backend root
  const defaultCredsPath = path.resolve(__dirname, '../../google-credentials.json');
  if (fs.existsSync(defaultCredsPath)) {
    const auth = new google.auth.GoogleAuth({
      keyFile: defaultCredsPath,
      scopes: [SCOPE],
    });
    return google.sheets({ version: 'v4', auth });
  }

  // Option 3: Use individual env variables
  let privateKey = process.env.GOOGLE_PRIVATE_KEY || '';
  
  // Try base64 decode first (safest way to pass private keys via env)
  if (privateKey && !privateKey.includes('-----BEGIN')) {
    try {
      privateKey = Buffer.from(privateKey, 'base64').toString('utf8');
    } catch (e) {
      // Not base64, try as-is
    }
  }
  
  // Replace literal \n with actual newlines
  privateKey = privateKey.replace(/\\n/g, '\n');
  
  // Strip wrapping quotes if any
  if (privateKey.startsWith('"') && privateKey.endsWith('"')) {
    privateKey = privateKey.slice(1, -1).replace(/\\n/g, '\n');
  }

  const credentials = {
    type: 'service_account',
    project_id: process.env.GOOGLE_PROJECT_ID,
    private_key_id: process.env.GOOGLE_PRIVATE_KEY_ID,
    private_key: privateKey,
    client_email: process.env.GOOGLE_CLIENT_EMAIL,
    client_id: process.env.GOOGLE_CLIENT_ID,
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  };

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: [SCOPE],
  });
  return google.sheets({ version: 'v4', auth });
}

// ─── Helper: Normalize column header to match DB field ───────────────────────
function normalizeHeader(header) {
  const map = {
    'name': 'name',
    'business name': 'business_name',
    'businessname': 'business_name',
    'business_name': 'business_name',
    'brand': 'business_name',
    'brand name': 'business_name',
    'brandname': 'business_name',
    'brand_name': 'business_name',
    'company': 'business_name',
    'company name': 'business_name',
    'company_name': 'business_name',
    'phone': 'phone',
    'phone number': 'phone',
    'industry': 'industry',
    'services': 'service_required',
    'service': 'service_required',
    'service required': 'service_required',
    'service_required': 'service_required',
    'resource': 'resource',
    'temperature': 'temperature',
    'temp': 'temperature',
    'social link': 'social_link',
    'social_link': 'social_link',
    'sociallink': 'social_link',
    'address': 'address',
    'email': 'email',
    'source': 'source',
    'status': 'status',
  };
  return map[header.toLowerCase().trim()] || null;
}

// Helper: Normalize business/brand name for case-insensitive duplicate check
function normalizeBusinessName(name) {
  if (!name) return '';
  return name
    .toString()
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' '); // collapse multiple spaces into one
}

/**
 * POST /api/leads/sync-google-sheet
 * Body: { spreadsheetId, sheetName? }
 * Reads rows from the Google Sheet and inserts new leads (skips duplicates by phone or business/brand name)
 */
exports.syncFromGoogleSheet = async (req, res) => {
  const { spreadsheetId, sheetName } = req.body;
  // assigned_to is always the user who clicked Sync — no manual selection needed
  const syncUserId = req.user.id;

  if (!spreadsheetId) {
    return res.status(400).json({ message: 'Spreadsheet ID is required' });
  }

  const defaultCredsPath = path.resolve(__dirname, '../../google-credentials.json');
  const hasCredsFile = (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) || fs.existsSync(defaultCredsPath);
  const hasEnvVars = process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY;

  if (!hasCredsFile && !hasEnvVars) {
    return res.status(500).json({ message: 'Google service account not configured on server. Add GOOGLE_CLIENT_EMAIL and GOOGLE_PRIVATE_KEY or google-credentials.json.' });
  }

  try {
    const sheets = getSheetsClient();
    const range = sheetName ? `${sheetName}!A:Z` : 'A:Z';

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const rows = response.data.values;
    if (!rows || rows.length < 2) {
      return res.json({ added: 0, skipped: 0, errors: [], message: 'No data rows found in the sheet' });
    }

    // First row = headers
    const headers = rows[0].map(h => normalizeHeader(h));
    const dataRows = rows.slice(1);

    // Get existing phone numbers and business names to check duplicates
    const [existingLeads] = await db.query(
      'SELECT phone, business_name FROM leads WHERE deleted = 0'
    );
    const existingPhones = new Set(
      existingLeads
        .map(l => l.phone?.replace(/\D/g, ''))
        .filter(Boolean)
    );
    const existingBusinessNames = new Set(
      existingLeads
        .map(l => normalizeBusinessName(l.business_name))
        .filter(Boolean)
    );

    let added = 0;
    let skipped = 0;
    const errors = [];
    const addedLeads = [];
    const duplicateLeads = [];

    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const rowNum = i + 2; // 1-indexed + header row

      // Build lead object from row
      const lead = {};
      headers.forEach((field, idx) => {
        if (field && row[idx]) {
          lead[field] = row[idx].trim();
        }
      });

      // Validate: name is required
      if (!lead.name) {
        errors.push({ row: rowNum, reason: 'Name is missing' });
        continue;
      }

      // Skip empty rows
      if (Object.keys(lead).length === 0) continue;

      // Check duplicates:
      // 1. By Phone (digits only)
      const cleanPhone = lead.phone ? lead.phone.replace(/\D/g, '') : null;
      // 2. By Business / Brand Name (case-insensitive & trimmed)
      const cleanBizName = lead.business_name ? normalizeBusinessName(lead.business_name) : null;

      let isDuplicate = false;
      let duplicateReason = '';
      if (cleanPhone && existingPhones.has(cleanPhone)) {
        isDuplicate = true;
        duplicateReason = `Duplicate phone: ${lead.phone}`;
      } else if (cleanBizName && existingBusinessNames.has(cleanBizName)) {
        isDuplicate = true;
        duplicateReason = `Duplicate business name: ${lead.business_name}`;
      }

      if (isDuplicate) {
        skipped++;
        duplicateLeads.push({
          row: rowNum,
          name: lead.name,
          business_name: lead.business_name || lead.name,
          phone: lead.phone || null,
          reason: duplicateReason,
        });
        continue;
      }

      // Track newly added leads to prevent duplicate rows within the same sheet
      if (cleanPhone) existingPhones.add(cleanPhone);
      if (cleanBizName) existingBusinessNames.add(cleanBizName);

      // Normalize temperature
      if (lead.temperature) {
        const temp = lead.temperature.toLowerCase();
        if (['hot', 'warm', 'cold'].includes(temp)) {
          lead.temperature = temp;
        } else {
          lead.temperature = 'cold';
        }
      }

      try {
        const lead_id = await generateLeadId(null, null);

        // Handle social link — store as a social_links entry
        const socialLink = lead.social_link;
        delete lead.social_link;

        await db.query(
          `INSERT INTO leads (lead_id, name, business_name, industry, service_required, phone, email,
            address, temperature, source, resource, status, assigned_to, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            lead_id,
            lead.name,
            lead.business_name || null,
            lead.industry || null,
            lead.service_required || null,
            lead.phone || null,
            lead.email || null,
            lead.address || null,
            lead.temperature || 'cold',
            lead.source || null,
            lead.resource || null,
            lead.status || 'New',
            syncUserId,  // always assigned to whoever clicked Sync
            req.user.id,
          ]
        );

        const insertId = (await db.query('SELECT LAST_INSERT_ID() as id'))[0][0].id;

        // Insert social link if provided
        if (socialLink) {
          // Auto-detect platform from URL
          let platform = 'Website';
          const url = socialLink.toLowerCase();
          if (url.includes('linkedin')) platform = 'LinkedIn';
          else if (url.includes('instagram')) platform = 'Instagram';
          else if (url.includes('facebook')) platform = 'Facebook';
          else if (url.includes('twitter') || url.includes('x.com')) platform = 'Twitter';

          await db.query(
            'INSERT INTO lead_social_links (lead_id, platform, url) VALUES (?, ?, ?)',
            [insertId, platform, socialLink]
          );
        }

        // Record initial status in history
        await db.query(
          'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
          [insertId, '', lead.status || 'New', req.user.id]
        );

        // Record the first owner (the person who ran the sync)
        try {
          await db.query(
            'INSERT INTO lead_assignment_history (lead_id, from_user_id, to_user_id, changed_by, reason) VALUES (?, NULL, ?, ?, ?)',
            [insertId, syncUserId, req.user.id, 'Imported from Google Sheet']
          );
        } catch (histErr) {
          console.error('Sheet sync - assignment history failed:', histErr.message);
        }

        added++;
        addedLeads.push({
          row: rowNum,
          name: lead.name,
          business_name: lead.business_name || lead.name,
          phone: lead.phone || null,
          lead_id,
        });
      } catch (insertErr) {
        console.error(`Sheet sync - row ${rowNum} insert error:`, insertErr);
        errors.push({ row: rowNum, reason: 'Database insert failed' });
      }
    }

    return res.json({
      added,
      skipped,
      errors,
      addedLeads,
      duplicateLeads,
      message: `Sync complete: ${added} leads added, ${skipped} duplicates skipped${errors.length ? `, ${errors.length} errors` : ''}`,
    });
  } catch (err) {
    console.error('Google Sheet sync error:', err);
    const serviceAccountEmail = getServiceAccountEmail();

    if (err.code === 404) {
      return res.status(404).json({
        message: `Spreadsheet not found. Check the Sheet ID and make sure it is shared with: ${serviceAccountEmail}`,
        serviceAccountEmail,
      });
    }
    if (err.code === 403) {
      return res.status(403).json({
        message: `Access denied. Please share your Google Sheet with: ${serviceAccountEmail} (as Viewer)`,
        serviceAccountEmail,
      });
    }

    return res.status(500).json({
      message: err.message || 'Failed to sync from Google Sheet',
      serviceAccountEmail,
    });
  }
};

/**
 * GET /api/leads/sync-google-sheet/info
 * Returns the Google service account email so the UI can prompt the user to share the sheet.
 */
exports.getSyncInfo = async (req, res) => {
  try {
    const email = getServiceAccountEmail();
    return res.json({
      serviceAccountEmail: email,
      isConfigured: !!email,
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to retrieve Google Sheet sync info' });
  }
};


// Shared with the live per-user sheet importer
exports.getSheetsClient = getSheetsClient;
exports.getServiceAccountEmail = getServiceAccountEmail;
exports.generateLeadId = generateLeadId;
