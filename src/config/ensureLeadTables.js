const db = require('./db');

/**
 * Tables used by the Sales → Leads workflow. Safe to run on every start.
 *   lead_assignment_history  who owned a lead, who changed it, when and why
 *   sales_settings           small key/value settings for the Sales module
 *
 * No foreign keys, like the other ensure* scripts.
 */
async function ensureLeadTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS lead_assignment_history (
        id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        lead_id      INT UNSIGNED NOT NULL,
        from_user_id INT UNSIGNED DEFAULT NULL,
        to_user_id   INT UNSIGNED DEFAULT NULL,
        changed_by   INT UNSIGNED DEFAULT NULL,
        reason       VARCHAR(500) DEFAULT NULL,
        changed_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_lah_lead (lead_id),
        INDEX idx_lah_to (to_user_id)
      ) ENGINE=InnoDB
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS sales_settings (
        setting_key   VARCHAR(60) NOT NULL PRIMARY KEY,
        setting_value VARCHAR(255) DEFAULT NULL,
        updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB
    `);

    // Research points: free-text findings added by the team before follow-ups can start.
    // Separate from the Talk (SWOT) points.
    await db.query(`
      CREATE TABLE IF NOT EXISTS lead_research_points (
        id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        lead_id    INT UNSIGNED NOT NULL,
        point      TEXT NOT NULL,
        created_by INT UNSIGNED DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_lrp_lead (lead_id)
      ) ENGINE=InnoDB
    `);

    // The "5 research points before follow-ups" rule applies to leads created from the
    // moment this is first set up. Leads that already exist are not blocked.
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const now = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    await db.query(
      "INSERT IGNORE INTO sales_settings (setting_key, setting_value) VALUES ('research_points_from', ?)",
      [now]
    );

    // One live Google Sheet per user. Completed rows are imported into the CRM every minute.
    await db.query(`
      CREATE TABLE IF NOT EXISTS lead_sheet_links (
        id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id         INT UNSIGNED NOT NULL,
        spreadsheet_id  VARCHAR(120) NOT NULL,
        sheet_name      VARCHAR(100) DEFAULT NULL,
        enabled         TINYINT(1) NOT NULL DEFAULT 1,
        last_synced_at  DATETIME DEFAULT NULL,
        last_error      VARCHAR(255) DEFAULT NULL,
        created_by      INT UNSIGNED DEFAULT NULL,
        created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_lsl_user (user_id)
      ) ENGINE=InnoDB
    `);

    // Research points typed in a user's Google Sheet keep their column slot (1-5) so edits update the same point
    try {
      await db.query('ALTER TABLE lead_research_points ADD COLUMN sheet_slot TINYINT UNSIGNED DEFAULT NULL');
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e;
    }

    // Manual "High Potential" star on a lead
    for (const col of [
      'high_potential TINYINT(1) NOT NULL DEFAULT 0',
      'high_potential_by INT UNSIGNED DEFAULT NULL',
      'high_potential_at DATETIME DEFAULT NULL',
    ]) {
      try {
        await db.query(`ALTER TABLE leads ADD COLUMN ${col}`);
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }

    // Daily report: the leads a user picked as "potential" that day (JSON list)
    try {
      await db.query('ALTER TABLE daily_reports ADD COLUMN potential_leads TEXT DEFAULT NULL');
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME' && e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }

    console.log('[leads] tables verified/created');
  } catch (err) {
    console.error('[leads] ensureLeadTables failed:', err.code, err.message);
  }
}

module.exports = ensureLeadTables;
