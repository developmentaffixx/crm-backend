const { validationResult } = require('express-validator');
const db = require('../config/db');
const { getTeamScopeForHead, isCeoUser, getUserModulePermission } = require('../middleware/auth');

// Resolve how much of the ticket list the viewer may see.
//   seeAll   -> Admin, CEO, or tickets "View = All"
//   teamScope-> Team head scope (when not seeAll)
async function resolveTicketVisibility(user) {
  if (user.is_admin || (await isCeoUser(user))) {
    return { seeAll: true, teamScope: { isHead: false, teamIds: [], memberIds: [] } };
  }
  const perms = await getUserModulePermission(user.id, 'tickets');
  if ((perms.can_view ?? 0) >= 2) {
    return { seeAll: true, teamScope: { isHead: false, teamIds: [], memberIds: [] } };
  }
  const teamScope = await getTeamScopeForHead(user.id);
  return { seeAll: false, teamScope };
}

// True if the current user heads a team that the ticket's assignee belongs to.
async function isTicketInHeadScope(user, ticket) {
  if (!user || !ticket || !ticket.assigned_to) return false;
  const scope = await getTeamScopeForHead(user.id);
  if (scope.isHead && scope.memberIds.includes(ticket.assigned_to)) return true;
  // Also a head if any collaborator on the ticket is a team member.
  if (scope.isHead && scope.memberIds.length > 0) {
    const [collab] = await db.query(
      'SELECT 1 FROM ticket_assignees WHERE ticket_id = ? AND user_id IN (?) LIMIT 1',
      [ticket.id, scope.memberIds]
    );
    if (collab.length > 0) return true;
  }
  return false;
}

// Sync the ticket_assignees junction table: one primary + any collaborators.
// Mirrors syncAssignees() in the tasks controller.
async function syncTicketAssignees(ticketId, primaryUserId, collaboratorIds = []) {
  await db.query('DELETE FROM ticket_assignees WHERE ticket_id = ?', [ticketId]);
  if (primaryUserId) {
    await db.query(
      "INSERT INTO ticket_assignees (ticket_id, user_id, role) VALUES (?, ?, 'primary')",
      [ticketId, primaryUserId]
    );
  }
  for (const uid of collaboratorIds) {
    if (uid && uid !== primaryUserId) {
      await db.query(
        "INSERT IGNORE INTO ticket_assignees (ticket_id, user_id, role) VALUES (?, ?, 'collaborator')",
        [ticketId, uid]
      );
    }
  }
}

// True if the user is a collaborator (or primary) on the ticket via junction table.
async function isTicketAssignee(ticketId, userId) {
  const [rows] = await db.query(
    'SELECT 1 FROM ticket_assignees WHERE ticket_id = ? AND user_id = ? LIMIT 1',
    [ticketId, userId]
  );
  return rows.length > 0;
}

/**
 * GET /api/tickets/filter-options
 * Role-aware options for the Tickets Filter popover (mirrors tasks):
 *   - Admin / CEO / View=All -> scope 'all'   : all projects, teams, users
 *   - Team head              -> scope 'head'  : projects of head + team, own team(s), team members
 *   - Member                 -> scope 'member': only projects they are assigned to
 */
exports.filterOptions = async (req, res) => {
  try {
    const uid = req.user.id;
    const vis = await resolveTicketVisibility(req.user);
    let scope = 'member';
    const teamScope = vis.teamScope;
    if (vis.seeAll) scope = 'all';
    else if (teamScope.isHead && teamScope.memberIds.length > 0) scope = 'head';

    let projects;
    if (scope === 'all') {
      [projects] = await db.query('SELECT id, title FROM projects WHERE deleted = 0 ORDER BY title ASC');
    } else {
      const ids = scope === 'head' ? teamScope.memberIds : [uid];
      [projects] = await db.query(
        `SELECT DISTINCT p.id, p.title
           FROM projects p
          WHERE p.deleted = 0
            AND (
              p.created_by IN (?)
              OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id IN (?))
              OR EXISTS (SELECT 1 FROM project_service_members psm
                           JOIN project_services ps ON ps.id = psm.project_service_id
                          WHERE ps.project_id = p.id AND psm.user_id IN (?))
            )
          ORDER BY p.title ASC`,
        [ids, ids, ids]
      );
    }

    let teams = [];
    if (scope === 'all') {
      [teams] = await db.query('SELECT id, name FROM teams WHERE deleted = 0 ORDER BY name ASC');
    } else if (scope === 'head') {
      [teams] = await db.query(
        'SELECT id, name FROM teams WHERE deleted = 0 AND id IN (?) ORDER BY name ASC',
        [teamScope.teamIds]
      );
    }

    let users = [];
    if (scope === 'all') {
      [users] = await db.query(
        `SELECT id, first_name, last_name, avatar_url FROM users
          WHERE deleted = 0 AND is_active = 1 ORDER BY first_name, last_name`
      );
    } else if (scope === 'head') {
      [users] = await db.query(
        `SELECT id, first_name, last_name, avatar_url FROM users
          WHERE id IN (?) AND deleted = 0 ORDER BY first_name, last_name`,
        [teamScope.memberIds]
      );
    }

    return res.json({ scope, projects, teams, users });
  } catch (err) {
    console.error('Ticket filter-options error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/filter-users
 * Returns users the viewer may filter the ticket list by (mirrors tasks filterUsers).
 *   - Admin → all active users
 *   - Team head → only their team members
 *   - Otherwise → just themselves
 */
exports.filterUsers = async (req, res) => {
  try {
    const allActive = () =>
      db.query(
        `SELECT id, first_name, last_name, avatar_url
           FROM users
          WHERE deleted = 0 AND is_active = 1
          ORDER BY first_name, last_name`
      ).then(([rows]) => rows);

    const vis = await resolveTicketVisibility(req.user);
    if (vis.seeAll) return res.json(await allActive());

    const teamScope = vis.teamScope;
    if (teamScope.isHead && teamScope.memberIds.length > 0) {
      const [rows] = await db.query(
        `SELECT id, first_name, last_name, avatar_url
           FROM users
          WHERE id IN (?) AND deleted = 0
          ORDER BY first_name, last_name`,
        [teamScope.memberIds]
      );
      return res.json(rows);
    }

    const [self] = await db.query(
      'SELECT id, first_name, last_name, avatar_url FROM users WHERE id = ?',
      [req.user.id]
    );
    return res.json(self);
  } catch (err) {
    console.error('Ticket filter-users error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets
 */
exports.list = async (req, res) => {
  try {
    const { mode, status, priority, ticket_type, related_to_type, search, assigned_to, team_id, project_id } = req.query;
    const vis = await resolveTicketVisibility(req.user);

    // ── Pagination ──
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = (page - 1) * limit;

    // ── Sorting (whitelist columns to avoid SQL injection) ──
    const SORT_COLUMNS = {
      created_at: 't.created_at',
      due_date: 't.due_date',
      priority: "FIELD(t.priority, 'low', 'medium', 'high', 'critical')",
      status: 't.status',
      title: 't.title',
      ticket_id_code: 't.ticket_id_code',
    };
    const sortBy = SORT_COLUMNS[req.query.sort_by] || SORT_COLUMNS.due_date;
    const sortOrder = String(req.query.sort_order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // When sorting by due_date, push NULLs to the bottom regardless of direction
    const orderClause = (req.query.sort_by === 'due_date' || !req.query.sort_by)
      ? `t.due_date IS NULL, t.due_date ${sortOrder}`
      : `${sortBy} ${sortOrder}`;

    // ── Base filters shared by the list, count, and summary ──
    // `baseWhere` excludes the status filter so the summary reflects every
    // status; `where` adds the status filter for the paged rows + count.
    let baseWhere = 't.deleted = 0';
    const baseParams = [];

    if (mode) { baseWhere += ' AND t.mode = ?'; baseParams.push(mode); }
    if (priority) { baseWhere += ' AND t.priority = ?'; baseParams.push(priority); }
    if (ticket_type) { baseWhere += ' AND t.ticket_type = ?'; baseParams.push(ticket_type); }
    if (related_to_type) { baseWhere += ' AND t.related_to_type = ?'; baseParams.push(related_to_type); }
    if (search) {
      baseWhere += ' AND (t.title LIKE ? OR t.description LIKE ?)';
      const s = `%${search}%`;
      baseParams.push(s, s);
    }

    // Non-admin: only see tickets assigned to or reported by them.
    // Team heads additionally see tickets ASSIGNED TO any member of their
    // team(s). Reporter is not used for the team scope — a member may report a
    // ticket for someone outside the team, which is not the team's to see.
    if (project_id) { baseWhere += ' AND t.project_id = ?'; baseParams.push(project_id); }

    if (!vis.seeAll) {
      const teamScope = vis.teamScope;
      if (teamScope.isHead && teamScope.memberIds.length > 0) {
        const ph = teamScope.memberIds.map(() => '?').join(',');
        // Self (assignee/reporter/collaborator) OR any team member who is the
        // assignee or a collaborator of the ticket.
        baseWhere += ` AND (
          t.assigned_to = ? OR t.reported_by = ?
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_self WHERE ta_self.ticket_id = t.id AND ta_self.user_id = ?)
          OR t.assigned_to IN (${ph})
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_team WHERE ta_team.ticket_id = t.id AND ta_team.user_id IN (${ph}))
        )`;
        baseParams.push(req.user.id, req.user.id, req.user.id, ...teamScope.memberIds, ...teamScope.memberIds);
      } else {
        baseWhere += ` AND (
          t.assigned_to = ? OR t.reported_by = ?
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_self WHERE ta_self.ticket_id = t.id AND ta_self.user_id = ?)
        )`;
        baseParams.push(req.user.id, req.user.id, req.user.id);
      }
    }

    // ── assigned_to filter (primary or collaborator) ──
    if (assigned_to) {
      baseWhere += ` AND (t.assigned_to = ? OR EXISTS (
        SELECT 1 FROM ticket_assignees ta_f WHERE ta_f.ticket_id = t.id AND ta_f.user_id = ?
      ))`;
      baseParams.push(assigned_to, assigned_to);
    }

    // ── team_id filter / admin default exclusion (mirrors tasks module) ──
    if (team_id) {
      const tid = parseInt(team_id, 10);
      const teamScope2 = vis.seeAll ? { teamIds: [] } : vis.teamScope;
      const allowedTeam = vis.seeAll || (teamScope2.teamIds || []).includes(tid);
      if (allowedTeam && tid) {
        baseWhere += ` AND (
          t.assigned_to IN (SELECT tm.user_id FROM team_members tm WHERE tm.team_id = ?)
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_tf
                     JOIN team_members tm2 ON tm2.user_id = ta_tf.user_id
                     WHERE ta_tf.ticket_id = t.id AND tm2.team_id = ?)
        )`;
        baseParams.push(tid, tid);
      }
    } else if (vis.seeAll && !assigned_to) {
      // Admin default: hide tickets assigned to plain team members (role='member').
      // Mirrors tasks admin exclusion. Bypassed when team_id or assigned_to is active.
      baseWhere += ` AND (
        t.assigned_to IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM team_members tm_excl
          JOIN teams t_excl ON t_excl.id = tm_excl.team_id AND t_excl.deleted = 0
          WHERE tm_excl.user_id = t.assigned_to AND tm_excl.role = 'member'
        )
      )`;
    }

    // Cycle filter (paused/skipped/completed cycles hidden from the list)
    baseWhere += ` AND NOT (
      t.project_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM service_cycles sc_pause
        WHERE sc_pause.project_id = t.project_id AND sc_pause.status IN ('paused', 'skipped', 'completed')
          AND sc_pause.start_date <= COALESCE(t.due_date, t.created_at)
          AND sc_pause.end_date >= COALESCE(t.due_date, t.created_at)
      )
    )`;

    // Status filter applies only to the returned rows / page count
    let where = baseWhere;
    const params = [...baseParams];
    if (status) {
      where += ' AND t.status = ?';
      params.push(status);
    } else if (req.query.exclude_closed) {
      // Default list view hides closed AND resolved tickets (mirrors tasks hiding 'done')
      where += " AND t.status NOT IN ('closed', 'resolved')";
    }

    // ── Paged rows ──
    const [rows] = await db.query(
      `SELECT t.*,
              COALESCE((SELECT SUM(tl.duration) FROM ticket_time_logs tl WHERE tl.ticket_id = t.id), 0) AS time_spent,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              u_assigned.avatar_url AS assigned_to_avatar,
              u_assigned.first_name AS assigned_to_first_name,
              u_assigned.last_name AS assigned_to_last_name,
              CONCAT(u_reported.first_name, ' ', u_reported.last_name) AS reported_by_name,
              p.title AS project_title,
              cl.business_name AS client_brand_name
       FROM tickets t
       LEFT JOIN users u_assigned ON u_assigned.id = t.assigned_to
       LEFT JOIN users u_reported ON u_reported.id = t.reported_by
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN leads cl ON cl.id = t.related_to_id AND t.related_to_type = 'client'
       WHERE ${where}
       ORDER BY ${orderClause}, t.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // ── Attach collaborators to each ticket (mirrors tasks list) ──
    const ticketIds = rows.map(r => r.id);
    if (ticketIds.length > 0) {
      const [assigneeRows] = await db.query(
        `SELECT ta.ticket_id, ta.user_id, ta.role,
                CONCAT(u.first_name, ' ', u.last_name) AS name,
                u.avatar_url AS avatar
         FROM ticket_assignees ta
         JOIN users u ON u.id = ta.user_id
         WHERE ta.ticket_id IN (?)`,
        [ticketIds]
      );
      const assigneesMap = {};
      for (const a of assigneeRows) {
        if (!assigneesMap[a.ticket_id]) assigneesMap[a.ticket_id] = [];
        assigneesMap[a.ticket_id].push({ user_id: a.user_id, role: a.role, name: a.name, avatar: a.avatar });
      }
      for (const t of rows) t.assignees = assigneesMap[t.id] || [];
    }

    // ── Total count for the active status filter (drives pagination) ──
    const [[{ total_count }]] = await db.query(
      `SELECT COUNT(*) AS total_count FROM tickets t WHERE ${where}`,
      params
    );

    // ── Summary counts over the full filtered set (ignores status filter) ──
    const [[summaryRow]] = await db.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN t.status = 'open' THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
         SUM(CASE WHEN t.status = 'hold' THEN 1 ELSE 0 END) AS hold,
         SUM(CASE WHEN t.status = 'pending_done' THEN 1 ELSE 0 END) AS pending_done,
         SUM(CASE WHEN t.status = 'resolved' THEN 1 ELSE 0 END) AS resolved,
         SUM(CASE WHEN t.status = 'closed' THEN 1 ELSE 0 END) AS closed
       FROM tickets t WHERE ${baseWhere}`,
      baseParams
    );

    const summary = {
      total: Number(summaryRow.total) || 0,
      open: Number(summaryRow.open) || 0,
      in_progress: Number(summaryRow.in_progress) || 0,
      hold: Number(summaryRow.hold) || 0,
      pending_done: Number(summaryRow.pending_done) || 0,
      resolved: Number(summaryRow.resolved) || 0,
      closed: Number(summaryRow.closed) || 0,
    };

    const total = Number(total_count) || 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.json({
      tickets: rows,
      summary,
      pagination: { page, limit, total, total_pages: totalPages },
    });
  } catch (err) {
    console.error('Tickets list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/stats
 */
exports.stats = async (req, res) => {
  try {
    let where = 't.deleted = 0';
    const params = [];

    // Same visibility as the list so the stat cards match the table.
    const vis = await resolveTicketVisibility(req.user);
    if (!vis.seeAll) {
      const ts = vis.teamScope;
      if (ts.isHead && ts.memberIds.length > 0) {
        where += ` AND (
          t.assigned_to = ? OR t.reported_by = ?
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_self WHERE ta_self.ticket_id = t.id AND ta_self.user_id = ?)
          OR t.assigned_to IN (?)
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_team WHERE ta_team.ticket_id = t.id AND ta_team.user_id IN (?))
        )`;
        params.push(req.user.id, req.user.id, req.user.id, ts.memberIds, ts.memberIds);
      } else {
        where += ` AND (
          t.assigned_to = ? OR t.reported_by = ?
          OR EXISTS (SELECT 1 FROM ticket_assignees ta_self WHERE ta_self.ticket_id = t.id AND ta_self.user_id = ?)
        )`;
        params.push(req.user.id, req.user.id, req.user.id);
      }
    }

    const [rows] = await db.query(
      `SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN t.status = 'open' THEN 1 ELSE 0 END) as open_count,
        SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END) as in_progress_count,
        SUM(CASE WHEN t.status = 'hold' THEN 1 ELSE 0 END) as hold_count,
        SUM(CASE WHEN t.status = 'resolved' THEN 1 ELSE 0 END) as resolved_count,
        SUM(CASE WHEN t.status = 'closed' THEN 1 ELSE 0 END) as closed_count,
        SUM(CASE WHEN t.due_date < CURDATE() AND t.status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) as overdue_count,
        SUM(CASE WHEN t.priority = 'critical' AND t.status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) as critical_count
       FROM tickets t
       WHERE ${where}`,
      params
    );

    // Average resolution time (in hours)
    const [avgRes] = await db.query(
      `SELECT AVG(TIMESTAMPDIFF(HOUR, t.created_at, t.resolved_at)) as avg_resolution_hours
       FROM tickets t
       WHERE t.deleted = 0 AND t.resolved_at IS NOT NULL`,
      []
    );

    return res.json({
      ...rows[0],
      avg_resolution_hours: Math.round(avgRes[0]?.avg_resolution_hours || 0),
    });
  } catch (err) {
    console.error('Tickets stats error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/my-active-timer
 * Returns the current user's active ticket timer (if any)
 */
exports.getMyActiveTimer = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT tat.ticket_id, tat.started_at, t.title AS ticket_title
       FROM ticket_active_timers tat
       JOIN tickets t ON t.id = tat.ticket_id
       WHERE tat.user_id = ?
       LIMIT 1`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ active: false });
    }

    // Check if AFS is currently active (timer should show as paused)
    const [activeAfs] = await db.query(
      'SELECT id FROM afs_logs WHERE user_id = ? AND end_time IS NULL LIMIT 1',
      [req.user.id]
    );
    const paused = activeAfs.length > 0;

    return res.json({
      active: true,
      paused,
      ticket_id: rows[0].ticket_id,
      ticket_title: rows[0].ticket_title,
      started_at: rows[0].started_at,
    });
  } catch (err) {
    console.error('my-active-ticket-timer error:', err);
    return res.json({ active: false });
  }
};

/**
 * GET /api/tickets/:id
 */
exports.getOne = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT t.*,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              CONCAT(u_reported.first_name, ' ', u_reported.last_name) AS reported_by_name,
              p.title AS project_title,
              cl.business_name AS client_brand_name,
              cl.name AS client_name
       FROM tickets t
       LEFT JOIN users u_assigned ON u_assigned.id = t.assigned_to
       LEFT JOIN users u_reported ON u_reported.id = t.reported_by
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN leads cl ON cl.id = t.related_to_id AND t.related_to_type = 'client'
       WHERE t.id = ? AND t.deleted = 0`,
      [req.params.id]
    );

    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    // Non-admin access check. Allow the assignee, the reporter, a collaborator,
    // or a team head whose member is the assignee/collaborator (matches list).
    const visOne = await resolveTicketVisibility(req.user);
    if (!visOne.seeAll && ticket.assigned_to !== req.user.id && ticket.reported_by !== req.user.id) {
      let allowed = await isTicketAssignee(ticket.id, req.user.id);
      if (!allowed) {
        const teamScope = await getTeamScopeForHead(req.user.id);
        if (teamScope.isHead && teamScope.memberIds.length > 0) {
          if (teamScope.memberIds.includes(ticket.assigned_to)) {
            allowed = true;
          } else {
            const [teamCollab] = await db.query(
              'SELECT 1 FROM ticket_assignees WHERE ticket_id = ? AND user_id IN (?) LIMIT 1',
              [ticket.id, teamScope.memberIds]
            );
            allowed = teamCollab.length > 0;
          }
        }
      }
      if (!allowed) {
        return res.status(403).json({ message: 'Access denied' });
      }
    }

    // If ticket belongs to a paused or skipped cycle, non-admin users cannot view it
    if (!visOne.seeAll && ticket.project_id) {
      const ticketDate = ticket.due_date || ticket.created_at;
      const [pausedCycle] = await db.query(
        `SELECT id FROM service_cycles
         WHERE project_id = ? AND status IN ('paused', 'skipped')
           AND start_date <= ? AND end_date >= ?
         LIMIT 1`,
        [ticket.project_id, ticketDate, ticketDate]
      );
      if (pausedCycle.length > 0) {
        return res.status(403).json({ message: 'This ticket belongs to a paused or skipped cycle and is not accessible.' });
      }
    }

    // Fetch attachments
    const [attachments] = await db.query(
      `SELECT a.*, CONCAT(u.first_name, ' ', u.last_name) AS uploaded_by_name
       FROM ticket_attachments a
       LEFT JOIN users u ON u.id = a.uploaded_by
       WHERE a.ticket_id = ?
       ORDER BY a.created_at DESC`,
      [ticket.id]
    );
    ticket.attachments = attachments;

    // Fetch assignees (primary + collaborators)
    const [assignees] = await db.query(
      `SELECT ta.user_id, ta.role,
              CONCAT(u.first_name, ' ', u.last_name) AS name
       FROM ticket_assignees ta
       JOIN users u ON u.id = ta.user_id
       WHERE ta.ticket_id = ?`,
      [ticket.id]
    );
    ticket.assignees = assignees;

    // Fetch activity log
    const [activities] = await db.query(
      `SELECT al.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_activity_log al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE al.ticket_id = ?
       ORDER BY al.created_at DESC`,
      [ticket.id]
    );
    ticket.activities = activities;

    // Fetch time logs (for work mode)
    if (ticket.mode === 'work') {
      const [timeLogs] = await db.query(
        `SELECT tl.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
         FROM ticket_time_logs tl
         LEFT JOIN users u ON u.id = tl.user_id
         WHERE tl.ticket_id = ?
         ORDER BY tl.log_date DESC`,
        [ticket.id]
      );
      ticket.time_logs = timeLogs;
    }

    // If related to employee, fetch employee name
    if (ticket.related_to_type === 'employee' && ticket.related_to_id) {
      const [emp] = await db.query(
        `SELECT id, first_name, last_name, department FROM users WHERE id = ?`,
        [ticket.related_to_id]
      );
      if (emp.length > 0) {
        ticket.related_employee_name = `${emp[0].first_name} ${emp[0].last_name}`;
        ticket.related_employee_department = emp[0].department;
      }
    }

    return res.json(ticket);
  } catch (err) {
    console.error('Ticket getOne error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets
 */
exports.create = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const {
    mode, title, description, ticket_type, priority, status,
    related_to_type, related_to_id, vendor_name, brand_id, project_id,
    assigned_to, due_date, internal_notes, collaborators
  } = req.body;

  // Helper: convert empty strings to null (multipart/form-data sends everything as strings)
  const toNull = (val) => (val === '' || val === undefined || val === null) ? null : val;
  const toInt = (val) => { const n = parseInt(val); return isNaN(n) ? null : n; };
  // Collaborators may arrive as an array (repeated field) or a JSON string via
  // multipart/form-data. Normalise to an array of numeric user IDs.
  const parseCollaborators = (val) => {
    if (val === undefined || val === null || val === '') return [];
    let arr = val;
    if (typeof val === 'string') {
      try { arr = JSON.parse(val); } catch { arr = val.split(','); }
    }
    if (!Array.isArray(arr)) arr = [arr];
    return arr.map(Number).filter(Boolean);
  };

  try {
    // Generate ticket_id_code: TKT-YYMM-CLIENT-###
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const ymPrefix = `${yy}${mm}`;

    // Get client code from brand_id (which references leads table)
    let clientCode = 'GEN';
    if (brand_id) {
      const [clientRows] = await db.query('SELECT client_code FROM leads WHERE id = ?', [parseInt(brand_id)]);
      if (clientRows.length > 0 && clientRows[0].client_code) {
        clientCode = clientRows[0].client_code;
      }
    }
    const ticketPrefix = `TKT-${ymPrefix}-${clientCode}`;
    const [lastTicket] = await db.query(
      `SELECT ticket_id_code FROM tickets WHERE ticket_id_code LIKE ? ORDER BY id DESC LIMIT 1`,
      [`${ticketPrefix}-%`]
    );
    let ticketSeq = 1;
    if (lastTicket.length > 0 && lastTicket[0].ticket_id_code) {
      const parts = lastTicket[0].ticket_id_code.split('-');
      ticketSeq = parseInt(parts[parts.length - 1], 10) + 1;
    }
    const ticket_id_code = `${ticketPrefix}-${String(ticketSeq).padStart(3, '0')}`;

    // Rule 3: if due_date and project_id are provided, ensure due_date does not exceed the active cycle end_date
    if (due_date && project_id) {
      const [activeCycle] = await db.query(
        `SELECT end_date FROM service_cycles
         WHERE project_id = ? AND status IN ('active', 'upcoming')
         ORDER BY start_date ASC LIMIT 1`,
        [parseInt(project_id)]
      );
      if (activeCycle.length > 0 && activeCycle[0].end_date) {
        const dueDateVal = new Date(due_date);
        const cycleEndDate = new Date(activeCycle[0].end_date);
        if (dueDateVal > cycleEndDate) {
          const endStr = activeCycle[0].end_date instanceof Date
            ? activeCycle[0].end_date.toISOString().split('T')[0]
            : String(activeCycle[0].end_date).split('T')[0];
          return res.status(400).json({
            message: `Ticket due date cannot exceed the cycle end date (${endStr}). Please extend the cycle end date first.`
          });
        }
      }
    }

    const [result] = await db.query(
      `INSERT INTO tickets (ticket_id_code, mode, title, description, ticket_type, priority, status,
        related_to_type, related_to_id, vendor_name, brand_id, project_id,
        assigned_to, reported_by, due_date, internal_notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ticket_id_code,
        mode || 'support', title, toNull(description),
        ticket_type || 'General Request', priority || 'medium', status || 'open',
        toNull(related_to_type), toInt(related_to_id), toNull(vendor_name),
        toInt(brand_id), toInt(project_id),
        toInt(assigned_to), req.user.id, toNull(due_date), toNull(internal_notes)
      ]
    );

    const ticketId = result.insertId;

    // Sync assignees (primary + collaborators)
    await syncTicketAssignees(ticketId, toInt(assigned_to), parseCollaborators(collaborators));

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value)
       VALUES (?, ?, 'created', 'Ticket created')`,
      [ticketId, req.user.id]
    );

    // Handle file uploads
    if (req.files && req.files.length > 0) {
      const fileValues = req.files.map(f => [
        ticketId, f.path.replace(/\\/g, '/'), f.originalname, f.mimetype, req.user.id
      ]);
      await db.query(
        'INSERT INTO ticket_attachments (ticket_id, file_path, file_name, file_type, uploaded_by) VALUES ?',
        [fileValues]
      );
    }

    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ?', [ticketId]);
    res.emitSocket('tickets:created', rows[0]);
    return res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Ticket create error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * PUT /api/tickets/:id
 */
exports.update = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    // Closed tickets cannot be edited
    if (ticket.status === 'closed') {
      return res.status(403).json({ message: 'Closed tickets cannot be edited' });
    }

    // If ticket belongs to a paused or skipped cycle (by project + date range), only admin can edit
    if (!req.user.is_admin && ticket.project_id) {
      const ticketDate = ticket.due_date || ticket.created_at;
      const [pausedCycle] = await db.query(
        `SELECT id FROM service_cycles
         WHERE project_id = ? AND status IN ('paused', 'skipped')
           AND start_date <= ? AND end_date >= ?
         LIMIT 1`,
        [ticket.project_id, ticketDate, ticketDate]
      );
      if (pausedCycle.length > 0) {
        return res.status(403).json({ message: 'This ticket belongs to a paused or skipped cycle. Only admins can edit it.' });
      }
    }

    // A team head may fully edit a ticket assigned to one of their team members.
    const isTeamHeadForTicket = !req.user.is_admin && await isTicketInHeadScope(req.user, ticket);

    if (!req.user.is_admin && !isTeamHeadForTicket && ticket.reported_by !== req.user.id) {
      // Assigned member can ONLY update status and resolution_summary
      if (ticket.assigned_to === req.user.id) {
        const assigneeAllowed = ['status', 'resolution_summary'];
        const attemptedFields = Object.keys(req.body).filter(k => req.body[k] !== undefined && req.body[k] !== '');
        const disallowed = attemptedFields.filter(f => !assigneeAllowed.includes(f));
        if (disallowed.length > 0) {
          return res.status(403).json({ message: 'Assigned members can only update status and resolution summary' });
        }
      } else {
        return res.status(403).json({ message: 'Only the ticket creator or admin can edit this ticket' });
      }
    }

    const allowed = [
      'mode', 'title', 'description', 'ticket_type', 'priority', 'status',
      'related_to_type', 'related_to_id', 'vendor_name', 'brand_id', 'project_id',
      'assigned_to', 'due_date', 'internal_notes', 'resolution_summary'
    ];

    const updates = {};
    allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });

    // Collaborators are handled via the junction table, not a column on tickets.
    const collaboratorsProvided = req.body.collaborators !== undefined;
    const parseCollaborators = (val) => {
      if (val === undefined || val === null || val === '') return [];
      let arr = val;
      if (typeof val === 'string') {
        try { arr = JSON.parse(val); } catch { arr = val.split(','); }
      }
      if (!Array.isArray(arr)) arr = [arr];
      return arr.map(Number).filter(Boolean);
    };

    if (Object.keys(updates).length === 0 && !collaboratorsProvided) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    // Rule 3: if due_date is being updated, ensure it does not exceed the active cycle end_date
    if (updates.due_date && ticket.project_id) {
      const [activeCycle] = await db.query(
        `SELECT end_date FROM service_cycles
         WHERE project_id = ? AND status IN ('active', 'upcoming')
         ORDER BY start_date ASC LIMIT 1`,
        [ticket.project_id]
      );
      if (activeCycle.length > 0 && activeCycle[0].end_date) {
        const dueDateVal = new Date(updates.due_date);
        const cycleEndDate = new Date(activeCycle[0].end_date);
        if (dueDateVal > cycleEndDate) {
          const endStr = activeCycle[0].end_date instanceof Date
            ? activeCycle[0].end_date.toISOString().split('T')[0]
            : String(activeCycle[0].end_date).split('T')[0];
          return res.status(400).json({
            message: `Ticket due date cannot exceed the cycle end date (${endStr}). Please extend the cycle end date first.`
          });
        }
      }
    }

    // Cannot resolve/close/mark done while someone is punched in on this ticket
    if (['pending_done', 'resolved', 'closed'].includes(updates.status) && updates.status !== ticket.status) {
      const [punchedIn] = await db.query('SELECT 1 FROM ticket_active_timers WHERE ticket_id = ? LIMIT 1', [ticket.id]);
      if (punchedIn.length > 0) {
        return res.status(400).json({ message: 'Cannot mark as done while punched in. Stop the timer first.' });
      }
    }

    // Track status change
    if (updates.status && updates.status !== ticket.status) {
      await db.query(
        `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value)
         VALUES (?, ?, 'status_change', ?, ?)`,
        [ticket.id, req.user.id, ticket.status, updates.status]
      );

      // Set resolved_at / closed_at timestamps
      if (updates.status === 'resolved') {
        updates.resolved_at = new Date();
      } else if (updates.status === 'closed') {
        updates.closed_at = new Date();
      }
    }

    // Track assignment change
    if (updates.assigned_to && updates.assigned_to !== ticket.assigned_to) {
      const [newUser] = await db.query(
        `SELECT CONCAT(first_name, ' ', last_name) as name FROM users WHERE id = ?`,
        [updates.assigned_to]
      );
      await db.query(
        `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value)
         VALUES (?, ?, 'assignment', ?, ?)`,
        [ticket.id, req.user.id, ticket.assigned_to ? String(ticket.assigned_to) : 'Unassigned', newUser[0]?.name || String(updates.assigned_to)]
      );
    }

    if (Object.keys(updates).length > 0) {
      const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
      const values = [...Object.values(updates), req.params.id];
      await db.query(`UPDATE tickets SET ${setClauses} WHERE id = ?`, values);
    }

    // Sync collaborators (and/or primary) when provided
    if (collaboratorsProvided || updates.assigned_to !== undefined) {
      const primaryUser = updates.assigned_to !== undefined
        ? (parseInt(updates.assigned_to, 10) || null)
        : ticket.assigned_to;
      let collabIds;
      if (collaboratorsProvided) {
        collabIds = parseCollaborators(req.body.collaborators);
      } else {
        const [existing] = await db.query(
          "SELECT user_id FROM ticket_assignees WHERE ticket_id = ? AND role = 'collaborator'",
          [ticket.id]
        );
        collabIds = existing.map(r => r.user_id);
      }
      if (primaryUser) {
        await syncTicketAssignees(ticket.id, primaryUser, collabIds);
        await db.query(
          `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value)
           VALUES (?, ?, 'assignment', ?)`,
          [ticket.id, req.user.id, `Collaborators updated (${collabIds.length})`]
        );
      }
    }

    // Handle new file uploads
    if (req.files && req.files.length > 0) {
      const fileValues = req.files.map(f => [
        ticket.id, f.path.replace(/\\/g, '/'), f.originalname, f.mimetype, req.user.id
      ]);
      await db.query(
        'INSERT INTO ticket_attachments (ticket_id, file_path, file_name, file_type, uploaded_by) VALUES ?',
        [fileValues]
      );
    }

    const [updated] = await db.query('SELECT * FROM tickets WHERE id = ?', [req.params.id]);
    res.emitSocket('tickets:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Ticket update error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/tickets/:id (soft delete)
 */
exports.remove = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];
    if (!req.user.is_admin && ticket.reported_by !== req.user.id) {
      return res.status(403).json({ message: 'Only the reporter or admin can delete this ticket' });
    }

    await db.query('UPDATE tickets SET deleted = 1 WHERE id = ?', [req.params.id]);
    res.emitSocket('tickets:deleted', { id: req.params.id });
    return res.json({ message: 'Ticket deleted' });
  } catch (err) {
    console.error('Ticket delete error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/comments
 */
exports.addComment = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const { comment } = req.body;

    const [result] = await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, comment)
       VALUES (?, ?, 'comment', ?)`,
      [req.params.id, req.user.id, comment]
    );

    const [activity] = await db.query(
      `SELECT al.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_activity_log al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE al.id = ?`,
      [result.insertId]
    );

    return res.status(201).json(activity[0]);
  } catch (err) {
    console.error('Ticket comment error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/time-logs
 */
exports.addTimeLog = async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    if (rows[0].mode !== 'work') {
      return res.status(400).json({ message: 'Time logging is only available for Work mode tickets' });
    }

    const { minutes, description, log_date } = req.body;

    const [result] = await db.query(
      `INSERT INTO ticket_time_logs (ticket_id, user_id, minutes, description, log_date)
       VALUES (?, ?, ?, ?, ?)`,
      [req.params.id, req.user.id, minutes, description || null, log_date || new Date().toISOString().split('T')[0]]
    );

    // Update total time on ticket
    await db.query(
      `UPDATE tickets SET total_time_minutes = total_time_minutes + ? WHERE id = ?`,
      [minutes, req.params.id]
    );

    // Log activity
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    const timeStr = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value, comment)
       VALUES (?, ?, 'time_log', ?, ?)`,
      [req.params.id, req.user.id, timeStr, description || null]
    );

    const [timeLog] = await db.query(
      `SELECT tl.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_time_logs tl
       LEFT JOIN users u ON u.id = tl.user_id
       WHERE tl.id = ?`,
      [result.insertId]
    );

    return res.status(201).json(timeLog[0]);
  } catch (err) {
    console.error('Ticket time log error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// TIMER ENDPOINTS (Work mode — start/stop like tasks)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/tickets/:id/timer/start
 */
exports.startTimer = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    if (ticket.mode !== 'work') {
      return res.status(400).json({ message: 'Timer is only available for Work mode tickets' });
    }

    // Only the assigned user, a collaborator, or an admin can start a timer.
    if (!req.user.is_admin && ticket.assigned_to !== req.user.id && !(await isTicketAssignee(ticket.id, req.user.id))) {
      return res.status(403).json({ message: 'Only the assigned user or a collaborator can track time on this ticket' });
    }

    if (['resolved', 'closed'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Cannot start timer on resolved/closed tickets' });
    }

    // Must be clocked in
    const [attendance] = await db.query(
      `SELECT id, clock_in, clock_out FROM attendance
       WHERE user_id = ? AND date = CURDATE()
       ORDER BY id DESC LIMIT 1`,
      [req.user.id]
    );
    if (attendance.length === 0 || !attendance[0].clock_in) {
      return res.status(400).json({ message: 'You must clock in before starting a ticket timer' });
    }
    if (attendance[0].clock_out) {
      return res.status(400).json({ message: 'You have already clocked out. Timer cannot be started after clock out.' });
    }

    // Block timer during AFS
    const [activeAfs] = await db.query(
      'SELECT id FROM afs_logs WHERE user_id = ? AND end_time IS NULL LIMIT 1',
      [req.user.id]
    );
    if (activeAfs.length > 0) {
      return res.status(400).json({ message: 'Cannot start timer while AFS is active. End your AFS break first.' });
    }

    // Check if user already has a timer running on this ticket
    const [existingTimer] = await db.query(
      'SELECT 1 FROM ticket_active_timers WHERE ticket_id = ? AND user_id = ?',
      [ticket.id, req.user.id]
    );
    if (existingTimer.length > 0) {
      return res.status(400).json({ message: 'Your timer is already running on this ticket' });
    }

    // One active timer per user across all tasks AND tickets
    const [runningTask] = await db.query(
      `SELECT tat.task_id, t.title
       FROM task_active_timers tat
       JOIN tasks t ON t.id = tat.task_id
       WHERE tat.user_id = ?
       LIMIT 1`,
      [req.user.id]
    );
    if (runningTask.length > 0) {
      return res.status(400).json({
        message: `You already have a timer running on task "${runningTask[0].title}". Stop it first.`,
        conflicting_task_id: runningTask[0].task_id,
      });
    }

    const [runningTicket] = await db.query(
      `SELECT tat.ticket_id, t.title
       FROM ticket_active_timers tat
       JOIN tickets t ON t.id = tat.ticket_id
       WHERE tat.user_id = ? AND tat.ticket_id != ?
       LIMIT 1`,
      [req.user.id, ticket.id]
    );
    if (runningTicket.length > 0) {
      return res.status(400).json({
        message: `You already have a timer running on ticket "${runningTicket[0].title}". Stop it first.`,
        conflicting_ticket_id: runningTicket[0].ticket_id,
      });
    }

    // Block if a meeting timer is running
    const [runningMeeting] = await db.query(
      `SELECT mat.meeting_id, m.title
       FROM meeting_active_timers mat
       JOIN meetings m ON m.id = mat.meeting_id
       WHERE mat.user_id = ?
       LIMIT 1`,
      [req.user.id]
    );
    if (runningMeeting.length > 0) {
      return res.status(400).json({
        message: `You already have a timer running on meeting "${runningMeeting[0].title}". Stop it first.`,
        conflicting_meeting_id: runningMeeting[0].meeting_id,
      });
    }

    const now = new Date();

    await db.query(
      'INSERT INTO ticket_active_timers (ticket_id, user_id, started_at) VALUES (?, ?, ?)',
      [ticket.id, req.user.id, now]
    );

    // Update legacy timer_started_at
    if (!ticket.timer_started_at) {
      await db.query('UPDATE tickets SET timer_started_at = ? WHERE id = ?', [now, ticket.id]);
    }

    // Auto-change status to in_progress if currently open
    if (ticket.status === 'open') {
      await db.query('UPDATE tickets SET status = ? WHERE id = ?', ['in_progress', ticket.id]);
    }

    return res.json({ timer_started_at: now, status: ticket.status === 'open' ? 'in_progress' : ticket.status });
  } catch (err) {
    console.error('Ticket startTimer error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/timer/stop
 */
exports.stopTimer = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    if (!req.user.is_admin && ticket.assigned_to !== req.user.id && !(await isTicketAssignee(ticket.id, req.user.id))) {
      return res.status(403).json({ message: 'Only the assigned user or a collaborator can track time on this ticket' });
    }

    // Check if user has an active timer on this ticket
    const [activeTimer] = await db.query(
      'SELECT * FROM ticket_active_timers WHERE ticket_id = ? AND user_id = ?',
      [ticket.id, req.user.id]
    );

    if (activeTimer.length === 0) {
      return res.status(400).json({ message: 'Timer is not running' });
    }

    const timer = activeTimer[0];
    const now = new Date();
    const startedAt = new Date(timer.started_at);
    const durationSec = Math.max(1, Math.floor((now - startedAt) / 1000));
    const durationMin = Math.max(1, Math.round(durationSec / 60));
    const note = req.body.note || null;

    // Save time log entry with both minutes (legacy) and duration (new)
    await db.query(
      `INSERT INTO ticket_time_logs (ticket_id, user_id, minutes, description, log_date, started_at, ended_at, duration)
       VALUES (?, ?, ?, ?, CURDATE(), ?, ?, ?)`,
      [ticket.id, req.user.id, durationMin, note, startedAt, now, durationSec]
    );

    // Remove active timer
    await db.query(
      'DELETE FROM ticket_active_timers WHERE ticket_id = ? AND user_id = ?',
      [ticket.id, req.user.id]
    );

    // Update total_time_minutes
    await db.query(
      'UPDATE tickets SET total_time_minutes = total_time_minutes + ? WHERE id = ?',
      [durationMin, ticket.id]
    );

    // If no more active timers, clear legacy timer_started_at
    const [remaining] = await db.query(
      'SELECT 1 FROM ticket_active_timers WHERE ticket_id = ?',
      [ticket.id]
    );
    if (remaining.length === 0) {
      await db.query('UPDATE tickets SET timer_started_at = NULL WHERE id = ?', [ticket.id]);
    }

    // Log activity
    const hours = Math.floor(durationMin / 60);
    const mins = durationMin % 60;
    const timeStr = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value, comment)
       VALUES (?, ?, 'time_log', ?, ?)`,
      [ticket.id, req.user.id, timeStr, note]
    );

    // Get updated ticket
    const [updated] = await db.query('SELECT total_time_minutes FROM tickets WHERE id = ?', [ticket.id]);

    return res.json({
      total_time_minutes: updated[0].total_time_minutes,
      duration: durationSec,
      timer_started_at: null,
    });
  } catch (err) {
    console.error('Ticket stopTimer error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/:id/timer/status
 */
exports.getTimerStatus = async (req, res) => {
  try {
    const [timer] = await db.query(
      'SELECT * FROM ticket_active_timers WHERE ticket_id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );

    const [allTimers] = await db.query(
      `SELECT tat.user_id, tat.started_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_active_timers tat
       JOIN users u ON u.id = tat.user_id
       WHERE tat.ticket_id = ?`,
      [req.params.id]
    );

    return res.json({
      my_timer: timer.length > 0 ? timer[0] : null,
      active_timers: allTimers,
    });
  } catch (err) {
    console.error('Ticket getTimerStatus error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/:id/timer/logs
 * Returns time log entries + active timers for the ticket
 */
exports.getTimerLogs = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    const [logs] = await db.query(
      `SELECT tl.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_time_logs tl
       JOIN users u ON u.id = tl.user_id
       WHERE tl.ticket_id = ?
       ORDER BY tl.created_at DESC`,
      [ticket.id]
    );

    const [activeTimers] = await db.query(
      `SELECT tat.user_id, tat.started_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_active_timers tat
       JOIN users u ON u.id = tat.user_id
       WHERE tat.ticket_id = ?`,
      [ticket.id]
    );

    return res.json({
      logs,
      active_timers: activeTimers,
      total_time_minutes: ticket.total_time_minutes,
      timer_started_at: ticket.timer_started_at,
    });
  } catch (err) {
    console.error('Ticket getTimerLogs error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/tickets/:id/attachments/:attachmentId
 */
exports.removeAttachment = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM ticket_attachments WHERE id = ? AND ticket_id = ?',
      [req.params.attachmentId, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ message: 'Attachment not found' });

    await db.query('DELETE FROM ticket_attachments WHERE id = ?', [req.params.attachmentId]);
    return res.json({ message: 'Attachment removed' });
  } catch (err) {
    console.error('Ticket remove attachment error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// MARK AS DONE / APPROVE / REJECT (like tasks)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/tickets/:id/mark-done
 * Assigned user or reporter marks ticket as done → status becomes 'pending_done' (awaiting admin approval)
 */
exports.markDone = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    // Only assigned user, reporter, or admin can mark done
    if (ticket.assigned_to !== req.user.id && ticket.reported_by !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ message: 'Only the assigned user or reporter can mark this ticket as done' });
    }

    // Must be in a workable state
    if (!['open', 'in_progress', 'hold'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Ticket must be open, in progress, or on hold to mark as done' });
    }

    // Cannot mark done while anyone is punched in (timer running) on this ticket
    const [punchedIn] = await db.query(
      `SELECT CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_active_timers tat JOIN users u ON u.id = tat.user_id
       WHERE tat.ticket_id = ?`,
      [ticket.id]
    );
    if (punchedIn.length > 0) {
      const who = punchedIn.map(p => p.user_name).join(', ');
      return res.status(400).json({ message: `Cannot mark as done while punched in (${who}). Stop the timer first.` });
    }

    // Reason is required when marking a ticket as done
    const reason = (req.body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ message: 'A reason is required to mark the ticket as done' });
    }

    await db.query(
      "UPDATE tickets SET status = 'pending_done', marked_done_by = ?, marked_done_at = NOW() WHERE id = ?",
      [req.user.id, ticket.id]
    );

    // Log status-change activity with the provided reason
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value, comment)
       VALUES (?, ?, 'status_change', ?, 'pending_done', ?)`,
      [ticket.id, req.user.id, ticket.status, `Marked as done — awaiting approval: ${reason}`]
    );

    // Also save the reason as a visible comment on the ticket
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, comment)
       VALUES (?, ?, 'comment', ?)`,
      [ticket.id, req.user.id, reason]
    );

    const [updated] = await db.query('SELECT * FROM tickets WHERE id = ?', [ticket.id]);
    res.emitSocket('tickets:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Ticket markDone error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/approve-done
 * Admin approves the "mark as done" → status becomes 'resolved'
 */
exports.approveDone = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    if (ticket.status !== 'pending_done') {
      return res.status(400).json({ message: 'Ticket is not pending approval' });
    }

    await db.query(
      "UPDATE tickets SET status = 'resolved', resolved_at = NOW() WHERE id = ?",
      [ticket.id]
    );

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value, comment)
       VALUES (?, ?, 'status_change', 'pending_done', 'resolved', 'Completion approved by admin')`,
      [ticket.id, req.user.id]
    );

    const [updated] = await db.query('SELECT * FROM tickets WHERE id = ?', [ticket.id]);
    res.emitSocket('tickets:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Ticket approveDone error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/reject-done
 * Admin rejects the "mark as done" → status goes back to 'in_progress'
 */
exports.rejectDone = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    if (ticket.status !== 'pending_done') {
      return res.status(400).json({ message: 'Ticket is not pending approval' });
    }

    const { reason } = req.body;

    await db.query(
      "UPDATE tickets SET status = 'in_progress', marked_done_by = NULL, marked_done_at = NULL WHERE id = ?",
      [ticket.id]
    );

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value, comment)
       VALUES (?, ?, 'status_change', 'pending_done', 'in_progress', ?)`,
      [ticket.id, req.user.id, reason ? `Rejected: ${reason}` : 'Completion rejected by admin']
    );

    const [updated] = await db.query('SELECT * FROM tickets WHERE id = ?', [ticket.id]);
    res.emitSocket('tickets:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Ticket rejectDone error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// DEADLINE EXTENSION REQUESTS (for tickets)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/tickets/:id/extension-request
 * Assigned user or reporter requests a deadline extension
 */
exports.createExtensionRequest = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    // Only assigned user, reporter, or admin can request extension
    if (ticket.assigned_to !== req.user.id && ticket.reported_by !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ message: 'Only the assigned user or reporter can request an extension' });
    }

    // Must be in a workable state
    if (['resolved', 'closed'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Cannot request extension for resolved/closed tickets' });
    }

    const { requested_deadline, reason } = req.body;

    if (!requested_deadline) {
      return res.status(400).json({ message: 'Requested deadline is required' });
    }
    if (!reason) {
      return res.status(400).json({ message: 'Reason is required' });
    }

    // Block duplicate pending extension
    const [existing] = await db.query(
      "SELECT id FROM ticket_deadline_extension_requests WHERE ticket_id = ? AND status = 'pending' AND deleted = 0",
      [ticket.id]
    );
    if (existing.length > 0) {
      return res.status(409).json({ message: 'A pending extension request already exists for this ticket' });
    }

    const [result] = await db.query(
      'INSERT INTO ticket_deadline_extension_requests (ticket_id, requested_by, requested_deadline, reason) VALUES (?, ?, ?, ?)',
      [ticket.id, req.user.id, requested_deadline, reason]
    );

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value, comment)
       VALUES (?, ?, 'extension_requested', ?, ?)`,
      [ticket.id, req.user.id, requested_deadline, `Requested new deadline: ${reason}`]
    );

    const [ext] = await db.query(
      `SELECT er.*, t.title AS ticket_title,
              CONCAT(u.first_name, ' ', u.last_name) AS requested_by_name
       FROM ticket_deadline_extension_requests er
       LEFT JOIN tickets t ON t.id = er.ticket_id
       LEFT JOIN users u ON u.id = er.requested_by
       WHERE er.id = ?`,
      [result.insertId]
    );

    res.emitSocket('tickets:extension_requested', ext[0]);
    return res.status(201).json(ext[0]);
  } catch (err) {
    console.error('Ticket createExtensionRequest error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/extension-request/:extId/approve  (admin)
 */
exports.approveExtensionRequest = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM ticket_deadline_extension_requests WHERE id = ? AND ticket_id = ? AND deleted = 0',
      [req.params.extId, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ message: 'Extension request not found' });

    const ext = rows[0];
    if (ext.status !== 'pending') {
      return res.status(400).json({ message: 'Only pending requests can be approved' });
    }

    // Update request status
    await db.query(
      "UPDATE ticket_deadline_extension_requests SET status = 'approved', actioned_by = ? WHERE id = ?",
      [req.user.id, ext.id]
    );

    // Update ticket due_date
    await db.query(
      'UPDATE tickets SET due_date = ? WHERE id = ?',
      [ext.requested_deadline, ext.ticket_id]
    );

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, new_value, comment)
       VALUES (?, ?, 'extension_approved', ?, 'Deadline extension approved')`,
      [ext.ticket_id, req.user.id, ext.requested_deadline]
    );

    res.emitSocket('tickets:extension_approved', { ticket_id: ext.ticket_id, new_due_date: ext.requested_deadline });
    return res.json({ message: 'Extension approved', new_due_date: ext.requested_deadline });
  } catch (err) {
    console.error('Ticket approveExtensionRequest error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/extension-request/:extId/reject  (admin)
 */
exports.rejectExtensionRequest = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM ticket_deadline_extension_requests WHERE id = ? AND ticket_id = ? AND deleted = 0',
      [req.params.extId, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ message: 'Extension request not found' });

    const ext = rows[0];
    if (ext.status !== 'pending') {
      return res.status(400).json({ message: 'Only pending requests can be rejected' });
    }

    await db.query(
      "UPDATE ticket_deadline_extension_requests SET status = 'rejected', actioned_by = ? WHERE id = ?",
      [req.user.id, ext.id]
    );

    // Log activity
    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, comment)
       VALUES (?, ?, 'extension_rejected', 'Deadline extension rejected')`,
      [ext.ticket_id, req.user.id]
    );

    res.emitSocket('tickets:extension_rejected', { ticket_id: ext.ticket_id });
    return res.json({ message: 'Extension rejected' });
  } catch (err) {
    console.error('Ticket rejectExtensionRequest error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/tickets/:id/extension-request/:extId/cancel
 * Requester cancels their own pending extension request
 */
exports.cancelExtensionRequest = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM ticket_deadline_extension_requests WHERE id = ? AND ticket_id = ? AND deleted = 0',
      [req.params.extId, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ message: 'Extension request not found' });

    const ext = rows[0];

    if (ext.requested_by !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ message: 'You can only cancel your own requests' });
    }

    if (ext.status !== 'pending') {
      return res.status(400).json({ message: 'Only pending requests can be cancelled' });
    }

    await db.query(
      'UPDATE ticket_deadline_extension_requests SET deleted = 1 WHERE id = ?',
      [ext.id]
    );

    return res.json({ message: 'Extension request cancelled' });
  } catch (err) {
    console.error('Ticket cancelExtensionRequest error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/tickets/:id/extension-requests
 * Get all extension requests for a ticket
 */
exports.getExtensionRequests = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT er.*, CONCAT(u.first_name, ' ', u.last_name) AS requested_by_name,
              CONCAT(a.first_name, ' ', a.last_name) AS actioned_by_name
       FROM ticket_deadline_extension_requests er
       LEFT JOIN users u ON u.id = er.requested_by
       LEFT JOIN users a ON a.id = er.actioned_by
       WHERE er.ticket_id = ? AND er.deleted = 0
       ORDER BY er.created_at DESC`,
      [req.params.id]
    );

    return res.json(rows);
  } catch (err) {
    console.error('Ticket getExtensionRequests error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// REOPEN (admin / approver reopens a resolved ticket)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/tickets/:id/reopen
 * Admin or ticket approver reopens a resolved ticket → back to in_progress.
 */
exports.reopen = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM tickets WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const ticket = rows[0];

    if (ticket.status !== 'resolved') {
      return res.status(400).json({ message: 'Only resolved tickets can be reopened' });
    }

    const reason = (req.body.reason || '').trim() || null;

    await db.query(
      "UPDATE tickets SET status = 'in_progress', resolved_at = NULL WHERE id = ?",
      [ticket.id]
    );

    await db.query(
      `INSERT INTO ticket_activity_log (ticket_id, user_id, action, old_value, new_value, comment)
       VALUES (?, ?, 'status_change', 'resolved', 'in_progress', ?)`,
      [ticket.id, req.user.id, reason ? `Reopened: ${reason}` : 'Ticket reopened by admin']
    );

    const [updated] = await db.query('SELECT * FROM tickets WHERE id = ?', [ticket.id]);
    res.emitSocket('tickets:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Ticket reopen error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// ACTIVITY LOG (dedicated endpoint — mirrors GET /api/tasks/:id/activity)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/tickets/:id/activity
 */
exports.getActivity = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT al.id, al.action, al.old_value, al.new_value, al.comment,
              al.created_at,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name
       FROM ticket_activity_log al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE al.ticket_id = ?
       ORDER BY al.created_at DESC`,
      [req.params.id]
    );
    return res.json({ activity: rows });
  } catch (err) {
    console.error('Ticket getActivity error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// TICKET PINS (per-user, max 3) — mirrors task_pins
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/tickets/pinned
 * Returns the current user's pinned tickets (full ticket data).
 */
exports.getPinnedTickets = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT t.id, t.ticket_id_code, t.title, t.status, t.priority, t.due_date,
              t.assigned_to,
              CONCAT(u_assigned.first_name, ' ', u_assigned.last_name) AS assigned_to_name,
              u_assigned.avatar_url AS assigned_to_avatar,
              u_assigned.first_name AS assigned_to_first_name,
              u_assigned.last_name AS assigned_to_last_name,
              tp.pinned_at
       FROM ticket_pins tp
       JOIN tickets t ON t.id = tp.ticket_id AND t.deleted = 0
       LEFT JOIN users u_assigned ON u_assigned.id = t.assigned_to
       WHERE tp.user_id = ?
       ORDER BY tp.pinned_at DESC`,
      [req.user.id]
    );
    return res.json({ pinned: rows });
  } catch (err) {
    console.error('Get pinned tickets error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/tickets/:id/pin
 * Pin a ticket for the current user (max 3 pins).
 */
exports.pinTicket = async (req, res) => {
  try {
    const ticketId = req.params.id;
    const [ticket] = await db.query('SELECT id FROM tickets WHERE id = ? AND deleted = 0', [ticketId]);
    if (ticket.length === 0) return res.status(404).json({ message: 'Ticket not found' });

    const [[{ count }]] = await db.query(
      'SELECT COUNT(*) AS count FROM ticket_pins WHERE user_id = ?',
      [req.user.id]
    );
    if (count >= 3) {
      return res.status(400).json({ message: 'Maximum 3 pinned tickets allowed. Unpin a ticket first.' });
    }

    const [existing] = await db.query(
      'SELECT id FROM ticket_pins WHERE user_id = ? AND ticket_id = ?',
      [req.user.id, ticketId]
    );
    if (existing.length > 0) {
      return res.status(400).json({ message: 'Ticket is already pinned' });
    }

    await db.query('INSERT INTO ticket_pins (user_id, ticket_id) VALUES (?, ?)', [req.user.id, ticketId]);
    return res.json({ message: 'Ticket pinned', ticket_id: Number(ticketId) });
  } catch (err) {
    console.error('Pin ticket error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/tickets/:id/pin
 * Unpin a ticket for the current user.
 */
exports.unpinTicket = async (req, res) => {
  try {
    const ticketId = req.params.id;
    const [result] = await db.query(
      'DELETE FROM ticket_pins WHERE user_id = ? AND ticket_id = ?',
      [req.user.id, ticketId]
    );
    if (result.affectedRows === 0) return res.status(404).json({ message: 'Pin not found' });
    return res.json({ message: 'Ticket unpinned', ticket_id: Number(ticketId) });
  } catch (err) {
    console.error('Unpin ticket error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
