const db = require('../config/db');
const path = require('path');
const fs = require('fs');
const { getUserModulePermission, canApproveProjects } = require('../middleware/auth');

/**
 * GET /api/clients
 * Returns all leads with status = 'Won' or lead_stage = 'Won' (i.e. converted clients)
 */
exports.list = async (req, res) => {
  try {
    const { search, sortBy, sortOrder } = req.query;
    let where = "l.deleted = 0 AND (l.status = 'Won' OR l.lead_stage = 'Won')";
    const params = [];

    if (search) {
      where += ' AND (l.name LIKE ? OR l.business_name LIKE ? OR l.email LIKE ? OR l.phone LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    // Non-admin: check permission scope
    if (!req.user.is_admin) {
      const perms = await getUserModulePermission(req.user.id, 'clients');
      const canView = perms.can_view ?? 0;

      if (canView === 0) {
        return res.json({ clients: [], total: 0 });
      }

      if (canView < 2) {
        where += ' AND (l.assigned_to = ? OR l.created_by = ?)';
        params.push(req.user.id, req.user.id);
      }
    }

    // Allowed sort columns
    const allowedSortColumns = { client_code: 'l.client_code', name: 'l.name', business_name: 'l.business_name' };
    const order = allowedSortColumns[sortBy]
      ? `${allowedSortColumns[sortBy]} ${sortOrder === 'asc' ? 'ASC' : 'DESC'}`
      : 'l.converted_at DESC, l.updated_at DESC';

    const [rows] = await db.query(
      `SELECT l.*,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              CONCAT(u_created.first_name,  ' ', u_created.last_name)  AS created_by_name
       FROM leads l
       LEFT JOIN users u_assigned ON u_assigned.id = l.assigned_to
       LEFT JOIN users u_created  ON u_created.id  = l.created_by
       WHERE ${where}
       ORDER BY ${order}`,
      params
    );

    return res.json({ clients: rows, total: rows.length });
  } catch (err) {
    console.error('Clients list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/clients/dropdown
 * Lightweight list of converted clients for dropdowns (quotations, invoices, etc.)
 */
exports.dropdown = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, name, business_name, email, phone, address, city, state, lead_id
       FROM leads
       WHERE deleted = 0 AND (status = 'Won' OR lead_stage = 'Won')
       ORDER BY COALESCE(NULLIF(business_name, ''), name) ASC`
    );
    return res.json({ clients: rows });
  } catch (err) {
    console.error('Clients dropdown error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/clients/:id
 * Returns full client detail with related projects, invoices, follow-ups
 */
exports.getOne = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT l.*,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              CONCAT(u_created.first_name,  ' ', u_created.last_name)  AS created_by_name
       FROM leads l
       LEFT JOIN users u_assigned ON u_assigned.id = l.assigned_to
       LEFT JOIN users u_created  ON u_created.id  = l.created_by
       WHERE l.id = ? AND l.deleted = 0 AND (l.status = 'Won' OR l.lead_stage = 'Won')`,
      [req.params.id]
    );

    if (rows.length === 0) return res.status(404).json({ message: 'Client not found' });

    const client = rows[0];

    // Non-admin access check
    if (!req.user.is_admin) {
      const perms = await getUserModulePermission(req.user.id, 'clients');
      const canView = perms.can_view ?? 0;

      if (canView === 0) {
        return res.status(403).json({ message: 'Access denied' });
      }

      if (canView < 2 && client.assigned_to !== req.user.id && client.created_by !== req.user.id) {
        return res.status(403).json({ message: 'Access denied' });
      }
    }

    // Fetch social links
    const [links] = await db.query('SELECT * FROM lead_social_links WHERE lead_id = ?', [client.id]);
    client.social_links = links;

    // Fetch follow-ups
    const [followUps] = await db.query(
      `SELECT f.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.lead_id = ?
       ORDER BY f.created_at DESC`,
      [client.id]
    );
    client.follow_ups = followUps;

    // Fetch related projects
    const [projects] = await db.query(
      `SELECT p.id, p.title, p.status, p.start_date, p.end_date, p.project_type
       FROM projects p
       WHERE p.client_id = ? AND p.deleted = 0
       ORDER BY p.created_at DESC`,
      [client.id]
    );
    client.projects = projects;

    // Fetch project services (across all client projects)
    if (projects.length > 0) {
      const projectIds = projects.map(p => p.id);
      const [projectServices] = await db.query(
        `SELECT ps.*, s.name AS service_name, s.icon AS service_icon, s.service_type,
                p.title AS project_title,
                (SELECT COUNT(*) FROM service_cycles sc WHERE sc.project_service_id = ps.id) AS cycle_count,
                (SELECT sc.status FROM service_cycles sc WHERE sc.project_service_id = ps.id ORDER BY sc.cycle_number DESC LIMIT 1) AS latest_cycle_status
         FROM project_services ps
         JOIN services s ON s.id = ps.service_id
         JOIN projects p ON p.id = ps.project_id
         WHERE ps.project_id IN (?)
         ORDER BY p.title ASC, ps.created_at ASC`,
        [projectIds]
      );
      client.project_services = projectServices;
    } else {
      client.project_services = [];
    }

    // Fetch related invoices
    const [invoices] = await db.query(
      `SELECT i.id, i.invoice_number, i.status, i.bill_date, i.due_date, i.total_amount, i.paid_amount, i.balance_amount
       FROM invoices i
       WHERE i.lead_id = ? AND i.deleted = 0
       ORDER BY i.created_at DESC`,
      [client.id]
    );
    client.invoices = invoices;

    // Fetch related expenses
    const [expenses] = await db.query(
      `SELECT e.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.client_id = ? AND e.deleted = 0
       ORDER BY e.expense_date DESC`,
      [client.id]
    );
    client.expenses = expenses;

    // Fetch related tasks (via project_tasks junction)
    // Rule 1: hide tasks from paused/skipped cycles for non-admin users on the Accounts page;
    //         admins can still see (and edit) them here.
    const tasksWhere = req.user && !req.user.is_admin
      ? `AND NOT EXISTS (
           SELECT 1 FROM cycle_tasks ct_ac
           JOIN service_cycles sc_ac ON sc_ac.id = ct_ac.cycle_id
           WHERE ct_ac.task_id = t.id AND sc_ac.status IN ('paused', 'skipped')
         )`
      : '';
    const [tasks] = await db.query(
      `SELECT t.id, t.title, t.status, t.priority, t.deadline, t.is_active,
              CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name
       FROM tasks t
       INNER JOIN project_tasks pt ON pt.task_id = t.id
       INNER JOIN projects p ON p.id = pt.project_id
       LEFT JOIN users u ON u.id = t.assigned_to
       WHERE p.client_id = ? AND t.deleted = 0 ${tasksWhere}
       ORDER BY t.created_at DESC`,
      [client.id]
    );
    client.tasks = tasks;

    // Fetch related tickets
    const [tickets] = await db.query(
      `SELECT tk.id, tk.title, tk.status, tk.priority, tk.ticket_type, tk.due_date,
              CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name
       FROM tickets tk
       LEFT JOIN users u ON u.id = tk.assigned_to
       WHERE tk.related_to_type = 'client' AND tk.related_to_id = ? AND tk.deleted = 0
       ORDER BY tk.created_at DESC`,
      [client.id]
    );
    client.tickets = tickets;

    // Fetch related shoots
    const [shoots] = await db.query(
      `SELECT s.id, s.project_campaign_name, s.shoot_date, s.start_time, s.end_time,
              s.location_type, s.city, s.status, s.shoot_status
       FROM shoots s
       WHERE s.client_brand_id = ? AND s.deleted = 0
       ORDER BY s.shoot_date DESC`,
      [client.id]
    );
    client.shoots = shoots;

    // Fetch onboarding A
    const [onbA] = await db.query('SELECT * FROM client_onboarding_a WHERE client_id = ?', [client.id]);
    client.onboarding_a = onbA.length > 0 ? onbA[0] : null;

    // Fetch onboarding B
    const [onbB] = await db.query('SELECT * FROM client_onboarding_b WHERE client_id = ?', [client.id]);
    client.onboarding_b = onbB.length > 0 ? onbB[0] : null;

    // Fetch client files
    const [files] = await db.query(
      `SELECT cf.*, CONCAT(u.first_name, ' ', u.last_name) AS uploaded_by_name
       FROM client_files cf
       LEFT JOIN users u ON u.id = cf.uploaded_by
       WHERE cf.client_id = ?
       ORDER BY cf.created_at DESC`,
      [client.id]
    );
    client.files = files;

    // Fetch client folders
    const [folders] = await db.query(
      `SELECT cf.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM client_folders cf
       LEFT JOIN users u ON u.id = cf.created_by
       WHERE cf.client_id = ?
       ORDER BY cf.name ASC`,
      [client.id]
    );
    client.folders = folders;

    // Fetch client notes
    const [notes] = await db.query(
      `SELECT cn.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM client_notes cn
       LEFT JOIN users u ON u.id = cn.created_by
       WHERE cn.client_id = ?
       ORDER BY cn.created_at DESC`,
      [client.id]
    );
    client.notes = notes;

    // Fetch DRS sections
    const [drs] = await db.query(
      `SELECT d.*, CONCAT(u.first_name, ' ', u.last_name) AS completed_by_name
       FROM client_drs d
       LEFT JOIN users u ON u.id = d.completed_by
       WHERE d.client_id = ?`,
      [client.id]
    );
    client.drs = {};
    for (const row of drs) {
      client.drs[row.section] = row;
    }

    return res.json(client);
  } catch (err) {
    console.error('Client getOne error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// ONBOARDING A
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/clients/:id/onboarding-a
 * Save or update Onboarding A data
 */
exports.saveOnboardingA = async (req, res) => {
  try {
    const clientId = req.params.id;
    const { company_name, client_name, designation, email, phone, full_address, gst_number, start_date, industry, completed } = req.body;

    // Check if record exists
    const [existing] = await db.query('SELECT id FROM client_onboarding_a WHERE client_id = ?', [clientId]);

    if (existing.length > 0) {
      await db.query(
        `UPDATE client_onboarding_a SET
          company_name = ?, client_name = ?, designation = ?, email = ?, phone = ?,
          full_address = ?, gst_number = ?, start_date = ?, industry = ?, completed = ?
         WHERE client_id = ?`,
        [company_name, client_name, designation, email, phone, full_address, gst_number, start_date || null, industry, completed ? 1 : 0, clientId]
      );
    } else {
      await db.query(
        `INSERT INTO client_onboarding_a (client_id, company_name, client_name, designation, email, phone, full_address, gst_number, start_date, industry, completed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [clientId, company_name, client_name, designation, email, phone, full_address, gst_number, start_date || null, industry, completed ? 1 : 0]
      );
    }

    const [result] = await db.query('SELECT * FROM client_onboarding_a WHERE client_id = ?', [clientId]);
    return res.json(result[0]);
  } catch (err) {
    console.error('Save onboarding A error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// ONBOARDING B
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/clients/:id/onboarding-b
 * Save or update Onboarding B data
 */
const ONB_B_FORM_TYPES = ['clothing', 'education', 'hospitality', 'real_estate', 'restaurant', 'personal_branding', 'general'];
const ONB_B_TEXT_COLS = [
  'client_code', 'business_name', 'business_tagline', 'business_hours', 'business_category', 'business_address',
  'business_phone', 'business_whatsapp', 'about_business', 'years_in_business', 'years_in_industry',
  'current_business_performance', 'daily_sales', 'monthly_sales', 'daily_walkin', 'avg_customer',
  'key_offers_usps', 'key_offers', 'business_usps', 'advertising_regulations_explain',
  'social_existing_id', 'social_existing_password', 'social_new_email', 'social_new_phone',
  'digital_promotion_goals', 'goal_month_1', 'goal_month_2', 'goal_month_3',
  'previous_digital_marketing_report', 'brand_guidelines', 'brand_guidelines_text', 'logo_file_path',
  'approval_contact_name', 'approval_contact_designation', 'approval_contact_number', 'approval_contact_time',
];
const ONB_B_ENUM_COLS = {
  mode_of_business: 'online',
  advertising_regulations: 'no',
  social_media_credentials: 'existing',
  previous_digital_marketing: 'no',
  brand_guidelines_exists: 'no',
  preferred_contact_mode: 'call',
  lead_followup_responsibility: 'client',
};
const ONB_B_JSON_COLS = ['products_services', 'photos_videos_paths', 'flyers_paths', 'brochures_paths'];
const ONB_B_BOOL_COLS = ['asset_logo', 'asset_photos_videos', 'asset_flyers', 'asset_brochures'];

// Keep only simple values (text, numbers, lists of text) in extra_data.
function cleanOnboardingExtra(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    if (!/^[a-z0-9_]{1,60}$/i.test(k)) continue;
    if (Array.isArray(v)) out[k] = v.filter(x => typeof x === 'string').map(x => x.slice(0, 500)).slice(0, 50);
    else if (typeof v === 'string') out[k] = v.slice(0, 5000);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

exports.saveOnboardingB = async (req, res) => {
  try {
    const clientId = req.params.id;
    // Who can save Onboarding B:
    //  - admins
    //  - users with access to the Clients module (Clients page > Onboarding tab)
    //  - users with "Approvals" on Accounts (projects module can_approve)
    if (!req.user.is_admin) {
      const clientPerms = await getUserModulePermission(req.user.id, 'clients');
      const hasClientsAccess = (clientPerms.can_view ?? 0) >= 1 || (clientPerms.can_edit ?? 0) >= 1;
      if (!hasClientsAccess && !(await canApproveProjects(req.user))) {
        return res.status(403).json({ message: 'You have view-only access to Onboarding B. Approvals permission on Accounts is required to edit.' });
      }
    }
    const data = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(data, k);

    const [existing] = await db.query('SELECT id, extra_data FROM client_onboarding_b WHERE client_id = ?', [clientId]);

    // Only columns present in the request are written, so fields the form no
    // longer sends keep their stored values.
    const fields = {};
    ONB_B_TEXT_COLS.forEach(c => { if (has(c)) fields[c] = data[c] || null; });
    Object.entries(ONB_B_ENUM_COLS).forEach(([c, def]) => { if (has(c)) fields[c] = data[c] || def; });
    ONB_B_JSON_COLS.forEach(c => { if (has(c)) fields[c] = data[c] ? JSON.stringify(data[c]) : null; });
    ONB_B_BOOL_COLS.forEach(c => { if (has(c)) fields[c] = data[c] ? 1 : 0; });

    if (has('form_type')) {
      fields.form_type = ONB_B_FORM_TYPES.includes(data.form_type) ? data.form_type : null;
    }

    if (has('extra_data')) {
      let previous = {};
      try { previous = existing.length > 0 && existing[0].extra_data ? JSON.parse(existing[0].extra_data) : {}; } catch (e) { previous = {}; }
      const merged = { ...previous, ...cleanOnboardingExtra(data.extra_data) };
      fields.extra_data = JSON.stringify(merged);
    }

    fields.completed = data.completed ? 1 : 0;

    if (existing.length > 0) {
      const setClauses = Object.keys(fields).map(k => `${k} = ?`).join(', ');
      await db.query(
        `UPDATE client_onboarding_b SET ${setClauses} WHERE client_id = ?`,
        [...Object.values(fields), clientId]
      );
    } else {
      const cols = ['client_id', ...Object.keys(fields)].join(', ');
      const placeholders = ['?', ...Object.keys(fields).map(() => '?')].join(', ');
      await db.query(
        `INSERT INTO client_onboarding_b (${cols}) VALUES (${placeholders})`,
        [clientId, ...Object.values(fields)]
      );
    }

    const [result] = await db.query('SELECT * FROM client_onboarding_b WHERE client_id = ?', [clientId]);
    return res.json(result[0]);
  } catch (err) {
    console.error('Save onboarding B error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
// ─────────────────────────────────────────────────────────────────────────────
// CLIENT NOTES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/clients/:id/notes
 */
exports.addNote = async (req, res) => {
  try {
    const clientId = req.params.id;
    const { title, content } = req.body;

    if (!content) return res.status(400).json({ message: 'Content is required' });

    const [result] = await db.query(
      'INSERT INTO client_notes (client_id, title, content, created_by) VALUES (?, ?, ?, ?)',
      [clientId, title || null, content, req.user.id]
    );

    const [note] = await db.query(
      `SELECT cn.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM client_notes cn LEFT JOIN users u ON u.id = cn.created_by
       WHERE cn.id = ?`,
      [result.insertId]
    );

    return res.status(201).json(note[0]);
  } catch (err) {
    console.error('Add note error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/clients/:id/notes/:noteId
 */
exports.deleteNote = async (req, res) => {
  try {
    await db.query('DELETE FROM client_notes WHERE id = ? AND client_id = ?', [req.params.noteId, req.params.id]);
    return res.json({ message: 'Note deleted' });
  } catch (err) {
    console.error('Delete note error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT FILES & FOLDERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/clients/:id/folders
 * Get all folders for a client
 */
exports.getFolders = async (req, res) => {
  try {
    const [folders] = await db.query(
      `SELECT cf.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM client_folders cf
       LEFT JOIN users u ON u.id = cf.created_by
       WHERE cf.client_id = ?
       ORDER BY cf.name ASC`,
      [req.params.id]
    );
    return res.json(folders);
  } catch (err) {
    console.error('Get folders error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/clients/:id/folders
 * Create a folder
 */
exports.createFolder = async (req, res) => {
  try {
    const { name, parent_id } = req.body;
    if (!name) return res.status(400).json({ message: 'Folder name is required' });

    const [result] = await db.query(
      'INSERT INTO client_folders (client_id, parent_id, name, created_by) VALUES (?, ?, ?, ?)',
      [req.params.id, parent_id || null, name, req.user.id]
    );

    const [folder] = await db.query('SELECT * FROM client_folders WHERE id = ?', [result.insertId]);
    return res.status(201).json(folder[0]);
  } catch (err) {
    console.error('Create folder error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/clients/:id/folders/:folderId
 */
exports.deleteFolder = async (req, res) => {
  try {
    await db.query('DELETE FROM client_folders WHERE id = ? AND client_id = ?', [req.params.folderId, req.params.id]);
    return res.json({ message: 'Folder deleted' });
  } catch (err) {
    console.error('Delete folder error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/clients/:id/files
 * Upload file(s) for a client
 */
exports.uploadFile = async (req, res) => {
  try {
    const clientId = req.params.id;
    const { category, folder_id } = req.body;

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ message: 'No files uploaded' });
    }

    const uploaded = [];
    for (const file of req.files) {
      const [result] = await db.query(
        'INSERT INTO client_files (client_id, folder_id, file_name, file_path, file_type, file_size, category, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [clientId, folder_id || null, file.originalname, file.path, file.mimetype, file.size, category || null, req.user.id]
      );
      uploaded.push({ id: result.insertId, file_name: file.originalname, file_path: file.path, file_type: file.mimetype, file_size: file.size, category, folder_id: folder_id || null });
    }

    return res.status(201).json(uploaded);
  } catch (err) {
    console.error('Upload file error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/clients/:id/files/:fileId/download
 * Force download a file
 */
exports.downloadFile = async (req, res) => {
  try {
    const [file] = await db.query('SELECT * FROM client_files WHERE id = ? AND client_id = ?', [req.params.fileId, req.params.id]);
    if (file.length === 0) {
      return res.status(404).json({ message: 'File not found in database' });
    }

    const storedPath = file[0].file_path.replace(/\\/g, '/');
    const fileName = file[0].file_name;
    const basename = path.basename(storedPath);

    // UPLOADS_DIR env var = stable path outside Hostinger versioned builds
    // e.g. /home/u627061298/domains/deploy.affixxmedia.com/nodejs/uploads
    const uploadsBase = process.env.UPLOADS_DIR || path.join(__dirname, '../../uploads');

    const candidates = [
      storedPath,                                                                    // 1. exactly as stored in DB
      path.join(uploadsBase, 'clients', req.params.id, basename),                   // 2. stable env-var path ← correct for Hostinger
      path.join(__dirname, '../../uploads', 'clients', req.params.id, basename),    // 3. relative to current build
      path.join(process.cwd(), 'uploads', 'clients', req.params.id, basename),      // 4. relative to cwd
    ];

    let resolvedPath = null;
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        resolvedPath = candidate;
        break;
      }
    }

    if (!resolvedPath) {
      console.error('downloadFile: file not found. tried:', candidates);
      return res.status(404).json({ message: 'File not found on disk' });
    }

    res.download(resolvedPath, fileName);
  } catch (err) {
    console.error('Download file error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/clients/:id/files/:fileId/info
 * Diagnostic: returns DB record + disk existence check
 */
exports.fileInfo = async (req, res) => {
  try {
    const [file] = await db.query('SELECT * FROM client_files WHERE id = ? AND client_id = ?', [req.params.fileId, req.params.id]);
    if (file.length === 0) {
      const [allFiles] = await db.query('SELECT id, file_name, file_path FROM client_files WHERE client_id = ?', [req.params.id]);
      return res.json({ found: false, clientId: req.params.id, fileId: req.params.fileId, allFilesForClient: allFiles });
    }

    const storedPath = file[0].file_path.replace(/\\/g, '/');
    const uploadsIdx = storedPath.indexOf('/uploads/');
    const relativePart = uploadsIdx !== -1
      ? storedPath.slice(uploadsIdx + 1)
      : storedPath.replace(/^.*[/\\]uploads[/\\]/, 'uploads/');

    const domainRoot = __dirname.replace(/\/hbuilds\/.*$/, '');

    const candidates = [
      storedPath,
      path.join(domainRoot, 'nodejs', relativePart),
      path.join(domainRoot, 'nodejs', 'uploads', 'clients', req.params.id, path.basename(storedPath)),
      path.join(__dirname, '../../', relativePart),
      path.join(process.cwd(), relativePart),
      path.join(process.cwd(), 'uploads', 'clients', req.params.id, path.basename(storedPath)),
    ];

    const results = candidates.map(c => ({ path: c, exists: fs.existsSync(c) }));

    return res.json({
      found: true,
      id: file[0].id,
      file_name: file[0].file_name,
      storedPath,
      __dirname,
      cwd: process.cwd(),
      candidates: results,
    });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

/**
 * DELETE /api/clients/:id/files/:fileId
 */
exports.deleteFile = async (req, res) => {
  try {
    const [file] = await db.query('SELECT * FROM client_files WHERE id = ? AND client_id = ?', [req.params.fileId, req.params.id]);
    if (file.length > 0) {
      // Try to delete physical file
      try { fs.unlinkSync(file[0].file_path); } catch (e) { /* ignore */ }
      await db.query('DELETE FROM client_files WHERE id = ?', [req.params.fileId]);
    }
    return res.json({ message: 'File deleted' });
  } catch (err) {
    console.error('Delete file error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT DRS (Discovery & Research Sheet)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/clients/:id/drs/:section
 * Save or update a DRS section
 */
exports.saveDrs = async (req, res) => {
  try {
    const clientId = req.params.id;
    const section = req.params.section;
    const { data, completed } = req.body;

    const validSections = ['account_manager', 'content_writer', 'graphic_designer', 'video_editor', 'videographer', 'ads_manager'];
    if (!validSections.includes(section)) {
      return res.status(400).json({ message: 'Invalid DRS section' });
    }

    const jsonData = JSON.stringify(data || {});
    const [existing] = await db.query('SELECT id FROM client_drs WHERE client_id = ? AND section = ?', [clientId, section]);

    if (existing.length > 0) {
      await db.query(
        `UPDATE client_drs SET data = ?, completed = ?, completed_by = ?, completed_at = ? WHERE client_id = ? AND section = ?`,
        [jsonData, completed ? 1 : 0, completed ? req.user.id : null, completed ? new Date() : null, clientId, section]
      );
    } else {
      await db.query(
        `INSERT INTO client_drs (client_id, section, data, completed, completed_by, completed_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [clientId, section, jsonData, completed ? 1 : 0, completed ? req.user.id : null, completed ? new Date() : null]
      );
    }

    const [result] = await db.query('SELECT * FROM client_drs WHERE client_id = ? AND section = ?', [clientId, section]);
    return res.json(result[0]);
  } catch (err) {
    console.error('Save DRS error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT SERVICES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/clients/:id/services
 * Returns all services (with their plans) assigned to this client via client_plans
 */
exports.getClientServices = async (req, res) => {
  try {
    const clientId = req.params.id;

    // Fetch all active client_plans for this client, grouped by service
    const [rows] = await db.query(
      `SELECT
         s.id          AS service_id,
         s.name        AS service_name,
         s.description AS service_description,
         s.icon        AS service_icon,
         cp.id         AS client_plan_id,
         cp.status     AS plan_status,
         cp.start_date,
         cp.end_date,
         cp.amount,
         cp.notes,
         cp.created_at AS assigned_at,
         p.id          AS plan_id,
         p.name        AS plan_name,
         p.price       AS plan_price,
         p.duration    AS plan_duration,
         CONCAT(u.first_name, ' ', u.last_name) AS assigned_by_name
       FROM client_plans cp
       INNER JOIN services s ON s.id = cp.service_id
       INNER JOIN plans    p ON p.id = cp.plan_id
       LEFT  JOIN users    u ON u.id = cp.created_by
       WHERE cp.client_id = ?
       ORDER BY cp.status = 'active' DESC, s.name ASC, cp.start_date DESC`,
      [clientId]
    );

    // Group by service
    const servicesMap = {};
    for (const row of rows) {
      if (!servicesMap[row.service_id]) {
        servicesMap[row.service_id] = {
          id: row.service_id,
          name: row.service_name,
          description: row.service_description,
          icon: row.service_icon,
          plans: [],
        };
      }
      servicesMap[row.service_id].plans.push({
        client_plan_id: row.client_plan_id,
        plan_id: row.plan_id,
        plan_name: row.plan_name,
        plan_price: row.plan_price,
        plan_duration: row.plan_duration,
        status: row.plan_status,
        start_date: row.start_date,
        end_date: row.end_date,
        amount: row.amount,
        notes: row.notes,
        assigned_at: row.assigned_at,
        assigned_by_name: row.assigned_by_name,
      });
    }

    return res.json(Object.values(servicesMap));
  } catch (err) {
    console.error('Get client services error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/clients/:id/services
 * Assign a service+plan to this client (delegates to client_plans)
 */
exports.addClientService = async (req, res) => {
  try {
    const clientId = req.params.id;
    const { plan_id, service_id, start_date, end_date, amount, notes } = req.body;

    if (!plan_id || !service_id || !start_date) {
      return res.status(400).json({ message: 'plan_id, service_id, and start_date are required' });
    }

    const [result] = await db.query(
      `INSERT INTO client_plans (client_id, plan_id, service_id, start_date, end_date, amount, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [clientId, plan_id, service_id, start_date, end_date || null, amount || 0, notes || null, req.user.id]
    );

    // Service Capacity Monitoring: record the addition and re-check targets
    const capacity = require('../helpers/serviceCapacity');
    capacity.logEngagementEvent({
      clientPlanId: result.insertId, clientId: Number(clientId), serviceId: service_id, type: 'added',
      effectiveDate: start_date, amount: amount || 0, userId: req.user.id,
    });
    capacity.scheduleCheck();

    const [row] = await db.query(
      `SELECT cp.*,
              p.name AS plan_name, p.price AS plan_price, p.duration AS plan_duration,
              s.name AS service_name, s.icon AS service_icon,
              CONCAT(u.first_name, ' ', u.last_name) AS assigned_by_name
       FROM client_plans cp
       INNER JOIN plans    p ON p.id = cp.plan_id
       INNER JOIN services s ON s.id = cp.service_id
       LEFT  JOIN users    u ON u.id = cp.created_by
       WHERE cp.id = ?`,
      [result.insertId]
    );

    return res.status(201).json(row[0]);
  } catch (err) {
    console.error('Add client service error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT RECENT ACTIVITY (aggregated timeline)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/clients/:id/activity
 * Returns recent activity across all modules for this client
 */
exports.getActivity = async (req, res) => {
  try {
    const clientId = req.params.id;
    const limit = parseInt(req.query.limit) || 30;
    const activities = [];

    // Follow-ups
    const [followUps] = await db.query(
      `SELECT f.id, f.note AS description, f.type, f.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.lead_id = ?
       ORDER BY f.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    followUps.forEach(r => activities.push({
      type: 'follow_up', icon: '', color: 'blue',
      title: `Follow-up logged — ${r.type || 'Note'}`,
      description: r.description, user: r.user_name, date: r.created_at
    }));

    // Tasks created for client's projects
    const [tasks] = await db.query(
      `SELECT t.id, t.title, t.created_at, t.status,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM tasks t
       INNER JOIN project_tasks pt ON pt.task_id = t.id
       INNER JOIN projects p ON p.id = pt.project_id
       LEFT JOIN users u ON u.id = t.created_by
       WHERE p.client_id = ? AND t.deleted = 0
       ORDER BY t.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    tasks.forEach(r => activities.push({
      type: 'task', icon: '', color: 'yellow',
      title: `Task created — ${r.title}`,
      description: `Status: ${r.status}`, user: r.user_name, date: r.created_at
    }));

    // Tickets
    const [tickets] = await db.query(
      `SELECT tk.id, tk.title, tk.status, tk.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM tickets tk
       LEFT JOIN users u ON u.id = tk.reported_by
       WHERE tk.related_to_type = 'client' AND tk.related_to_id = ? AND tk.deleted = 0
       ORDER BY tk.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    tickets.forEach(r => activities.push({
      type: 'ticket', icon: '', color: 'purple',
      title: `Ticket — ${r.title}`,
      description: `Status: ${r.status}`, user: r.user_name, date: r.created_at
    }));

    // Shoots
    const [shoots] = await db.query(
      `SELECT s.id, s.project_campaign_name, s.status, s.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM shoots s
       LEFT JOIN users u ON u.id = s.created_by
       WHERE s.client_brand_id = ? AND s.deleted = 0
       ORDER BY s.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    shoots.forEach(r => activities.push({
      type: 'shoot', icon: '', color: 'pink',
      title: `Shoot — ${r.project_campaign_name}`,
      description: `Status: ${r.status?.replace(/_/g, ' ')}`, user: r.user_name, date: r.created_at
    }));

    // Invoices
    const [invoices] = await db.query(
      `SELECT i.id, i.invoice_number, i.status, i.total_amount, i.created_at
       FROM invoices i
       WHERE i.lead_id = ? AND i.deleted = 0
       ORDER BY i.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    invoices.forEach(r => activities.push({
      type: 'invoice', icon: '', color: 'green',
      title: `Invoice ${r.invoice_number} — ₹${Number(r.total_amount).toLocaleString()}`,
      description: `Status: ${r.status}`, user: null, date: r.created_at
    }));

    // Expenses
    const [expenses] = await db.query(
      `SELECT e.id, e.title, e.amount, e.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM expenses e
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.client_id = ? AND e.deleted = 0
       ORDER BY e.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    expenses.forEach(r => activities.push({
      type: 'expense', icon: '', color: 'red',
      title: `Expense — ${r.title} (₹${Number(r.amount).toLocaleString()})`,
      description: null, user: r.user_name, date: r.created_at
    }));

    // Files uploaded
    const [files] = await db.query(
      `SELECT cf.id, cf.file_name, cf.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM client_files cf
       LEFT JOIN users u ON u.id = cf.uploaded_by
       WHERE cf.client_id = ?
       ORDER BY cf.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    files.forEach(r => activities.push({
      type: 'file', icon: '', color: 'indigo',
      title: `File uploaded — ${r.file_name}`,
      description: null, user: r.user_name, date: r.created_at
    }));

    // Notes
    const [notes] = await db.query(
      `SELECT cn.id, cn.title, cn.content, cn.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM client_notes cn
       LEFT JOIN users u ON u.id = cn.created_by
       WHERE cn.client_id = ?
       ORDER BY cn.created_at DESC LIMIT ?`,
      [clientId, limit]
    );
    notes.forEach(r => activities.push({
      type: 'note', icon: '', color: 'amber',
      title: `Note added${r.title ? ' — ' + r.title : ''}`,
      description: r.content?.substring(0, 100), user: r.user_name, date: r.created_at
    }));

    // DRS sections completed
    const [drs] = await db.query(
      `SELECT d.section, d.completed_at AS created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM client_drs d
       LEFT JOIN users u ON u.id = d.completed_by
       WHERE d.client_id = ? AND d.completed = 1`,
      [clientId]
    );
    drs.forEach(r => activities.push({
      type: 'drs', icon: '', color: 'green',
      title: `DRS completed — ${r.section?.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}`,
      description: null, user: r.user_name, date: r.created_at
    }));

    // Sort all by date descending and limit
    activities.sort((a, b) => new Date(b.date) - new Date(a.date));
    return res.json(activities.slice(0, limit));
  } catch (err) {
    console.error('Client activity error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
