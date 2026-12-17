const db = require('../config/db');
const { encrypt, decrypt } = require('../config/crypto');
const { isCeoUser } = require('../middleware/auth');

// ─────────────────────────────────────────────────────────────────────────────
// Centralised Credentials (Company + Client)
//  - Secrets are AES-256-GCM encrypted at rest and are NEVER returned by list/get.
//    They are only returned by POST /:id/reveal, which writes an audit entry.
//  - Managers (admin, CEO role, or listed in credential_managers) see and change
//    everything. Other employees only see non-revoked credentials where they are
//    the responsible employee or have been granted access.
// ─────────────────────────────────────────────────────────────────────────────

const SECTIONS = ['company', 'client'];
const STATUSES = ['active', 'inactive', 'suspended', 'revoked'];
const DEPARTMENTS = ['Delivery', 'Finance', 'HR', 'Sales', 'Management', 'Technical', 'Other'];

const clean = (v) => (v === undefined || v === null ? null : (String(v).trim() || null));
const ip = (req) => (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().split(',')[0].trim();

async function audit(req, credentialId, action, details) {
  try {
    await db.query(
      'INSERT INTO credential_audit_log (credential_id, user_id, action, details, ip_address) VALUES (?, ?, ?, ?, ?)',
      [credentialId || null, req.user?.id || null, action, details ? String(details).slice(0, 4000) : null, ip(req)]
    );
  } catch (e) {
    console.error('credential audit error:', e.message);
  }
}

async function isManager(user) {
  if (!user) return false;
  if (user.is_admin) return true;
  if (await isCeoUser(user)) return true;
  const [rows] = await db.query('SELECT 1 FROM credential_managers WHERE user_id = ? LIMIT 1', [user.id]);
  return rows.length > 0;
}

async function isTopAdmin(user) {
  return !!user && (user.is_admin || (await isCeoUser(user)));
}

async function getSettings() {
  const [rows] = await db.query('SELECT k, v FROM credential_settings');
  const out = { recovery_email: '', recovery_mobile: '' };
  rows.forEach((r) => { out[r.k] = r.v || ''; });
  return out;
}

const dedupeKey = (section, accountName, username, clientName) =>
  [section, accountName, username || '', section === 'client' ? clientName || '' : '']
    .map((s) => String(s).trim().toLowerCase()).join('|');

const SELECT_SQL = `
  SELECT c.id, c.section, c.account_name, c.username, c.vault_reference, c.login_url, c.ownership,
         c.client_id, c.client_name, c.department, c.responsible_user_id, c.purpose,
         c.recovery_email, c.recovery_mobile, c.recovery_notes, c.status,
         (c.password_enc IS NOT NULL AND c.password_enc <> '') AS has_secret,
         c.created_at, c.updated_at,
         CONCAT(ru.first_name, ' ', ru.last_name) AS responsible_name,
         ru.email AS responsible_email,
         (SELECT COUNT(*) FROM credential_access a WHERE a.credential_id = c.id) AS shared_count
  FROM credentials c
  LEFT JOIN users ru ON ru.id = c.responsible_user_id`;

function shape(r) {
  return { ...r, has_secret: !!r.has_secret };
}

/** Returns the credential row if `user` may see it (manager or assigned), else null. */
async function findAccessible(user, id, manager) {
  const params = [id];
  let scope = '';
  if (!manager) {
    scope = ` AND c.status <> 'revoked' AND (c.responsible_user_id = ? OR EXISTS
      (SELECT 1 FROM credential_access a WHERE a.credential_id = c.id AND a.user_id = ?))`;
    params.push(user.id, user.id);
  }
  const [rows] = await db.query(`${SELECT_SQL} WHERE c.id = ? AND c.deleted = 0${scope}`, params);
  return rows[0] || null;
}

function validate(body, { partial = false } = {}) {
  const errors = [];
  if (!partial || body.section !== undefined) {
    if (!SECTIONS.includes(body.section)) errors.push('section must be "company" or "client"');
  }
  if (!partial && !clean(body.account_name)) errors.push('Account name / platform is required');
  if (body.status !== undefined && !STATUSES.includes(body.status)) errors.push('Invalid status');
  return errors;
}

// ─── GET /api/credentials?section=&department=&status=&search=&mine=1 ─────────
exports.list = async (req, res) => {
  try {
    const manager = await isManager(req.user);
    const { section, department, status, search, mine } = req.query;
    const where = ['c.deleted = 0'];
    const params = [];

    if (!manager || mine === '1') {
      where.push(`c.status <> 'revoked' AND (c.responsible_user_id = ? OR EXISTS
        (SELECT 1 FROM credential_access a WHERE a.credential_id = c.id AND a.user_id = ?))`);
      params.push(req.user.id, req.user.id);
    }
    if (SECTIONS.includes(section)) { where.push('c.section = ?'); params.push(section); }
    if (department) { where.push('c.department = ?'); params.push(department); }
    if (STATUSES.includes(status)) { where.push('c.status = ?'); params.push(status); }
    if (search) {
      where.push('(c.account_name LIKE ? OR c.username LIKE ? OR c.client_name LIKE ? OR c.purpose LIKE ?)');
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    const [rows] = await db.query(
      `${SELECT_SQL} WHERE ${where.join(' AND ')} ORDER BY c.section, c.department, c.account_name`,
      params
    );
    return res.json({ is_manager: manager, data: rows.map(shape) });
  } catch (err) {
    console.error('List credentials error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/credentials/summary (managers) ──────────────────────────────────
exports.summary = async (_req, res) => {
  try {
    const [bySection] = await db.query(
      'SELECT section, COUNT(*) AS total FROM credentials WHERE deleted = 0 GROUP BY section');
    const [byDept] = await db.query(
      `SELECT section, COALESCE(NULLIF(department, ''), 'Unassigned') AS department, COUNT(*) AS total
       FROM credentials WHERE deleted = 0 GROUP BY section, department ORDER BY section, department`);
    const [byStatus] = await db.query(
      'SELECT status, COUNT(*) AS total FROM credentials WHERE deleted = 0 GROUP BY status');
    const [[unassigned]] = await db.query(
      'SELECT COUNT(*) AS total FROM credentials WHERE deleted = 0 AND responsible_user_id IS NULL');
    const [[noSecret]] = await db.query(
      `SELECT COUNT(*) AS total FROM credentials WHERE deleted = 0
         AND (password_enc IS NULL OR password_enc = '') AND (vault_reference IS NULL OR vault_reference = '')`);
    const [[noRecovery]] = await db.query(
      `SELECT COUNT(*) AS total FROM credentials WHERE deleted = 0 AND section = 'company'
         AND (recovery_email IS NULL OR recovery_email = '' OR recovery_mobile IS NULL OR recovery_mobile = '')`);
    return res.json({
      by_section: bySection, by_department: byDept, by_status: byStatus,
      unassigned: unassigned.total, without_secret_or_vault_reference: noSecret.total,
      company_missing_recovery: noRecovery.total,
    });
  } catch (err) {
    console.error('Credentials summary error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/credentials/:id ─────────────────────────────────────────────────
exports.getOne = async (req, res) => {
  try {
    const manager = await isManager(req.user);
    const row = await findAccessible(req.user, req.params.id, manager);
    if (!row) return res.status(404).json({ message: 'Credential not found' });
    let access = [];
    if (manager) {
      [access] = await db.query(
        `SELECT a.user_id, CONCAT(u.first_name, ' ', u.last_name) AS name, u.email, u.department, a.created_at
         FROM credential_access a JOIN users u ON u.id = a.user_id WHERE a.credential_id = ?`,
        [row.id]
      );
    }
    return res.json({ ...shape(row), access });
  } catch (err) {
    console.error('Get credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/credentials ────────────────────────────────────────────────────
async function insertCredential(body, userId, settings) {
  const section = body.section;
  let clientName = clean(body.client_name);
  let clientId = body.client_id ? Number(body.client_id) : null;
  if (clientId) {
    const [l] = await db.query('SELECT COALESCE(NULLIF(business_name, \'\'), name) AS n FROM leads WHERE id = ? AND deleted = 0', [clientId]);
    if (l.length) clientName = l[0].n; else clientId = null;
  }
  if (section === 'client' && !clientName) throw Object.assign(new Error('Client is required for client credentials'), { status: 400 });

  const accountName = clean(body.account_name);
  const username = clean(body.username);
  const key = dedupeKey(section, accountName, username, clientName);
  const [dup] = await db.query('SELECT id FROM credentials WHERE deleted = 0 AND dedupe_key = ? LIMIT 1', [key]);
  if (dup.length) throw Object.assign(new Error('Duplicate entry'), { status: 409, existingId: dup[0].id });

  // Company-owned accounts default to the CEO-approved recovery details.
  const recoveryEmail = clean(body.recovery_email) || (section === 'company' ? clean(settings.recovery_email) : null);
  const recoveryMobile = clean(body.recovery_mobile) || (section === 'company' ? clean(settings.recovery_mobile) : null);

  const [result] = await db.query(
    `INSERT INTO credentials
       (section, account_name, username, password_enc, vault_reference, login_url, ownership, client_id, client_name,
        department, responsible_user_id, purpose, recovery_email, recovery_mobile, recovery_notes, status,
        dedupe_key, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      section, accountName, username, encrypt(body.password), clean(body.vault_reference), clean(body.login_url),
      clean(body.ownership) || (section === 'company' ? 'Affixx Media' : clientName),
      clientId, section === 'client' ? clientName : null,
      clean(body.department), body.responsible_user_id ? Number(body.responsible_user_id) : null,
      clean(body.purpose), recoveryEmail, recoveryMobile, clean(body.recovery_notes),
      STATUSES.includes(body.status) ? body.status : 'active', key, userId, userId,
    ]
  );
  return result.insertId;
}

exports.create = async (req, res) => {
  try {
    const errors = validate(req.body);
    if (errors.length) return res.status(400).json({ message: errors.join('; ') });
    const id = await insertCredential(req.body, req.user.id, await getSettings());
    await audit(req, id, 'created', `${req.body.section}: ${clean(req.body.account_name)}`);
    return res.status(201).json({ id, message: 'Credential added' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message, existing_id: err.existingId });
    console.error('Create credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── PUT /api/credentials/:id ─────────────────────────────────────────────────
exports.update = async (req, res) => {
  try {
    const errors = validate(req.body, { partial: true });
    if (errors.length) return res.status(400).json({ message: errors.join('; ') });

    const [rows] = await db.query('SELECT * FROM credentials WHERE id = ? AND deleted = 0', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Credential not found' });
    const old = rows[0];
    const b = req.body;

    const plain = ['account_name', 'username', 'vault_reference', 'login_url', 'ownership', 'department',
      'purpose', 'recovery_email', 'recovery_mobile', 'recovery_notes', 'status', 'section'];
    const sets = [];
    const vals = [];
    const changes = [];
    for (const f of plain) {
      if (b[f] === undefined) continue;
      const nv = clean(b[f]);
      if (f === 'account_name' && !nv) return res.status(400).json({ message: 'Account name cannot be empty' });
      if ((old[f] ?? null) !== nv) { sets.push(`${f} = ?`); vals.push(nv); changes.push(`${f}: "${old[f] ?? ''}" -> "${nv ?? ''}"`); }
    }
    if (b.responsible_user_id !== undefined) {
      const nv = b.responsible_user_id ? Number(b.responsible_user_id) : null;
      if ((old.responsible_user_id ?? null) !== nv) {
        sets.push('responsible_user_id = ?'); vals.push(nv);
        changes.push(`responsible_user_id: ${old.responsible_user_id ?? ''} -> ${nv ?? ''}`);
      }
    }
    if (b.client_id !== undefined || b.client_name !== undefined) {
      let cid = b.client_id ? Number(b.client_id) : null;
      let cname = clean(b.client_name);
      if (cid) {
        const [l] = await db.query('SELECT COALESCE(NULLIF(business_name, \'\'), name) AS n FROM leads WHERE id = ? AND deleted = 0', [cid]);
        if (l.length) cname = l[0].n; else cid = null;
      }
      if ((old.client_id ?? null) !== cid || (old.client_name ?? null) !== cname) {
        sets.push('client_id = ?', 'client_name = ?'); vals.push(cid, cname);
        changes.push(`client: "${old.client_name ?? ''}" -> "${cname ?? ''}"`);
      }
    }
    // Secret: only re-encrypted when provided. The value is never logged.
    if (b.password !== undefined && b.password !== '') {
      sets.push('password_enc = ?'); vals.push(encrypt(b.password)); changes.push('secret: updated');
    } else if (b.clear_secret === true) {
      sets.push('password_enc = NULL'); changes.push('secret: cleared');
    }

    if (!sets.length) return res.status(400).json({ message: 'Nothing to update' });

    // Keep duplicate key consistent and block collisions.
    const merged = {
      section: b.section ?? old.section,
      account_name: clean(b.account_name) ?? old.account_name,
      username: b.username !== undefined ? clean(b.username) : old.username,
      client_name: b.client_name !== undefined ? clean(b.client_name) : old.client_name,
    };
    const key = dedupeKey(merged.section, merged.account_name, merged.username, merged.client_name);
    if (key !== old.dedupe_key) {
      const [dup] = await db.query('SELECT id FROM credentials WHERE deleted = 0 AND dedupe_key = ? AND id <> ? LIMIT 1', [key, old.id]);
      if (dup.length) return res.status(409).json({ message: 'Duplicate entry', existing_id: dup[0].id });
      sets.push('dedupe_key = ?'); vals.push(key);
    }
    sets.push('updated_by = ?'); vals.push(req.user.id);

    await db.query(`UPDATE credentials SET ${sets.join(', ')} WHERE id = ?`, [...vals, old.id]);
    await audit(req, old.id, 'updated', changes.join('; '));
    return res.json({ message: 'Credential updated' });
  } catch (err) {
    console.error('Update credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/credentials/:id/revoke  (status -> revoked, keeps history) ─────
exports.revoke = async (req, res) => {
  try {
    const [r] = await db.query(
      "UPDATE credentials SET status = 'revoked', updated_by = ? WHERE id = ? AND deleted = 0", [req.user.id, req.params.id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Credential not found' });
    await audit(req, Number(req.params.id), 'revoked', clean(req.body?.reason));
    return res.json({ message: 'Credential access revoked' });
  } catch (err) {
    console.error('Revoke credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── DELETE /api/credentials/:id (soft delete, admin/CEO only) ────────────────
exports.remove = async (req, res) => {
  try {
    const [r] = await db.query('UPDATE credentials SET deleted = 1, updated_by = ? WHERE id = ? AND deleted = 0', [req.user.id, req.params.id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Credential not found' });
    await audit(req, Number(req.params.id), 'deleted', null);
    return res.json({ message: 'Credential deleted' });
  } catch (err) {
    console.error('Delete credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/credentials/:id/reveal ─────────────────────────────────────────
exports.reveal = async (req, res) => {
  try {
    const manager = await isManager(req.user);
    const row = await findAccessible(req.user, req.params.id, manager);
    if (!row) return res.status(404).json({ message: 'Credential not found' });
    if (row.status !== 'active' && !manager) return res.status(403).json({ message: 'This account is not currently active' });
    const [[s]] = await db.query('SELECT password_enc FROM credentials WHERE id = ?', [row.id]);
    await audit(req, row.id, 'secret_revealed', null);
    return res.json({ password: decrypt(s.password_enc), vault_reference: row.vault_reference });
  } catch (err) {
    console.error('Reveal credential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── Access grants (managers) ─────────────────────────────────────────────────
exports.grantAccess = async (req, res) => {
  try {
    const userId = Number(req.body.user_id);
    if (!userId) return res.status(400).json({ message: 'user_id is required' });
    const [u] = await db.query('SELECT id FROM users WHERE id = ? AND deleted = 0 AND is_active = 1', [userId]);
    if (!u.length) return res.status(404).json({ message: 'User not found' });
    const [c] = await db.query('SELECT id FROM credentials WHERE id = ? AND deleted = 0', [req.params.id]);
    if (!c.length) return res.status(404).json({ message: 'Credential not found' });
    await db.query('INSERT IGNORE INTO credential_access (credential_id, user_id, granted_by) VALUES (?, ?, ?)', [req.params.id, userId, req.user.id]);
    await audit(req, Number(req.params.id), 'access_granted', `user ${userId}`);
    return res.json({ message: 'Access granted' });
  } catch (err) {
    console.error('Grant credential access error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.revokeAccess = async (req, res) => {
  try {
    const [r] = await db.query('DELETE FROM credential_access WHERE credential_id = ? AND user_id = ?', [req.params.id, req.params.userId]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Access grant not found' });
    await audit(req, Number(req.params.id), 'access_revoked', `user ${req.params.userId}`);
    return res.json({ message: 'Access revoked' });
  } catch (err) {
    console.error('Revoke credential access error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/credentials/audit?credential_id= (managers) ─────────────────────
exports.auditLog = async (req, res) => {
  try {
    const params = [];
    let where = '1=1';
    if (req.query.credential_id) { where += ' AND l.credential_id = ?'; params.push(req.query.credential_id); }
    const [rows] = await db.query(
      `SELECT l.id, l.credential_id, l.action, l.details, l.ip_address, l.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name, c.account_name
       FROM credential_audit_log l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN credentials c ON c.id = l.credential_id
       WHERE ${where} ORDER BY l.id DESC LIMIT 500`, params);
    return res.json(rows);
  } catch (err) {
    console.error('Credential audit error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── Settings: company-approved recovery details (admin/CEO) ──────────────────
exports.getSettings = async (_req, res) => {
  try { return res.json(await getSettings()); }
  catch (err) { console.error(err); return res.status(500).json({ message: 'Server error' }); }
};

exports.updateSettings = async (req, res) => {
  try {
    for (const k of ['recovery_email', 'recovery_mobile']) {
      if (req.body[k] === undefined) continue;
      await db.query(
        'INSERT INTO credential_settings (k, v, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v), updated_by = VALUES(updated_by)',
        [k, clean(req.body[k]), req.user.id]);
    }
    await audit(req, null, 'settings_updated', 'company recovery details');
    return res.json(await getSettings());
  } catch (err) {
    console.error('Credential settings error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// Applies the approved company recovery details to company credentials missing them.
exports.applyRecoveryDefaults = async (req, res) => {
  try {
    const s = await getSettings();
    if (!s.recovery_email && !s.recovery_mobile) {
      return res.status(400).json({ message: 'Set the company recovery email / mobile first' });
    }
    const [r] = await db.query(
      `UPDATE credentials SET
         recovery_email  = IF(recovery_email  IS NULL OR recovery_email  = '', ?, recovery_email),
         recovery_mobile = IF(recovery_mobile IS NULL OR recovery_mobile = '', ?, recovery_mobile),
         updated_by = ?
       WHERE deleted = 0 AND section = 'company'
         AND ((recovery_email IS NULL OR recovery_email = '') OR (recovery_mobile IS NULL OR recovery_mobile = ''))`,
      [s.recovery_email || null, s.recovery_mobile || null, req.user.id]);
    await audit(req, null, 'recovery_defaults_applied', `${r.affectedRows} company credentials updated`);
    return res.json({ updated: r.affectedRows });
  } catch (err) {
    console.error('Apply recovery defaults error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── Managers list (admin/CEO) ────────────────────────────────────────────────
exports.listManagers = async (_req, res) => {
  const [rows] = await db.query(
    `SELECT m.user_id, CONCAT(u.first_name, ' ', u.last_name) AS name, u.email, u.designation
     FROM credential_managers m JOIN users u ON u.id = m.user_id`);
  return res.json(rows);
};
exports.addManager = async (req, res) => {
  const userId = Number(req.body.user_id);
  if (!userId) return res.status(400).json({ message: 'user_id is required' });
  await db.query('INSERT IGNORE INTO credential_managers (user_id, granted_by) VALUES (?, ?)', [userId, req.user.id]);
  await audit(req, null, 'manager_added', `user ${userId}`);
  return res.json({ message: 'Manager added' });
};
exports.removeManager = async (req, res) => {
  await db.query('DELETE FROM credential_managers WHERE user_id = ?', [req.params.userId]);
  await audit(req, null, 'manager_removed', `user ${req.params.userId}`);
  return res.json({ message: 'Manager removed' });
};

// ─── Pickers ──────────────────────────────────────────────────────────────────
exports.options = async (_req, res) => {
  try {
    const [users] = await db.query(
      `SELECT id, CONCAT(first_name, ' ', last_name) AS name, email, department
       FROM users WHERE deleted = 0 AND is_active = 1 ORDER BY first_name`);
    const [clients] = await db.query(
      `SELECT id, COALESCE(NULLIF(business_name, ''), name) AS name FROM leads
       WHERE deleted = 0 AND client_code IS NOT NULL AND client_code <> '' ORDER BY name`);
    return res.json({ users, clients, departments: DEPARTMENTS, statuses: STATUSES });
  } catch (err) {
    console.error('Credential options error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/credentials/import  (managers) ─────────────────────────────────
// Body: { rows: [{ section, account_name, username, vault_reference, ownership, client_name,
//   department, responsible_email, purpose, recovery_email, recovery_mobile, status, login_url }] }
// Any "password" field is deliberately ignored: secrets must be entered through the
// vault form (or live in the external vault, referenced by vault_reference).
exports.importRows = async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ message: 'No rows supplied' });
    if (rows.length > 2000) return res.status(400).json({ message: 'Maximum 2000 rows per import' });

    const settings = await getSettings();
    const [users] = await db.query('SELECT id, LOWER(email) AS email FROM users WHERE deleted = 0');
    const byEmail = new Map(users.map((u) => [u.email, u.id]));
    const [leads] = await db.query(
      `SELECT id, LOWER(COALESCE(NULLIF(business_name, ''), name)) AS n FROM leads WHERE deleted = 0 AND client_code IS NOT NULL AND client_code <> ''`);
    const byClient = new Map(leads.map((l) => [l.n, l.id]));

    const result = { created: 0, duplicates: [], errors: [], unmatched_employees: [] };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const line = i + 2; // row 1 is the header in the sheet
      const section = String(r.section || '').trim().toLowerCase();
      const body = {
        section,
        account_name: r.account_name,
        username: r.username,
        vault_reference: r.vault_reference,
        login_url: r.login_url,
        ownership: r.ownership,
        client_name: r.client_name,
        client_id: r.client_name ? byClient.get(String(r.client_name).trim().toLowerCase()) : null,
        department: r.department,
        purpose: r.purpose,
        recovery_email: r.recovery_email,
        recovery_mobile: r.recovery_mobile,
        recovery_notes: r.recovery_notes,
        status: String(r.status || 'active').trim().toLowerCase(),
      };
      if (r.responsible_email) {
        const uid = byEmail.get(String(r.responsible_email).trim().toLowerCase());
        if (uid) body.responsible_user_id = uid;
        else result.unmatched_employees.push({ line, email: r.responsible_email });
      }
      const errs = validate(body);
      if (errs.length) { result.errors.push({ line, message: errs.join('; ') }); continue; }
      try {
        const id = await insertCredential(body, req.user.id, settings);
        result.created++;
        await audit(req, id, 'imported', `${section}: ${clean(body.account_name)}`);
      } catch (e) {
        if (e.status === 409) result.duplicates.push({ line, existing_id: e.existingId, account: body.account_name });
        else result.errors.push({ line, message: e.message });
      }
    }
    return res.json(result);
  } catch (err) {
    console.error('Import credentials error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/credentials/reconcile (managers) ───────────────────────────────
// Compares the master sheet rows against the CRM register (no secrets involved).
exports.reconcile = async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    const [crm] = await db.query(
      'SELECT id, section, account_name, username, client_name, department, responsible_user_id, dedupe_key FROM credentials WHERE deleted = 0');
    const crmByKey = new Map(crm.map((c) => [c.dedupe_key, c]));
    const sheetKeys = new Set();
    const missingInCrm = [];
    rows.forEach((r, i) => {
      const section = String(r.section || '').trim().toLowerCase();
      const key = dedupeKey(section, r.account_name || '', clean(r.username), clean(r.client_name));
      if (sheetKeys.has(key)) missingInCrm.push({ line: i + 2, account: r.account_name, reason: 'duplicate row in sheet' });
      sheetKeys.add(key);
      if (!crmByKey.has(key)) missingInCrm.push({ line: i + 2, account: r.account_name, reason: 'not in CRM' });
    });
    const onlyInCrm = crm.filter((c) => !sheetKeys.has(c.dedupe_key))
      .map((c) => ({ id: c.id, account: c.account_name, section: c.section }));
    const unassigned = crm.filter((c) => !c.responsible_user_id).map((c) => ({ id: c.id, account: c.account_name }));
    const noDepartment = crm.filter((c) => !c.department).map((c) => ({ id: c.id, account: c.account_name }));
    return res.json({
      sheet_rows: rows.length, crm_records: crm.length,
      missing_in_crm: missingInCrm, only_in_crm: onlyInCrm, unassigned, no_department: noDepartment,
      matched: rows.length - missingInCrm.length,
    });
  } catch (err) {
    console.error('Reconcile credentials error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── Middleware ───────────────────────────────────────────────────────────────
exports.requireManager = async (req, res, next) => {
  try {
    if (await isManager(req.user)) return next();
    return res.status(403).json({ message: 'Credential manager access required' });
  } catch (err) {
    console.error('requireManager error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.requireTopAdmin = async (req, res, next) => {
  try {
    if (await isTopAdmin(req.user)) return next();
    return res.status(403).json({ message: 'Admin or CEO access required' });
  } catch (err) {
    console.error('requireTopAdmin error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
