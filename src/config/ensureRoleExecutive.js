const db = require('./db');

/**
 * roles.is_executive: users in a role with this flag (e.g. CEO) are not treated as
 * employees. They are excluded from employee lists, headcount, attendance, payroll etc.,
 * the same way admins are. Runs on startup; safe to run repeatedly.
 */
async function ensureRoleExecutive() {
  try {
    await db.query('ALTER TABLE roles ADD COLUMN IF NOT EXISTS is_executive TINYINT(1) NOT NULL DEFAULT 0');
    console.log('[roles] is_executive column verified');
  } catch (err) {
    console.error('[roles] ensureRoleExecutive failed (non-fatal):', err.message);
  }
}

module.exports = ensureRoleExecutive;
