const db = require('./db');

/**
 * Ensures the CEO Tracker tables exist (runs on server startup, safe to repeat).
 * No FK constraints, same convention as ensureReminderTables.js.
 * Every row is owned by user_id, so each person only ever sees their own tracker.
 */
async function ensureCeoTrackerTables() {
  try {
    // Daily to-do items (one row per task per date)
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_tasks (
        id                  INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id             INT UNSIGNED NOT NULL,
        task_date           DATE NOT NULL,
        title               VARCHAR(255) NOT NULL,
        description         TEXT,
        comment             TEXT,
        is_priority         TINYINT(1) NOT NULL DEFAULT 0,
        task_time           VARCHAR(8) DEFAULT NULL,
        is_completed        TINYINT(1) NOT NULL DEFAULT 0,
        completed_at        DATETIME DEFAULT NULL,
        carried_from_id     INT UNSIGNED DEFAULT NULL,
        carried_forward_to  DATE DEFAULT NULL,
        deleted             TINYINT(1) NOT NULL DEFAULT 0,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_user_date (user_id, task_date),
        INDEX idx_user_deleted (user_id, deleted)
      )
    `);

    // Recurring responsibilities (definitions)
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_mandatory (
        id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id      INT UNSIGNED NOT NULL,
        name         VARCHAR(255) NOT NULL,
        description  TEXT,
        frequency    ENUM('daily','weekly','monthly','setup') NOT NULL DEFAULT 'daily',
        sort_order   INT NOT NULL DEFAULT 0,
        is_active    TINYINT(1) NOT NULL DEFAULT 1,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id, is_active)
      )
    `);

    // One row per mandatory task per period (period_key = date / Monday date / YYYY-MM-01 / 'setup')
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_mandatory_logs (
        id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id       INT UNSIGNED NOT NULL,
        mandatory_id  INT UNSIGNED NOT NULL,
        period_key    VARCHAR(12) NOT NULL,
        is_completed  TINYINT(1) NOT NULL DEFAULT 0,
        completed_at  DATETIME DEFAULT NULL,
        comment       TEXT,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_mandatory_period (mandatory_id, period_key),
        INDEX idx_user_period (user_id, period_key)
      )
    `);

    // Activity trail for mandatory tasks (comments, completions, reopen)
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_activity (
        id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id       INT UNSIGNED NOT NULL,
        mandatory_id  INT UNSIGNED NOT NULL,
        period_key    VARCHAR(12) NOT NULL,
        action        VARCHAR(30) NOT NULL,
        note          TEXT,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_mandatory (mandatory_id, created_at)
      )
    `);

    // Meetings & business activities
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_meetings (
        id               INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id          INT UNSIGNED NOT NULL,
        title            VARCHAR(255) NOT NULL,
        category         ENUM('Sales','Client','Strategic','Recruitment','Finance','Project','Other') NOT NULL DEFAULT 'Other',
        meeting_date     DATE NOT NULL,
        start_time       VARCHAR(8) DEFAULT NULL,
        duration_minutes INT UNSIGNED DEFAULT NULL,
        participants     TEXT,
        summary          TEXT,
        decisions        TEXT,
        decision_type    ENUM('None','Strategic','Recruitment','Financial','Project','Other') NOT NULL DEFAULT 'None',
        follow_ups       TEXT,
        pending_items    TEXT,
        status           ENUM('Scheduled','Completed','Cancelled') NOT NULL DEFAULT 'Completed',
        deleted          TINYINT(1) NOT NULL DEFAULT 0,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_user_date (user_id, meeting_date)
      )
    `);

    // Saved AI reports (history)
    await db.query(`
      CREATE TABLE IF NOT EXISTS ceo_tracker_ai_reports (
        id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id       INT UNSIGNED NOT NULL,
        period_type   ENUM('daily','weekly','monthly') NOT NULL,
        period_start  DATE NOT NULL,
        period_end    DATE NOT NULL,
        report_json   LONGTEXT,
        facts_json    LONGTEXT,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user (user_id, created_at)
      )
    `);

    console.log('✅  CEO Tracker tables ready');
  } catch (err) {
    console.error('⚠️  CEO Tracker table setup error (non-fatal):', err.message);
  }
}

module.exports = ensureCeoTrackerTables;
