const { validationResult } = require('express-validator');
const db = require('../config/db');
const A = require('../helpers/leadAccess');
const { getUserModulePermission } = require('../middleware/auth');
const { generateLeadId, markLeadWon } = require('../helpers/leadIds');

/**
 * GET /api/leads/dropdown
 * Lightweight list for dropdowns — returns id, name, business_name only
 */
exports.dropdown = async (req, res) => {
  try {
    let where = "l.deleted = 0 AND l.status NOT IN ('Won', 'Converted')";
    const params = [];
    // ?minimal=1 returns names only (no phone / email / address) for pickers that
    // do not need contact details, e.g. the Sales Meetings lead picker. Any booker can
    // pick any lead there, so it is not limited to the user's own leads.
    const minimal = req.query.minimal === '1';
    const columns = minimal
      ? 'l.id, l.name, l.business_name'
      : 'l.id, l.name, l.business_name, l.email, l.phone, l.address, l.city, l.state';
    // Contact details are only returned for leads the user may see (same rule as the leads list)
    if (!minimal) {
      // ?for=finance (Quotations page): users with Finance module access may link any lead
      let financeAccess = false;
      if (req.query.for === 'finance' && !req.user.is_admin) {
        const fin = await getUserModulePermission(req.user.id, 'finance');
        financeAccess = (fin.can_view || 0) >= 1;
      }
      if (!financeAccess) {
        const scope = await A.leadScope(req.user);
        where += scope.sql;
        params.push(...scope.params);
      }
    }
    const [rows] = await db.query(
      `SELECT ${columns} FROM leads l WHERE ${where} ORDER BY COALESCE(NULLIF(l.business_name, ''), l.name) ASC`,
      params
    );

    return res.json({ leads: rows });
  } catch (err) {
    console.error('Leads dropdown error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};



/**
 * GET /api/leads
 * Supports: search, temperature, source, status filters
 * Supports: pagination (page, limit)
 * Supports: sorting (sortBy, sortOrder)
 */
exports.list = async (req, res) => {
  try {
    const { temperature, source, status, search, industry, assigned_to, date_from, date_to, lead_stage, queue, created_on, created_hour, created_by, page = 1, limit = 50, sortBy = 'created_at', sortOrder = 'desc' } = req.query;
    let where = 'l.deleted = 0';
    const params = [];

    // Work queue (Unassigned / Fresh / Due today / Overdue / Waiting)
    if (queue) {
      const cond = A.queueConditions(A.todayIST())[queue];
      if (!cond) return res.status(400).json({ message: 'Invalid queue' });
      where += ` AND ${cond.sql}`;
      params.push(...cond.params);
    }

    if (temperature) { where += ' AND l.temperature = ?'; params.push(temperature); }
    if (source)      { where += ' AND l.source = ?';      params.push(source); }
    if (status)      { where += ' AND l.status = ?';      params.push(status); }
    if (industry)    { where += ' AND l.industry = ?';    params.push(industry); }
    if (lead_stage)  { where += ' AND l.lead_stage = ?';  params.push(lead_stage); }
    if (assigned_to) { where += ' AND l.assigned_to = ?'; params.push(assigned_to); }
    if (req.query.high_potential === '1' || req.query.high_potential === 'true') where += ' AND l.high_potential = 1';

    // Leads held to the research-points rule that still have fewer than the required points
    const researchGate = await A.getResearchGateFrom();
    const needsResearchSql = `(l.created_at >= ? AND (SELECT COUNT(*) FROM lead_research_points rp WHERE rp.lead_id = l.id) < ${A.RESEARCH_POINTS_REQUIRED})`;
    if (req.query.needs_research === '1' || req.query.needs_research === 'true') {
      where += ` AND ${needsResearchSql}`;
      params.push(researchGate);
    }
    // Drill-down from the hourly lead count: who created it, on which day, in which hour
    if (created_by && A.toIntOrNull(created_by)) { where += ' AND l.created_by = ?'; params.push(A.toIntOrNull(created_by)); }
    if (created_on && /^\d{4}-\d{2}-\d{2}$/.test(created_on)) { where += ' AND DATE(l.created_at) = ?'; params.push(created_on); }
    if (created_hour !== undefined && created_hour !== '' && /^\d{1,2}$/.test(String(created_hour))) {
      where += ' AND HOUR(l.created_at) = ?'; params.push(Number(created_hour));
    }
    if (date_from)   { where += ' AND DATE(l.created_at) >= ?'; params.push(date_from); }
    if (date_to)     { where += ' AND DATE(l.created_at) <= ?'; params.push(date_to); }
    if (search) {
      where += ' AND (l.name LIKE ? OR l.business_name LIKE ? OR l.email LIKE ? OR l.phone LIKE ? OR l.lead_id LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s, s);
    }

    // Non-admin: own leads (assigned / created / Closer of a meeting on the lead), or all with "All" level
    const scope = await A.leadScope(req.user);
    where += scope.sql;
    params.push(...scope.params);

    // Validate sortBy to prevent SQL injection
    const allowedSortColumns = ['created_at', 'name', 'business_name', 'status', 'temperature', 'source', 'lead_id', 'assigned_to'];
    const safeSortBy = allowedSortColumns.includes(sortBy) ? sortBy : 'created_at';
    const safeSortOrder = sortOrder.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // Queue conditions look at each lead's latest follow-up, so join it for every query below
    const fromSql = `leads l ${A.LATEST_FOLLOW_UP_JOIN}`;

    // Get total count for pagination
    const [countResult] = await db.query(
      `SELECT COUNT(*) AS total FROM ${fromSql} WHERE ${where}`,
      params
    );
    const total = countResult[0].total;

    // Get summary counts (from full filtered set, not paginated)
    const [summaryRows] = await db.query(
      `SELECT 
        COUNT(*) AS total,
        SUM(CASE WHEN l.temperature = 'hot' THEN 1 ELSE 0 END) AS hot,
        SUM(CASE WHEN l.temperature = 'warm' THEN 1 ELSE 0 END) AS warm,
        SUM(CASE WHEN l.temperature = 'cold' THEN 1 ELSE 0 END) AS cold
       FROM ${fromSql} WHERE ${where}`,
      params
    );
    const [needsRows] = await db.query(
      `SELECT COUNT(*) AS c FROM ${fromSql} WHERE ${where} AND ${needsResearchSql}`,
      [...params, researchGate]
    );
    const summary = {
      needs_research: Number(needsRows[0].c) || 0,
      total: summaryRows[0].total || 0,
      hot: summaryRows[0].hot || 0,
      warm: summaryRows[0].warm || 0,
      cold: summaryRows[0].cold || 0,
    };

    // Pagination
    const pageNum = Math.max(1, parseInt(page));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
    const offset = (pageNum - 1) * limitNum;

    const [rows] = await db.query(
      `SELECT l.*,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              CONCAT(u_created.first_name,  ' ', u_created.last_name)  AS created_by_name,
              lf.follow_up_date AS next_follow_up_date,
              (SELECT COUNT(*) FROM lead_research_points s WHERE s.lead_id = l.id) AS research_points
       FROM ${fromSql}
       LEFT JOIN users u_assigned ON u_assigned.id = l.assigned_to
       LEFT JOIN users u_created  ON u_created.id  = l.created_by
       WHERE ${where}
       ORDER BY l.${safeSortBy} ${safeSortOrder}
       LIMIT ? OFFSET ?`,
      [...params, limitNum, offset]
    );

    // Tell the page which leads are held to the research-points rule
    const gate = await A.getResearchGateFrom();
    rows.forEach((r) => {
      r.research_points = Number(r.research_points) || 0;
      r.research_required = A.isResearchRequired(r, gate) ? 1 : 0;
    });

    return res.json({
      leads: rows,
      summary,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error('Leads list error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/queues
 * Counts for the work queues, limited to the leads this user may see.
 */
exports.queues = async (req, res) => {
  try {
    const conds = A.queueConditions(A.todayIST());
    const scope = await A.leadScope(req.user);

    const selects = A.QUEUE_KEYS.map((k) => `COALESCE(SUM(CASE WHEN ${conds[k].sql} THEN 1 ELSE 0 END), 0) AS ${k}`);
    const params = [...A.QUEUE_KEYS.flatMap((k) => conds[k].params), ...scope.params];

    const [rows] = await db.query(
      `SELECT ${selects.join(', ')}
         FROM leads l ${A.LATEST_FOLLOW_UP_JOIN}
        WHERE l.deleted = 0${scope.sql}`,
      params
    );

    const counts = {};
    A.QUEUE_KEYS.forEach((k) => { counts[k] = Number(rows[0]?.[k]) || 0; });
    return res.json({ counts });
  } catch (err) {
    console.error('Lead queues error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/hourly?date=YYYY-MM-DD
 * How many leads each person created in each hour of the day (default: today, IST).
 * Admins and coordinators only. Hours 9 AM to 6 PM get a column each; anything outside goes to "other".
 */
const WORK_HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17];

exports.hourly = async (req, res) => {
  try {
    if (!(await A.canAssignLeads(req.user))) {
      return res.status(403).json({ message: 'Only a coordinator or admin can see the hourly lead count' });
    }

    const date = req.query.date || A.todayIST();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: 'date must be YYYY-MM-DD' });

    const scope = await A.leadScope(req.user);
    const [rows] = await db.query(
      `SELECT l.created_by AS user_id, HOUR(l.created_at) AS hr, COUNT(*) AS cnt,
              CONCAT(u.first_name, ' ', u.last_name) AS name
         FROM leads l LEFT JOIN users u ON u.id = l.created_by
        WHERE l.deleted = 0 AND DATE(l.created_at) = ?${scope.sql}
        GROUP BY l.created_by, HOUR(l.created_at), u.first_name, u.last_name`,
      [date, ...scope.params]
    );

    const people = new Map();
    const totals = { hours: Object.fromEntries(WORK_HOURS.map(h => [h, 0])), other: 0, total: 0 };
    rows.forEach((r) => {
      if (!people.has(r.user_id)) {
        people.set(r.user_id, {
          user_id: r.user_id, name: r.name || `User #${r.user_id}`,
          hours: Object.fromEntries(WORK_HOURS.map(h => [h, 0])), other: 0, total: 0,
        });
      }
      const p = people.get(r.user_id);
      const n = Number(r.cnt);
      if (WORK_HOURS.includes(r.hr)) { p.hours[r.hr] += n; totals.hours[r.hr] += n; }
      else { p.other += n; totals.other += n; }
      p.total += n;
      totals.total += n;
    });

    return res.json({
      date,
      hours: WORK_HOURS,
      people: [...people.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
      totals,
    });
  } catch (err) {
    console.error('Leads hourly error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/recent?limit=15
 * The newest leads (typed in the CRM or imported from a Google Sheet). Admin only.
 */
exports.recent = async (req, res) => {
  try {
    if (!(await A.isSalesManager(req.user))) return res.status(403).json({ message: 'Access denied' });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 50);
    const [rows] = await db.query(
      `SELECT l.id, l.lead_id, l.name, l.business_name, l.phone, l.source, l.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
         FROM leads l LEFT JOIN users u ON u.id = l.created_by
        WHERE l.deleted = 0
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT ?`,
      [limit]
    );
    const [[{ today }]] = await db.query(
      'SELECT COUNT(*) AS today FROM leads WHERE deleted = 0 AND DATE(created_at) = ?',
      [A.todayIST()]
    );
    return res.json({ today: Number(today) || 0, leads: rows });
  } catch (err) {
    console.error('Leads recent error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/:id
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
       WHERE l.id = ? AND l.deleted = 0`,
      [req.params.id]
    );

    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const lead = rows[0];

    // Non-admin access check (own lead, "All" level, or the Closer of a meeting on this lead)
    if (!(await A.canViewLead(req.user, lead))) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Fetch social links
    const [links] = await db.query('SELECT * FROM lead_social_links WHERE lead_id = ?', [lead.id]);
    lead.social_links = links;

    // Fetch follow-ups
    const [followUps] = await db.query(
      `SELECT f.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.lead_id = ?
       ORDER BY f.created_at DESC`,
      [lead.id]
    );
    lead.follow_ups = followUps;

    // Fetch status history
    const [statusHistory] = await db.query(
      `SELECT h.*, CONCAT(u.first_name, ' ', u.last_name) AS changed_by_name
       FROM lead_status_history h
       LEFT JOIN users u ON u.id = h.changed_by
       WHERE h.lead_id = ?
       ORDER BY h.changed_at DESC`,
      [lead.id]
    );
    lead.status_history = statusHistory;

    // Who owned this lead, and who changed it
    try {
      const [assignHistory] = await db.query(
        `SELECT h.id, h.reason, h.changed_at,
                CONCAT(uf.first_name, ' ', uf.last_name) AS from_name,
                CONCAT(ut.first_name, ' ', ut.last_name) AS to_name,
                CONCAT(ub.first_name, ' ', ub.last_name) AS changed_by_name
           FROM lead_assignment_history h
           LEFT JOIN users uf ON uf.id = h.from_user_id
           LEFT JOIN users ut ON ut.id = h.to_user_id
           LEFT JOIN users ub ON ub.id = h.changed_by
          WHERE h.lead_id = ?
          ORDER BY h.changed_at DESC, h.id DESC`,
        [lead.id]
      );
      lead.assignment_history = assignHistory;
    } catch (histErr) {
      if (histErr.code !== 'ER_NO_SUCH_TABLE') throw histErr;
      lead.assignment_history = [];
    }

    // Research points (separate from the "Talk" points) and whether the 5-point rule applies to this lead
    const counts = await A.researchCounts([lead.id]);
    lead.research_points = counts.get(lead.id) || 0;
    lead.research_required = A.isResearchRequired(lead, await A.getResearchGateFrom()) ? 1 : 0;
    lead.research_points_needed = A.RESEARCH_POINTS_REQUIRED;

    return res.json(lead);
  } catch (err) {
    console.error('Lead getOne error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * POST /api/leads
 */
exports.create = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const {
    name, business_name, industry, service_required, budget_min, budget_max, no_budget_idea,
    purpose_of_services, phone, email, address, country, state, city, zip_code,
    temperature, source, status, current_marketing_status, assigned_to, social_links,
    resource, initial_followup, created_at: created_at_input,
    lead_stage, lead_score, expected_revenue, next_action, interested_services, brand_year,
    confirm_duplicate
  } = req.body;

  try {
    // Who the new lead belongs to. Only an admin can create a lead for someone else: a coordinator
    // assigns it from the lead after it has its research points, so the 5-point rule is not skipped.
    const isManager = await A.isSalesManager(req.user);
    const requestedOwner = A.toIntOrNull(assigned_to);
    if (assigned_to !== undefined && assigned_to !== null && assigned_to !== '' && !requestedOwner) {
      return res.status(400).json({ message: 'assigned_to must be a valid user' });
    }
    if (requestedOwner && requestedOwner !== req.user.id) {
      if (!isManager) {
        return res.status(403).json({ message: 'You can only create leads for yourself. Assign the lead from its page once it has 5 research points.' });
      }
      const [owner] = await db.query('SELECT id FROM users WHERE id = ? AND deleted = 0 AND is_active = 1', [requestedOwner]);
      if (!owner.length) return res.status(400).json({ message: 'The selected person was not found or is inactive' });
    }

    // Only Sales managers can set the creation date (a back-dated lead would skip the research-points rule)
    const created_at = isManager ? created_at_input : undefined;

    // Warn about an existing lead with the same phone number or business name
    if (!confirm_duplicate) {
      const duplicates = await A.findDuplicateLeads({ phone, business_name });
      if (duplicates.length) {
        return res.status(409).json({
          code: 'DUPLICATE_LEAD',
          message: 'A lead with the same phone number or business name already exists',
          duplicates,
        });
      }
    }

    // Generate lead_id (race-condition safe) — uses custom date if provided
    const lead_id = await generateLeadId(null, created_at || null);

    const [result] = await db.query(
      `INSERT INTO leads (lead_id, name, business_name, brand_year, industry, service_required, budget_min, budget_max, no_budget_idea,
        purpose_of_services, phone, email, address, country, state, city, zip_code,
        temperature, source, resource, status, current_marketing_status, assigned_to, created_by, created_at,
        lead_stage, lead_score, expected_revenue, next_action, interested_services)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        lead_id,
        name, business_name || null, brand_year || null, industry || null, service_required || null,
        no_budget_idea ? null : (budget_min || null),
        no_budget_idea ? null : (budget_max || null),
        no_budget_idea ? 1 : 0,
        purpose_of_services || null, phone || null, email || null,
        address || null, country || null, state || null, city || null, zip_code || null,
        temperature || 'cold', source || null, resource || null, status || 'New',
        current_marketing_status || null, requestedOwner, req.user.id,
        created_at ? new Date(created_at) : new Date(),
        lead_stage || 'New', lead_score || 1, expected_revenue || null,
        next_action || null,
        interested_services ? (Array.isArray(interested_services) ? interested_services.join(',') : interested_services) : null
      ]
    );

    const leadId = result.insertId;

    // Insert social links
    if (social_links && social_links.length > 0) {
      const linkValues = social_links
        .filter(sl => sl.platform && sl.url)
        .map(sl => [leadId, sl.platform, sl.url]);
      if (linkValues.length > 0) {
        await db.query(
          'INSERT INTO lead_social_links (lead_id, platform, url) VALUES ?',
          [linkValues]
        );
      }
    }

    // Insert initial follow-up if provided
    if (initial_followup && initial_followup.trim()) {
      await db.query(
        'INSERT INTO lead_follow_ups (lead_id, type, note, created_by) VALUES (?, ?, ?, ?)',
        [leadId, 'Initial Follow-up', initial_followup.trim(), req.user.id]
      );
    }

    // Record initial status in history
    await db.query(
      'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
      [leadId, '', status || 'New', req.user.id]
    );

    // Record the first owner
    if (requestedOwner) {
      try {
        await A.logAssignments([{ lead_id: leadId, from: null, to: requestedOwner }], req.user.id, 'Lead created');
      } catch (histErr) {
        console.error('Lead assignment history (create) failed:', histErr.message);
      }
    }

    const [rows] = await db.query('SELECT * FROM leads WHERE id = ?', [leadId]);
    res.emitSocket('leads:created', rows[0]);
    return res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Lead create error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * PUT /api/leads/:id
 */
exports.update = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const lead = rows[0];
    // Fix 3: Allow admin, creator, or assigned person to edit
    // Using == (loose) to handle int vs string type mismatch from JWT token
    if (!(await A.canEditLead(req.user, lead))) {
      return res.status(403).json({ message: 'You do not have permission to edit this lead' });
    }

    const allowed = [
      'name', 'business_name', 'brand_year', 'industry', 'service_required', 'budget_min', 'budget_max', 'no_budget_idea',
      'purpose_of_services', 'phone', 'email', 'address', 'country', 'state', 'city', 'zip_code',
      'temperature', 'source', 'resource', 'status', 'current_marketing_status', 'assigned_to',
      'lead_stage', 'lead_score', 'expected_revenue', 'next_action', 'interested_services'
    ];

    const updates = {};
    allowed.forEach(f => {
      if (req.body[f] !== undefined) {
        // Handle interested_services array → comma-separated string
        if (f === 'interested_services' && Array.isArray(req.body[f])) {
          updates[f] = req.body[f].join(',');
        } else {
          updates[f] = req.body[f];
        }
      }
    });

    // Fix 1 & 4: created_at and lead_id are read-only after creation — ignore any incoming value
    // (removing the old date-change / lead_id regeneration block that was causing the 500 crash)

    // Who owns the lead is changed only by a coordinator / admin, and is recorded in the assignment history.
    // An unchanged value (the edit form always sends it) is ignored.
    let ownerChange;
    if (updates.assigned_to !== undefined) {
      const rawOwner = updates.assigned_to;
      const newOwner = A.toIntOrNull(rawOwner);
      if (rawOwner !== null && rawOwner !== '' && !newOwner) {
        return res.status(400).json({ message: 'assigned_to must be a valid user' });
      }
      delete updates.assigned_to;
      if (newOwner !== (lead.assigned_to ?? null)) {
        if (!(await A.canAssignLeads(req.user))) {
          return res.status(403).json({ message: 'Only a coordinator or admin can change who a lead is assigned to' });
        }
        ownerChange = { newOwner };
      }
    }
    if (ownerChange) {
      const out = await A.assignLeads({
        leadIds: [lead.id], toUserId: ownerChange.newOwner, actor: req.user, reason: 'Changed from the lead edit form',
      });
      if (out.skipped.length) return res.status(400).json({ message: out.skipped[0].reason });
    }

    // Fix 2: no_budget_idea must be strictly checked (string "0" is truthy in JS)
    if (updates.no_budget_idea == 1) {
      updates.budget_min = null;
      updates.budget_max = null;
    }

    if (Object.keys(updates).length === 0 && !req.body.social_links && !ownerChange) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    // Track status change
    if (updates.status && updates.status !== lead.status) {
      await db.query(
        'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
        [req.params.id, lead.status, updates.status, req.user.id]
      );
    }

    if (Object.keys(updates).length > 0) {
      const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
      const values = [...Object.values(updates), req.params.id];
      await db.query(`UPDATE leads SET ${setClauses} WHERE id = ?`, values);
    }

    // The edit form can also set Won: give the lead its client code and conversion date
    if ((updates.lead_stage === 'Won' || updates.status === 'Won') && !lead.client_code) {
      await markLeadWon(req.params.id);
    }

    // Update social links (replace all)
    if (req.body.social_links !== undefined) {
      await db.query('DELETE FROM lead_social_links WHERE lead_id = ?', [req.params.id]);
      const linksArr = Array.isArray(req.body.social_links) ? req.body.social_links : [];
      const links = linksArr.filter(sl => sl.platform && sl.url);
      if (links.length > 0) {
        const linkValues = links.map(sl => [req.params.id, sl.platform, sl.url]);
        await db.query('INSERT INTO lead_social_links (lead_id, platform, url) VALUES ?', [linkValues]);
      }
    }

    const [updated] = await db.query('SELECT * FROM leads WHERE id = ?', [req.params.id]);
    res.emitSocket('leads:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Lead update error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * PATCH /api/leads/:id/status — Quick stage change (updates lead_stage as the single pipeline field)
 */
exports.updateStatus = async (req, res) => {
  try {
    const { status } = req.body; // 'status' param name kept for API backward compat
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!status) return res.status(400).json({ message: 'Stage is required' });

    const validStages = ['New', 'Contacted', 'Replied', 'Interested', 'Qualified', 'Meeting', 'Proposal', 'Negotiation', 'Long R&R', 'Won', 'Lost'];
    if (!validStages.includes(status)) {
      return res.status(400).json({ message: 'Invalid stage value' });
    }

    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const lead = rows[0];
    if (!(await A.canEditLead(req.user, lead))) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (lead.lead_stage === status) {
      return res.json({ message: 'Stage unchanged', lead });
    }

    // Record status change history
    await db.query(
      'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
      [req.params.id, lead.lead_stage || lead.status, status, req.user.id]
    );

    // Auto-derive temperature and score from new stage
    const stageTemperature = { 'New': 'cold', 'Contacted': 'cold', 'Replied': 'cold', 'Interested': 'warm', 'Qualified': 'warm', 'Meeting': 'hot', 'Proposal': 'hot', 'Negotiation': 'hot', 'Long R&R': 'warm', 'Won': 'hot', 'Lost': 'cold' };
    const stageScore = { 'New': 1, 'Contacted': 1, 'Replied': 2, 'Interested': 3, 'Qualified': 3, 'Meeting': 4, 'Proposal': 4, 'Negotiation': 4, 'Long R&R': 3, 'Won': 5, 'Lost': 1 };
    const temperature = stageTemperature[status] || 'cold';
    const lead_score = stageScore[status] || 1;

    // Won always goes through markLeadWon (client code + conversion date), same as every other path
    if (status === 'Won') {
      await markLeadWon(req.params.id);
    } else {
      await db.query('UPDATE leads SET lead_stage = ?, status = ?, temperature = ?, lead_score = ? WHERE id = ?', [status, status, temperature, lead_score, req.params.id]);
    }

    // A reason (sent when a card is dragged on the Kanban board) goes into the follow-up timeline.
    // The new entry becomes the lead's latest follow-up, so carry over the pending next follow-up
    // date, otherwise the lead would drop out of the Due today / Overdue queues.
    if (reason) {
      const [prev] = await db.query(
        'SELECT follow_up_date FROM lead_follow_ups WHERE lead_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        [req.params.id]
      );
      const from = lead.lead_stage || lead.status || 'New';
      await db.query(
        'INSERT INTO lead_follow_ups (lead_id, type, outcome, note, follow_up_date, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [req.params.id, 'Stage Change', null, `Stage changed from ${from} to ${status}. Reason: ${reason}`, prev[0]?.follow_up_date || null, req.user.id, new Date()]
      );
    }

    const [updated] = await db.query('SELECT * FROM leads WHERE id = ?', [req.params.id]);
    res.emitSocket('leads:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Lead updateStatus error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * DELETE /api/leads/:id (soft delete)
 */
exports.remove = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const lead = rows[0];
    if (!(await A.canDeleteLead(req.user, lead))) {
      return res.status(403).json({ message: 'You do not have permission to delete this lead' });
    }

    await db.query('UPDATE leads SET deleted = 1 WHERE id = ?', [req.params.id]);
    res.emitSocket('leads:deleted', { id: req.params.id });
    return res.json({ message: 'Lead deleted' });
  } catch (err) {
    console.error('Lead delete error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

// ─── Helper: Auto-derive lead_stage, lead_score, and temperature from follow-up outcome ─────
function deriveStageAndScore(outcome) {
  const map = {
    // Contact Outcomes
    'No Response':                  { stage: 'Contacted',    score: 1, temperature: 'cold' },
    'Callback Requested':           { stage: 'Contacted',    score: 2, temperature: 'cold' },
    'Shared Details':               { stage: 'Replied',      score: 2, temperature: 'cold' },
    // Interest Outcomes
    'Interested':                   { stage: 'Interested',   score: 3, temperature: 'warm' },
    'Not Interested':               { stage: 'Lost',         score: 1, temperature: 'cold' },
    // Qualification Outcomes
    'Budget Issue':                 { stage: 'Negotiation',  score: 3, temperature: 'warm' },
    'Timing Issue':                 { stage: 'Negotiation',  score: 3, temperature: 'warm' },
    'Already Working With Agency':  { stage: 'Lost',         score: 1, temperature: 'cold' },
    // Sales Outcomes
    'Meeting Scheduled':            { stage: 'Meeting',      score: 4, temperature: 'hot' },
    'Proposal Requested':           { stage: 'Proposal',     score: 4, temperature: 'hot' },
    'Negotiation Stage':            { stage: 'Negotiation',  score: 4, temperature: 'hot' },
    // Final Outcomes
    'Converted':                    { stage: 'Won',          score: 5, temperature: 'hot' },
    'Lost':                         { stage: 'Lost',         score: 1, temperature: 'cold' },
  };
  return map[outcome] || null;
}

/**
 * PUT /api/leads/:id/high-potential   Body: { value: true|false }
 * Manual star mark. Anyone who can see the lead can set or clear it.
 */
exports.setHighPotential = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });
    if (!(await A.canViewLead(req.user, rows[0]))) return res.status(403).json({ message: 'Access denied' });

    const value = req.body.value === true || req.body.value === 1 || req.body.value === '1' || req.body.value === 'true';
    await db.query(
      'UPDATE leads SET high_potential = ?, high_potential_by = ?, high_potential_at = ? WHERE id = ?',
      [value ? 1 : 0, value ? req.user.id : null, value ? new Date() : null, rows[0].id]
    );
    return res.json({ id: rows[0].id, high_potential: value ? 1 : 0 });
  } catch (err) {
    console.error('Set high potential error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/leads/:id/follow-ups
 */
exports.addFollowUp = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const { note, follow_up_date, type, outcome, created_at, lead_stage, lead_score, next_action } = req.body;

    // Validation: outcome and follow_up_date are required alongside note
    if (!outcome || !outcome.trim()) {
      return res.status(400).json({ message: 'Outcome is required' });
    }
    if (!follow_up_date) {
      return res.status(400).json({ message: 'Next follow-up date is required' });
    }

    // Research points must be filled before follow-ups can be added (Sales managers are exempt)
    if (!(await A.isSalesManager(req.user)) && A.isResearchRequired(rows[0], await A.getResearchGateFrom())) {
      const have = (await A.researchCounts([rows[0].id])).get(rows[0].id) || 0;
      if (have < A.RESEARCH_POINTS_REQUIRED) {
        return res.status(400).json({
          code: 'RESEARCH_POINTS_REQUIRED',
          message: `Add ${A.RESEARCH_POINTS_REQUIRED} research points to this lead before adding a follow-up (has ${have}).`,
        });
      }
    }

    const [result] = await db.query(
      'INSERT INTO lead_follow_ups (lead_id, type, outcome, note, follow_up_date, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [req.params.id, type || 'Phone Call', outcome || null, note, follow_up_date || null, req.user.id, created_at || new Date()]
    );

    // Auto-update lead stage, score & temperature from outcome, unless manually overridden
    const auto = outcome ? deriveStageAndScore(outcome) : null;
    const leadUpdates = {};

    if (lead_stage) {
      leadUpdates.lead_stage = lead_stage; // manual override takes priority
    } else if (auto?.stage) {
      // Only auto-advance — never go backwards (except to Lost/Won)
      const stageOrder = ['New','Contacted','Replied','Interested','Qualified','Meeting','Proposal','Negotiation','Long R&R','Won','Lost'];
      const [currentLead] = await db.query('SELECT lead_stage, lead_score, temperature FROM leads WHERE id = ?', [req.params.id]);
      const currentStageIdx = stageOrder.indexOf(currentLead[0]?.lead_stage || 'New');
      const newStageIdx = stageOrder.indexOf(auto.stage);
      // Always allow Won/Lost; otherwise only advance forward
      if (auto.stage === 'Won' || auto.stage === 'Lost' || newStageIdx > currentStageIdx) {
        leadUpdates.lead_stage = auto.stage;
      }
    }

    if (lead_score) {
      leadUpdates.lead_score = lead_score; // manual override
    } else if (auto?.score) {
      // Only increase score, never decrease (except on Lost)
      const [currentLead] = await db.query('SELECT lead_score FROM leads WHERE id = ?', [req.params.id]);
      const currentScore = currentLead[0]?.lead_score || 1;
      if (outcome === 'Not Interested' || outcome === 'Already Working With Agency' || outcome === 'Lost') {
        leadUpdates.lead_score = 1; // reset on loss
      } else if (auto.score > currentScore) {
        leadUpdates.lead_score = auto.score;
      }
    }

    // Auto-update temperature based on outcome
    if (auto?.temperature) {
      leadUpdates.temperature = auto.temperature;
    }

    if (next_action) leadUpdates.next_action = next_action;
    else if (auto?.stage) {
      // Auto-suggest next action based on stage
      const nextActionMap = {
        'Contacted':    'Follow-Up Call',
        'Replied':      'Follow-Up Call',
        'Interested':   'Schedule Meeting',
        'Qualified':    'Send Proposal',
        'Meeting':      'Send Proposal',
        'Proposal':     'Waiting for Client',
        'Negotiation':  'Send Pricing',
        'Won':          null,
        'Lost':         null,
      };
      const suggested = nextActionMap[leadUpdates.lead_stage || auto.stage];
      if (suggested) leadUpdates.next_action = suggested;
    }

    // Keep status field in sync with lead_stage (single source of truth)
    if (leadUpdates.lead_stage) {
      leadUpdates.status = leadUpdates.lead_stage;
    }

    if (Object.keys(leadUpdates).length > 0) {
      const setClauses = Object.keys(leadUpdates).map(k => `${k} = ?`).join(', ');
      const values = [...Object.values(leadUpdates), req.params.id];
      await db.query(`UPDATE leads SET ${setClauses} WHERE id = ?`, values);
    }

    // A follow-up that wins the lead (outcome "Converted" or a manual stage) gets a client code too
    if (leadUpdates.lead_stage === 'Won' && !rows[0].client_code) {
      await markLeadWon(req.params.id);
    }

    const [followUp] = await db.query(
      `SELECT f.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.id = ?`,
      [result.insertId]
    );

    return res.status(201).json(followUp[0]);
  } catch (err) {
    console.error('Follow-up create error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * PUT /api/leads/:id/follow-ups/:followUpId — Update a follow-up
 */
exports.updateFollowUp = async (req, res) => {
  try {
    const { id, followUpId } = req.params;

    const [rows] = await db.query('SELECT * FROM lead_follow_ups WHERE id = ? AND lead_id = ?', [followUpId, id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Follow-up not found' });

    const followUp = rows[0];

    // The creator, an admin, or someone with Sales Edit + View "All" can edit
    if (!req.user.is_admin && Number(followUp.created_by) !== Number(req.user.id)) {
      const perms = await getUserModulePermission(req.user.id, 'revenue');
      if (!((perms.can_edit || 0) >= 1 && (perms.can_view || 0) >= 2)) {
        return res.status(403).json({ message: 'Only the creator or admin can edit this follow-up' });
      }
    }

    const { type, note, outcome, follow_up_date, created_at } = req.body;

    const updates = {};
    if (type !== undefined) updates.type = type;
    if (outcome !== undefined) updates.outcome = outcome || null;
    if (note !== undefined) updates.note = note;
    if (follow_up_date !== undefined) updates.follow_up_date = follow_up_date || null;
    if (created_at !== undefined) updates.created_at = created_at || followUp.created_at;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    const values = [...Object.values(updates), followUpId];
    await db.query(`UPDATE lead_follow_ups SET ${setClauses} WHERE id = ?`, values);

    const [updated] = await db.query(
      `SELECT f.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.id = ?`,
      [followUpId]
    );

    return res.json(updated[0]);
  } catch (err) {
    console.error('Follow-up update error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/:id/follow-ups
 */
exports.getFollowUps = async (req, res) => {
  try {
    const [followUps] = await db.query(
      `SELECT f.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM lead_follow_ups f
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.lead_id = ?
       ORDER BY f.created_at DESC`,
      [req.params.id]
    );
    return res.json(followUps);
  } catch (err) {
    console.error('Follow-ups list error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/reminders/upcoming
 * Returns follow-ups that are due today or overdue (for notification bell)
 */
exports.getFollowUpReminders = async (req, res) => {
  try {
    let userFilter = '';
    const params = [];

    // Without View "All": only reminders for leads assigned to, created by, or follow-ups created by them
    const reminderPerms = req.user.is_admin ? null : await getUserModulePermission(req.user.id, 'revenue');
    if (!req.user.is_admin && (reminderPerms.can_view || 0) < 2) {
      userFilter = 'AND (l.assigned_to = ? OR l.created_by = ? OR f.created_by = ?)';
      params.push(req.user.id, req.user.id, req.user.id);
    }

    const [reminders] = await db.query(
      `SELECT f.id, f.lead_id, f.type, f.note, f.follow_up_date, f.created_at,
              l.name AS lead_name, l.lead_id AS lead_code,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name,
              DATEDIFF(CURDATE(), DATE(f.follow_up_date)) AS days_overdue
       FROM lead_follow_ups f
       JOIN leads l ON l.id = f.lead_id AND l.deleted = 0
       LEFT JOIN users u ON u.id = f.created_by
       WHERE f.follow_up_date IS NOT NULL
         AND (l.lead_stage NOT IN ('Won', 'Lost') OR l.lead_stage IS NULL)
         AND (l.status NOT IN ('Won', 'Lost') OR l.status IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM lead_follow_ups f2
           WHERE f2.lead_id = f.lead_id
             AND (f2.created_at > f.created_at OR (f2.created_at = f.created_at AND f2.id > f.id))
         )
         AND DATE(f.follow_up_date) <= DATE_ADD(CURDATE(), INTERVAL 7 DAY)
         AND DATE(f.follow_up_date) >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
         ${userFilter}
       ORDER BY 
         CASE 
           WHEN DATEDIFF(CURDATE(), DATE(f.follow_up_date)) = 0 THEN 1
           WHEN DATEDIFF(CURDATE(), DATE(f.follow_up_date)) > 0 THEN 2
           ELSE 3
         END,
         f.follow_up_date ASC
       LIMIT 30`,
      params
    );

    return res.json({ reminders, count: reminders.length });
  } catch (err) {
    console.error('Follow-up reminders error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/follow-ups/custom-options
 * Returns distinct custom types and outcomes used across all follow-ups
 */
exports.getFollowUpCustomOptions = async (req, res) => {
  try {
    const defaultTypes = ['Phone Call', 'Email', 'WhatsApp', 'Meeting', 'Instagram', 'LinkedIn', 'Proposal Discussion', 'Payment Follow-Up', 'Other', 'Initial Follow-up'];
    const defaultOutcomes = ['No Response', 'Callback Requested', 'Shared Details', 'Interested', 'Not Interested', 'Budget Issue', 'Timing Issue', 'Already Working With Agency', 'Meeting Scheduled', 'Proposal Requested', 'Negotiation Stage', 'Converted', 'Lost'];

    const [types] = await db.query(
      `SELECT DISTINCT type FROM lead_follow_ups WHERE type IS NOT NULL AND type != ''`
    );
    const [outcomes] = await db.query(
      `SELECT DISTINCT outcome FROM lead_follow_ups WHERE outcome IS NOT NULL AND outcome != ''`
    );

    const customTypes = types.map(r => r.type).filter(t => !defaultTypes.includes(t));
    const customOutcomes = outcomes.map(r => r.outcome).filter(o => !defaultOutcomes.includes(o));

    return res.json({ customTypes, customOutcomes });
  } catch (err) {
    console.error('Custom options error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * POST /api/leads/:id/convert
 * Convert a lead to client (set status = 'Won') — Admin only
 */
exports.convert = async (req, res) => {
  try {
    if (!(await A.isSalesManager(req.user))) {
      return res.status(403).json({ message: 'You do not have permission to convert leads to clients' });
    }

    const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Lead not found' });

    const lead = rows[0];
    if (lead.lead_stage === 'Won' || lead.status === 'Won') {
      return res.status(400).json({ message: 'Lead is already converted to client' });
    }

    // Record status change
    await db.query(
      'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
      [req.params.id, lead.lead_stage || lead.status, 'Won', req.user.id]
    );

    await markLeadWon(req.params.id);

    const [updated] = await db.query('SELECT * FROM leads WHERE id = ?', [req.params.id]);
    res.emitSocket('leads:updated', updated[0]);
    return res.json({ message: 'Lead converted to client successfully', lead: updated[0] });
  } catch (err) {
    console.error('Lead convert error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * PATCH /api/leads/bulk-reassign
 * Bulk reassign leads to a different user
 * Body: { lead_ids: [1,2,3], assigned_to: 5 }
 * - lead_ids: array of lead IDs to reassign (if empty/missing, reassigns ALL unassigned)
 * - assigned_to: user ID to assign leads to
 */
exports.bulkReassign = async (req, res) => {
  try {
    if (!(await A.canAssignLeads(req.user))) {
      return res.status(403).json({ message: 'Only a coordinator or admin can assign leads' });
    }

    const { lead_ids, reason } = req.body;
    const assignedTo = A.toIntOrNull(req.body.assigned_to);

    if (!assignedTo) {
      return res.status(400).json({ message: 'assigned_to (user ID) is required' });
    }

    // Verify the target user exists and can take leads
    const [targetUser] = await db.query(
      'SELECT id, first_name, last_name, emp_code FROM users WHERE id = ? AND deleted = 0 AND is_active = 1',
      [assignedTo]
    );
    if (targetUser.length === 0) {
      return res.status(404).json({ message: 'Target user not found or inactive' });
    }

    // Specific leads, or (Sales managers only) every lead nobody owns yet
    let ids = Array.isArray(lead_ids) ? lead_ids.map(Number).filter(Boolean) : [];
    if (ids.length === 0) {
      if (!(await A.isSalesManager(req.user))) return res.status(400).json({ message: 'Select the leads to assign' });
      const [unassigned] = await db.query('SELECT id FROM leads WHERE assigned_to IS NULL AND deleted = 0');
      ids = unassigned.map((r) => r.id);
    }

    const out = await A.assignLeads({
      leadIds: ids, toUserId: assignedTo, actor: req.user, reason: str(reason) || 'Reassigned',
    });

    const who = `${targetUser[0].first_name} ${targetUser[0].last_name}`;
    let message = `${out.assigned.length} lead(s) assigned to ${who}`;
    if (out.skipped.length) message += `, ${out.skipped.length} skipped`;

    return res.json({
      message,
      count: out.assigned.length,
      assigned: out.assigned,
      skipped: out.skipped,
      assigned_to: targetUser[0],
    });
  } catch (err) {
    console.error('Bulk reassign error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * PATCH /api/leads/:id/assign
 * Body: { assigned_to, reason? }   (assigned_to null/empty = unassign)
 * Coordinator or admin only. Needs 5 research points first (admins can override).
 */
exports.assign = async (req, res) => {
  try {
    if (!(await A.canAssignLeads(req.user))) {
      return res.status(403).json({ message: 'Only a coordinator or admin can assign leads' });
    }

    const assignedTo = A.toIntOrNull(req.body.assigned_to);
    if (assignedTo) {
      const [target] = await db.query('SELECT id FROM users WHERE id = ? AND deleted = 0 AND is_active = 1', [assignedTo]);
      if (!target.length) return res.status(404).json({ message: 'Target user not found or inactive' });
    }

    const [exists] = await db.query('SELECT id FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
    if (!exists.length) return res.status(404).json({ message: 'Lead not found' });

    const out = await A.assignLeads({
      leadIds: [Number(req.params.id)], toUserId: assignedTo, actor: req.user, reason: str(req.body.reason) || null,
    });
    if (!out.assigned.length) {
      return res.status(400).json({ message: out.skipped[0]?.reason || 'Nothing to change' });
    }

    const [rows] = await db.query('SELECT * FROM leads WHERE id = ?', [req.params.id]);
    return res.json(rows[0]);
  } catch (err) {
    console.error('Lead assign error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

/**
 * GET /api/leads/assignable-users
 * People a lead can be assigned to (active users), for the assign dialog.
 */
exports.assignableUsers = async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE deleted = 0 AND is_active = 1 ORDER BY first_name, last_name"
    );
    return res.json({ users: rows, can_assign: await A.canAssignLeads(req.user) });
  } catch (err) {
    console.error('Assignable users error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/leads/filter-options
 * Returns distinct values for filter dropdowns (source, industry, status, assigned users)
 */
exports.getFilterOptions = async (req, res) => {
  try {
    // Predefined options (always shown regardless of DB data)
    const predefinedStatuses = ['New', 'Contacted', 'Qualified', 'Proposal', 'Negotiation', 'Converted', 'Lost'];
    const predefinedSources = ['Google', 'Facebook', 'Instagram', 'LinkedIn', 'Referral', 'Cold Call', 'Website', 'WhatsApp', 'Event', 'Other'];
    const predefinedStages = ['New', 'Contacted', 'Replied', 'Interested', 'Qualified', 'Meeting', 'Proposal', 'Negotiation', 'Long R&R', 'Won', 'Lost'];

    // Get additional values from DB that may not be in predefined lists
    const [dbSources] = await db.query(
      "SELECT DISTINCT source FROM leads WHERE deleted = 0 AND source IS NOT NULL AND source != '' ORDER BY source"
    );
    const [dbStatuses] = await db.query(
      "SELECT DISTINCT status FROM leads WHERE deleted = 0 AND status IS NOT NULL ORDER BY status"
    );
    const [industries] = await db.query(
      "SELECT DISTINCT industry FROM leads WHERE deleted = 0 AND industry IS NOT NULL AND industry != '' ORDER BY industry"
    );
    const [dbStages] = await db.query(
      "SELECT DISTINCT lead_stage FROM leads WHERE deleted = 0 AND lead_stage IS NOT NULL AND lead_stage != '' ORDER BY lead_stage"
    );
    // Only users who actually have leads assigned to them (for filter dropdown)
    const [usersWithLeads] = await db.query(
      `SELECT DISTINCT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name 
       FROM users u 
       JOIN leads l ON l.assigned_to = u.id AND l.deleted = 0 
       WHERE u.deleted = 0 
       ORDER BY u.first_name`
    );

    // All active users (for assigning / bulk reassigning leads)
    const [allActiveUsers] = await db.query(
      "SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE deleted = 0 AND is_active = 1 ORDER BY first_name"
    );

    // Merge predefined + any extra from DB
    const allSources = [...new Set([...predefinedSources, ...dbSources.map(r => r.source)])];
    const allStatuses = [...new Set([...predefinedStatuses, ...dbStatuses.map(r => r.status)])];
    const allStages = [...new Set([...predefinedStages, ...dbStages.map(r => r.lead_stage)])];

    return res.json({
      sources: allSources,
      industries: industries.map(r => r.industry),
      statuses: allStatuses,
      stages: allStages,
      users: usersWithLeads,
      all_users: allActiveUsers,
    });
  } catch (err) {
    console.error('Lead filter options error:', err);
    return res.status(500).json({ message: err.message || 'Server error' });
  }
};
