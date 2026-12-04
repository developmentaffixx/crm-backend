const db = require('../config/db');
const importer = require('../helpers/sheetLeadImporter');
const sheetSync = require('./googleSheetSync.controller');

// Admin screen: link each user to their own live Google Sheet.

const LIST_SQL = `
  SELECT u.id AS user_id, CONCAT(u.first_name, ' ', u.last_name) AS user_name, u.email,
         l.id AS link_id, l.spreadsheet_id, l.sheet_name, l.enabled, l.last_synced_at, l.last_error,
         (SELECT COUNT(*) FROM leads x WHERE x.created_by = u.id AND x.source = 'Google Sheet' AND x.deleted = 0) AS leads_imported
    FROM users u
    LEFT JOIN lead_sheet_links l ON l.user_id = u.id
   WHERE u.deleted = 0 AND u.is_active = 1
   ORDER BY (l.id IS NULL), u.first_name`;

/** GET /api/lead-sheets */
exports.list = async (req, res) => {
  try {
    const [rows] = await db.query(LIST_SQL);
    return res.json({
      serviceAccountEmail: sheetSync.getServiceAccountEmail(),
      users: rows.map((r) => ({
        ...r,
        sheet_url: r.spreadsheet_id ? `https://docs.google.com/spreadsheets/d/${r.spreadsheet_id}/edit` : null,
      })),
    });
  } catch (err) {
    console.error('Lead sheets list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** PUT /api/lead-sheets/:userId  Body: { sheet, sheet_name?, enabled? } */
exports.save = async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const spreadsheetId = importer.parseSpreadsheetId(req.body.sheet);
    if (!spreadsheetId) return res.status(400).json({ message: 'Paste the full Google Sheet link' });

    const [users] = await db.query('SELECT id FROM users WHERE id = ? AND deleted = 0', [userId]);
    if (!users.length) return res.status(404).json({ message: 'User not found' });

    const [taken] = await db.query('SELECT user_id FROM lead_sheet_links WHERE spreadsheet_id = ? AND user_id <> ?', [spreadsheetId, userId]);
    if (taken.length) return res.status(409).json({ message: 'That sheet is already linked to another user' });

    const sheetName = String(req.body.sheet_name || '').trim() || null;
    const enabled = req.body.enabled === false || req.body.enabled === 0 ? 0 : 1;
    await db.query(
      `INSERT INTO lead_sheet_links (user_id, spreadsheet_id, sheet_name, enabled, created_by)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE spreadsheet_id = VALUES(spreadsheet_id), sheet_name = VALUES(sheet_name),
                               enabled = VALUES(enabled), last_error = NULL`,
      [userId, spreadsheetId, sheetName, enabled, req.user.id]
    );

    // Set up headers and dropdowns. If the sheet is not shared as Editor yet, report it but keep the link.
    const [[link]] = await db.query('SELECT * FROM lead_sheet_links WHERE user_id = ?', [userId]);
    let setup = 'ok';
    try {
      await importer.prepareTemplate(link);
    } catch (e) {
      setup = e.code === 403 || e.code === 404
        ? `Cannot edit the sheet. Share it with ${sheetSync.getServiceAccountEmail()} as Editor, then save again`
        : `Sheet saved, but the template could not be set up: ${String(e.message || e).slice(0, 150)}`;
      await db.query('UPDATE lead_sheet_links SET last_error = ? WHERE id = ?', [setup.slice(0, 250), link.id]);
    }
    return res.json({ message: setup === 'ok' ? 'Sheet linked and ready' : setup, setup });
  } catch (err) {
    console.error('Lead sheets save error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** PUT /api/lead-sheets/:userId/enabled  Body: { enabled } */
exports.setEnabled = async (req, res) => {
  try {
    const [r] = await db.query('UPDATE lead_sheet_links SET enabled = ? WHERE user_id = ?', [req.body.enabled ? 1 : 0, Number(req.params.userId)]);
    if (!r.affectedRows) return res.status(404).json({ message: 'No sheet linked for this user' });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Lead sheets toggle error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** DELETE /api/lead-sheets/:userId  (unlinks only; the sheet and imported leads stay) */
exports.remove = async (req, res) => {
  try {
    await db.query('DELETE FROM lead_sheet_links WHERE user_id = ?', [Number(req.params.userId)]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Lead sheets remove error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** POST /api/lead-sheets/:userId/sync-now */
exports.syncNow = async (req, res) => {
  try {
    const [[link]] = await db.query('SELECT * FROM lead_sheet_links WHERE user_id = ?', [Number(req.params.userId)]);
    if (!link) return res.status(404).json({ message: 'No sheet linked for this user' });
    const out = await importer.syncLink(link);
    await db.query('UPDATE lead_sheet_links SET last_synced_at = NOW(), last_error = NULL WHERE id = ?', [link.id]);
    return res.json({ ...out, message: `${out.imported} imported, ${out.duplicates} duplicate, ${out.errors} with errors. New rows are imported once they have not changed for a minute.` });
  } catch (err) {
    const msg = err.code === 403 || err.code === 404
      ? `Cannot access the sheet. Share it with ${sheetSync.getServiceAccountEmail()} as Editor`
      : (err.message || 'Sync failed');
    return res.status(400).json({ message: msg });
  }
};
