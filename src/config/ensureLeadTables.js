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

    // The "5 research points before a lead is handed on" rule applies to leads created
    // from the moment this is first set up. Leads that already exist are not blocked.
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const now = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    await db.query(
      "INSERT IGNORE INTO sales_settings (setting_key, setting_value) VALUES ('research_gate_from', ?)",
      [now]
    );

    console.log('[leads] tables verified/created');
  } catch (err) {
    console.error('[leads] ensureLeadTables failed:', err.code, err.message);
  }
}

module.exports = ensureLeadTables;
