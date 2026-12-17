const db = require('./db');

/**
 * Centralised Credentials register (Company + Client sections).
 * - credentials:            one row per account. Secrets live only in password_enc (AES-256-GCM).
 * - credential_access:      extra employees granted access besides the responsible employee.
 * - credential_managers:    non-admin staff (e.g. Technical Lead) allowed to add/update/revoke.
 * - credential_audit_log:   append-only history of views, reveals and changes.
 * - credential_settings:    key/value store (company-approved recovery email / mobile).
 */
async function ensureCredentialsTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS credentials (
        id                  INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        section             ENUM('company','client') NOT NULL,
        account_name        VARCHAR(255) NOT NULL,
        username            VARCHAR(255) DEFAULT NULL,
        password_enc        TEXT DEFAULT NULL,
        vault_reference     VARCHAR(255) DEFAULT NULL,
        login_url           VARCHAR(500) DEFAULT NULL,
        ownership           VARCHAR(255) DEFAULT NULL,
        client_id           INT UNSIGNED DEFAULT NULL,
        client_name         VARCHAR(255) DEFAULT NULL,
        department          VARCHAR(100) DEFAULT NULL,
        responsible_user_id INT UNSIGNED DEFAULT NULL,
        purpose             TEXT DEFAULT NULL,
        recovery_email      VARCHAR(255) DEFAULT NULL,
        recovery_mobile     VARCHAR(50) DEFAULT NULL,
        recovery_notes      TEXT DEFAULT NULL,
        status              ENUM('active','inactive','suspended','revoked') NOT NULL DEFAULT 'active',
        dedupe_key          VARCHAR(500) DEFAULT NULL,
        deleted             TINYINT(1) NOT NULL DEFAULT 0,
        created_by          INT UNSIGNED DEFAULT NULL,
        updated_by          INT UNSIGNED DEFAULT NULL,
        created_at          DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at          DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_section (section, deleted),
        INDEX idx_responsible (responsible_user_id),
        INDEX idx_department (department),
        INDEX idx_dedupe (dedupe_key(191))
      ) ENGINE=InnoDB
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS credential_access (
        id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        credential_id INT UNSIGNED NOT NULL,
        user_id       INT UNSIGNED NOT NULL,
        granted_by    INT UNSIGNED DEFAULT NULL,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_cred_user (credential_id, user_id),
        INDEX idx_user (user_id)
      ) ENGINE=InnoDB
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS credential_managers (
        user_id    INT UNSIGNED PRIMARY KEY,
        granted_by INT UNSIGNED DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS credential_audit_log (
        id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        credential_id INT UNSIGNED DEFAULT NULL,
        user_id       INT UNSIGNED DEFAULT NULL,
        action        VARCHAR(50) NOT NULL,
        details       TEXT DEFAULT NULL,
        ip_address    VARCHAR(64) DEFAULT NULL,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_cred (credential_id),
        INDEX idx_user (user_id)
      ) ENGINE=InnoDB
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS credential_settings (
        k          VARCHAR(100) PRIMARY KEY,
        v          TEXT DEFAULT NULL,
        updated_by INT UNSIGNED DEFAULT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB
    `);
    console.log('[credentials] tables verified/created');
  } catch (err) {
    console.error('[credentials] ensureCredentialsTables failed:', err.code, err.message);
  }
}

module.exports = ensureCredentialsTables;
