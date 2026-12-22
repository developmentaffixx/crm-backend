const db = require('./db');

/**
 * Service Capacity Monitoring & Automated Sales Alerts.
 * Creates every table the feature needs. Safe to run on every startup.
 * (No foreign keys, same as the other ensure* files, so a bad row can never block a deploy.)
 */

const DEFAULT_SETTINGS = {
  enabled: '1',
  // Pipeline deadline (days) for each urgency level
  days_very_high: '3',
  days_high: '7',
  days_medium: '14',
  days_normal: '21',
  // Urgency thresholds
  very_high_value: '100000',   // value gap / lost value at or above this = Very High
  high_value: '25000',         // below this a 1-client gap is only "Medium"
  very_high_shortfall: '3',    // this many clients/projects short = Very High
  critical_ratio: '50',        // % of target missing = Very High
  moderate_ratio: '15',        // % of target missing below this (and 1 short) = Medium
  multi_loss_count: '2',       // this many engagements lost recently = Very High
  multi_loss_days: '14',       // "recently" window for the line above
  // Forecast
  forecast_horizon_days: '90',
  forecast_high_days: '14',    // exit within this many days and pipeline short = High
  forecast_medium_days: '30',  // exit within this many days and pipeline short = Medium
  // Reminders
  reminder_days: '2',          // start reminding this many days before the deadline
  // Role names used to find recipients (matched case-insensitively against roles.name)
  sales_head_role: 'Sales Head',
  coordinator_role: 'Sales Coordinator',
  finance_role: 'Finance',
};

async function ensureServiceCapacity() {
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS capacity_settings (
      setting_key   VARCHAR(60) NOT NULL PRIMARY KEY,
      setting_value VARCHAR(255) NOT NULL DEFAULT '',
      updated_by    INT UNSIGNED DEFAULT NULL,
      updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);

    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      await db.query('INSERT IGNORE INTO capacity_settings (setting_key, setting_value) VALUES (?, ?)', [k, v]);
    }

    // One target row per service. Services themselves live in `services` (Settings → Services),
    // so adding / deactivating a service needs no development work.
    await db.query(`CREATE TABLE IF NOT EXISTS service_targets (
      id                   INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      service_id           INT UNSIGNED NOT NULL,
      service_type         ENUM('recurring','project') NOT NULL DEFAULT 'recurring',
      target_clients       INT UNSIGNED NOT NULL DEFAULT 0,
      target_projects      INT UNSIGNED NOT NULL DEFAULT 0,
      target_mrr           DECIMAL(14,2) NOT NULL DEFAULT 0,
      target_project_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      min_engagement_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      min_replacement_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      effective_date       DATE NOT NULL,
      status               ENUM('active','inactive') NOT NULL DEFAULT 'active',
      updated_by           INT UNSIGNED DEFAULT NULL,
      created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_service_target (service_id)
    ) ENGINE=InnoDB`);

    await db.query(`CREATE TABLE IF NOT EXISTS service_target_history (
      id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      service_id  INT UNSIGNED NOT NULL,
      changed_by  INT UNSIGNED DEFAULT NULL,
      action      VARCHAR(30) NOT NULL,
      old_values  TEXT DEFAULT NULL,
      new_values  TEXT DEFAULT NULL,
      changed_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sth_service (service_id, changed_at)
    ) ENGINE=InnoDB`);

    // History of every client / project movement + the upcoming exits that drive forecasts.
    await db.query(`CREATE TABLE IF NOT EXISTS engagement_events (
      id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      client_plan_id INT UNSIGNED DEFAULT NULL,
      client_id      INT UNSIGNED DEFAULT NULL,
      service_id     INT UNSIGNED DEFAULT NULL,
      event_type     VARCHAR(30) NOT NULL,
      effective_date DATE DEFAULT NULL,
      amount         DECIMAL(14,2) DEFAULT NULL,
      notes          TEXT DEFAULT NULL,
      is_active      TINYINT(1) NOT NULL DEFAULT 1,
      recorded_by    INT UNSIGNED DEFAULT NULL,
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ee_plan (client_plan_id),
      INDEX idx_ee_service (service_id, event_type, created_at)
    ) ENGINE=InnoDB`);

    // Only ONE open requirement per service + kind (uq_one_open). Closed rows have open_flag NULL,
    // so any amount of history can be kept without breaking the duplicate guard.
    await db.query(`CREATE TABLE IF NOT EXISTS service_replacement_requirements (
      id                    INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      req_code              VARCHAR(24) DEFAULT NULL,
      service_id            INT UNSIGNED NOT NULL,
      service_name          VARCHAR(255) NOT NULL,
      service_type          ENUM('recurring','project') NOT NULL,
      kind                  ENUM('current','forecast') NOT NULL DEFAULT 'current',
      target_count          INT NOT NULL DEFAULT 0,
      active_count          INT NOT NULL DEFAULT 0,
      shortfall_count       INT NOT NULL DEFAULT 0,
      target_value          DECIMAL(14,2) NOT NULL DEFAULT 0,
      active_value          DECIMAL(14,2) NOT NULL DEFAULT 0,
      value_gap             DECIMAL(14,2) NOT NULL DEFAULT 0,
      required_count        INT NOT NULL DEFAULT 1,
      min_replacement_value DECIMAL(14,2) NOT NULL DEFAULT 0,
      urgency               ENUM('very_high','high','medium','normal') NOT NULL DEFAULT 'high',
      urgency_reason        VARCHAR(255) DEFAULT NULL,
      deadline_date         DATE NOT NULL,
      forecast_date         DATE DEFAULT NULL,
      stage                 VARCHAR(40) NOT NULL DEFAULT 'sales_head_notified',
      status                ENUM('open','overdue','fulfilled','closed') NOT NULL DEFAULT 'open',
      resolution            VARCHAR(30) DEFAULT NULL,
      open_flag             TINYINT DEFAULT 1,
      sales_head_id         INT UNSIGNED DEFAULT NULL,
      assigned_to           INT UNSIGNED DEFAULT NULL,
      assigned_at           DATETIME DEFAULT NULL,
      pipeline_count        INT NOT NULL DEFAULT 0,
      pipeline_covered      TINYINT(1) NOT NULL DEFAULT 0,
      related_plan_ids      VARCHAR(255) DEFAULT NULL,
      related_info          TEXT DEFAULT NULL,
      generated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      deadline_notified_at  DATETIME DEFAULT NULL,
      overdue_at            DATETIME DEFAULT NULL,
      escalated_at          DATETIME DEFAULT NULL,
      fulfilled_at          DATETIME DEFAULT NULL,
      closed_at             DATETIME DEFAULT NULL,
      updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_req_code (req_code),
      UNIQUE KEY uq_one_open (service_id, kind, open_flag),
      INDEX idx_req_status (status, urgency),
      INDEX idx_req_assigned (assigned_to)
    ) ENGINE=InnoDB`);

    await db.query(`CREATE TABLE IF NOT EXISTS requirement_stage_log (
      id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      requirement_id INT UNSIGNED NOT NULL,
      from_stage     VARCHAR(40) DEFAULT NULL,
      to_stage       VARCHAR(40) NOT NULL,
      changed_by     INT UNSIGNED DEFAULT NULL,
      note           TEXT DEFAULT NULL,
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rsl_req (requirement_id, created_at)
    ) ENGINE=InnoDB`);

    await db.query(`CREATE TABLE IF NOT EXISTS requirement_notifications (
      id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      requirement_id INT UNSIGNED NOT NULL,
      user_id        INT UNSIGNED NOT NULL,
      type           VARCHAR(20) NOT NULL,
      severity       VARCHAR(10) NOT NULL DEFAULT 'medium',
      title          VARCHAR(255) NOT NULL,
      message        TEXT DEFAULT NULL,
      link           VARCHAR(255) DEFAULT NULL,
      dedupe_key     VARCHAR(40) NOT NULL DEFAULT '',
      is_read        TINYINT(1) NOT NULL DEFAULT 0,
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_req_notif (requirement_id, user_id, type, dedupe_key),
      INDEX idx_rn_user (user_id, is_read, created_at)
    ) ENGINE=InnoDB`);

    // One-time: switch the new Roles → Sales → "Service Replacements" toggle ON for the roles that
    // already run this feature (Sales Head, Sales Coordinator, Finance, CEO) so nobody loses access.
    // After this, the toggle is fully controlled from Roles & Permissions.
    const [[seeded]] = await db.query("SELECT COUNT(*) AS n FROM capacity_settings WHERE setting_key = 'access_seeded'");
    if (!seeded.n) {
      const names = [DEFAULT_SETTINGS.sales_head_role, DEFAULT_SETTINGS.coordinator_role, DEFAULT_SETTINGS.finance_role, 'CEO']
        .map((n) => n.trim().toLowerCase());
      await db.query(
        `INSERT IGNORE INTO role_submenu_permissions (role_id, module, submenu, can_access)
         SELECT r.id, 'revenue', 'service_replacements', 1 FROM roles r WHERE LOWER(TRIM(r.name)) IN (?)`,
        [names]
      );
      await db.query("INSERT IGNORE INTO capacity_settings (setting_key, setting_value) VALUES ('access_seeded', '1')");
    }

    console.log('[service-capacity] tables verified/created');
  } catch (err) {
    console.error('[service-capacity] ensure failed (non-fatal):', err.code, err.message);
  }
}

ensureServiceCapacity.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
module.exports = ensureServiceCapacity;
