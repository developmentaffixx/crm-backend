const db = require('../config/db');

/**
 * GET /api/notifications/unified
 * Returns a unified notification feed for the current user.
 * - Admin: sees ALL notifications across the system
 * - Regular user: sees ONLY notifications relevant to them
 *   (assigned to them, created by them, or they are a member/participant)
 *
 * Categories:
 *  1. Lead follow-up reminders (overdue / due today / tomorrow)
 *  2. Task deadlines (overdue / due today / upcoming 2 days)
 *  3. Meeting reminders (today's scheduled meetings)
 *  4. Ticket alerts (overdue / due today / new assigned)
 *  5. Leave requests pending approval (admin only)
 *  6. Invoice overdue alerts (admin only)
 *  7. Unread announcements
 */
exports.getUnifiedNotifications = async (req, res) => {
  try {
    const userId = req.user.id;
    const isAdmin = req.user.is_admin;
    const notifications = [];

    // ─── 1. Lead Follow-up Reminders ────────────────────────────────────────────
    {
      let userFilter = '';
      const params = [];
      if (!isAdmin) {
        userFilter = 'AND (l.assigned_to = ? OR l.created_by = ? OR f.created_by = ?)';
        params.push(userId, userId, userId);
      }

      const [rows] = await db.query(
        `SELECT f.id, f.lead_id, f.type, f.note, f.follow_up_date,
                l.name AS lead_name,
                DATEDIFF(CURDATE(), DATE(f.follow_up_date)) AS days_overdue
         FROM lead_follow_ups f
         JOIN leads l ON l.id = f.lead_id AND l.deleted = 0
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

      rows.forEach(r => {
        const isOverdue = r.days_overdue > 0;
        const isDueToday = r.days_overdue === 0;
        const isDueTomorrow = r.days_overdue === -1;
        const message = isOverdue
          ? `Overdue by ${r.days_overdue} day${r.days_overdue > 1 ? 's' : ''}`
          : isDueToday
          ? 'Due today'
          : isDueTomorrow
          ? 'Due tomorrow'
          : `Due in ${Math.abs(r.days_overdue)} days`;

        notifications.push({
          id: `lead-${r.id}`,
          category: 'lead_followup',
          priority: isOverdue ? 'high' : isDueToday ? 'medium' : 'low',
          title: r.lead_name,
          subtitle: `${r.type}: ${r.note || ''}`.trim(),
          message,
          link: `/revenue/leads/${r.lead_id}`,
          date: r.follow_up_date,
          days_overdue: r.days_overdue,
        });
      });
    }

    // ─── 2. Task Deadlines ──────────────────────────────────────────────────────
    {
      let userFilter = '';
      const params = [];
      if (!isAdmin) {
        userFilter = `AND (t.assigned_to = ? OR t.created_by = ? OR EXISTS (
          SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?
        ))`;
        params.push(userId, userId, userId);
      }

      const [rows] = await db.query(
        `SELECT t.id, t.task_id_code, t.title, t.deadline, t.priority AS task_priority, t.status,
                DATEDIFF(CURDATE(), t.deadline) AS days_overdue,
                CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name
         FROM tasks t
         LEFT JOIN users u ON u.id = t.assigned_to
         WHERE t.deleted = 0
           AND t.is_active >= 1
           AND t.status != 'done'
           AND t.deadline IS NOT NULL
           AND t.deadline <= DATE_ADD(CURDATE(), INTERVAL 2 DAY)
           AND t.deadline >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
           ${userFilter}
         ORDER BY t.deadline ASC
         LIMIT 15`,
        params
      );

      rows.forEach(r => {
        const isOverdue = r.days_overdue > 0;
        const isDueToday = r.days_overdue === 0;
        notifications.push({
          id: `task-${r.id}`,
          category: 'task_deadline',
          priority: isOverdue ? 'high' : isDueToday ? 'medium' : 'low',
          title: r.title,
          subtitle: `${r.task_id_code || ''} • ${r.assigned_to_name || 'Unassigned'}`,
          message: isOverdue
            ? `Overdue by ${r.days_overdue} day${r.days_overdue > 1 ? 's' : ''}`
            : isDueToday ? 'Deadline today' : 'Deadline tomorrow',
          link: `/tasks`,
          date: r.deadline,
          days_overdue: r.days_overdue,
        });
      });
    }

    // ─── 3. Today's Meetings ────────────────────────────────────────────────────
    {
      let userFilter = '';
      const params = [];
      if (!isAdmin) {
        userFilter = 'AND (m.created_by = ? OR m.id IN (SELECT meeting_id FROM meeting_members WHERE user_id = ?))';
        params.push(userId, userId);
      }

      const [rows] = await db.query(
        `SELECT m.id, m.title, m.meeting_date, m.start_time, m.end_time,
                m.location_type, m.status
         FROM meetings m
         WHERE m.deleted = 0
           AND m.status = 'scheduled'
           AND m.meeting_date = CURDATE()
           ${userFilter}
         ORDER BY m.start_time ASC
         LIMIT 10`,
        params
      );

      rows.forEach(r => {
        notifications.push({
          id: `meeting-${r.id}`,
          category: 'meeting',
          priority: 'medium',
          title: r.title,
          subtitle: `${r.start_time?.toString().slice(0, 5)} - ${r.end_time?.toString().slice(0, 5)}`,
          message: `Scheduled today • ${r.location_type}`,
          link: `/meetings`,
          date: r.meeting_date,
          days_overdue: 0,
        });
      });
    }

    // ─── 4. Ticket Alerts ───────────────────────────────────────────────────────
    {
      let userFilter = '';
      const params = [];
      if (!isAdmin) {
        userFilter = 'AND (t.assigned_to = ? OR t.reported_by = ?)';
        params.push(userId, userId);
      }

      const [rows] = await db.query(
        `SELECT t.id, t.title, t.due_date, t.priority, t.status, t.ticket_type,
                DATEDIFF(CURDATE(), t.due_date) AS days_overdue,
                CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name
         FROM tickets t
         LEFT JOIN users u ON u.id = t.assigned_to
         WHERE t.deleted = 0
           AND t.status NOT IN ('resolved', 'closed')
           AND t.due_date IS NOT NULL
           AND t.due_date <= DATE_ADD(CURDATE(), INTERVAL 1 DAY)
           AND t.due_date >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
           ${userFilter}
         ORDER BY t.due_date ASC
         LIMIT 10`,
        params
      );

      rows.forEach(r => {
        const isOverdue = r.days_overdue > 0;
        const isDueToday = r.days_overdue === 0;
        notifications.push({
          id: `ticket-${r.id}`,
          category: 'ticket',
          priority: isOverdue ? 'high' : isDueToday ? 'medium' : 'low',
          title: r.title,
          subtitle: `${r.ticket_type} • ${r.assigned_to_name || 'Unassigned'}`,
          message: isOverdue
            ? `Overdue by ${r.days_overdue} day${r.days_overdue > 1 ? 's' : ''}`
            : isDueToday ? 'Due today' : 'Due tomorrow',
          link: `/tickets`,
          date: r.due_date,
          days_overdue: r.days_overdue,
        });
      });
    }

    // ─── 5. Pending Leave Approvals (Admin only) ────────────────────────────────
    if (isAdmin) {
      const [rows] = await db.query(
        `SELECT l.id, l.user_id, l.leave_type, l.from_date, l.to_date, l.days, l.reason,
                CONCAT(u.first_name, ' ', u.last_name) AS employee_name
         FROM leaves l
         JOIN users u ON u.id = l.user_id
         WHERE l.deleted = 0 AND l.status = 'pending'
         ORDER BY l.created_at DESC
         LIMIT 10`
      );

      rows.forEach(r => {
        notifications.push({
          id: `leave-${r.id}`,
          category: 'leave_approval',
          priority: 'medium',
          title: `${r.employee_name} — Leave Request`,
          subtitle: `${r.leave_type} • ${r.days} day${r.days > 1 ? 's' : ''}`,
          message: `${new Date(r.from_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} → ${new Date(r.to_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`,
          link: `/people-ops/leaves`,
          date: r.from_date,
          days_overdue: 0,
        });
      });
    }

    // ─── 5b. Leave workflow updates (employee / tagged Head / HR) ───────────────
    // Requested / head-approved / approved / rejected / cancelled events, last 14 days.
    // Admins already see pending requests in section 5, so 'requested' is skipped for them.
    try {
      const [rows] = await db.query(
        `SELECT n.id, n.type, n.title, n.message, n.created_at, n.leave_id,
                l.user_id AS leave_user_id, l.coordinator_id
         FROM leave_notifications n
         JOIN leaves l ON l.id = n.leave_id
         WHERE n.user_id = ? AND n.created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY)
         ORDER BY n.created_at DESC
         LIMIT 15`,
        [userId]
      );
      rows.forEach(r => {
        if (isAdmin && r.type === 'requested') return;
        const link = r.leave_user_id === userId ? '/profile'
          : r.coordinator_id === userId ? '/dashboard'
          : '/people-ops/leaves';
        notifications.push({
          id: `leavenote-${r.id}`,
          category: 'leave_approval',
          priority: 'medium',
          title: r.title,
          subtitle: r.type.replace('_', ' '),
          message: r.message,
          link,
          date: r.created_at,
          days_overdue: 0,
        });
      });
    } catch (e) {
      console.error('Leave notifications feed error:', e.message);
    }

    // ─── 6. Overdue Invoices (Admin only) ───────────────────────────────────────
    if (isAdmin) {
      const [rows] = await db.query(
        `SELECT i.id, i.invoice_number, i.due_date, i.balance_amount, i.status,
                l.business_name AS client_name,
                DATEDIFF(CURDATE(), i.due_date) AS days_overdue
         FROM invoices i
         LEFT JOIN leads l ON l.id = i.lead_id
         WHERE i.deleted = 0
           AND i.status IN ('New', 'Partial', 'Overdue')
           AND i.due_date < CURDATE()
           AND i.balance_amount > 0
         ORDER BY i.due_date ASC
         LIMIT 10`
      );

      rows.forEach(r => {
        notifications.push({
          id: `invoice-${r.id}`,
          category: 'invoice_overdue',
          priority: 'high',
          title: `Invoice ${r.invoice_number}`,
          subtitle: r.client_name || 'Unknown client',
          message: `₹${Number(r.balance_amount).toLocaleString('en-IN')} overdue by ${r.days_overdue} day${r.days_overdue > 1 ? 's' : ''}`,
          link: `/finance/invoices`,
          date: r.due_date,
          days_overdue: r.days_overdue,
        });
      });
    }

    // ─── 7. Unread Announcements ────────────────────────────────────────────────
    {
      const [rows] = await db.query(
        `SELECT a.id, a.title, a.priority AS announce_priority, a.created_at
         FROM announcements a
         WHERE a.deleted = 0
           AND a.id NOT IN (SELECT announcement_id FROM announcement_reads WHERE user_id = ?)
         ORDER BY a.created_at DESC
         LIMIT 5`,
        [userId]
      );

      rows.forEach(r => {
        notifications.push({
          id: `announce-${r.id}`,
          category: 'announcement',
          priority: r.announce_priority === 'urgent' ? 'high' : r.announce_priority === 'important' ? 'medium' : 'low',
          title: r.title,
          subtitle: 'Company Announcement',
          message: r.announce_priority === 'urgent' ? 'Urgent' : r.announce_priority === 'important' ? 'Important' : 'New announcement',
          link: `/announcements`,
          date: r.created_at,
          days_overdue: 0,
        });
      });
    }

    // ─── 8. Task Comment Notifications ─────────────────────────────────────────
    try {
      const [commentRows] = await db.query(
        `SELECT tcn.id, tcn.task_id, tcn.comment_type, tcn.message, tcn.created_at,
                CONCAT(u.first_name, ' ', u.last_name) AS triggered_by_name,
                t.title AS task_title
         FROM task_comment_notifications tcn
         LEFT JOIN users u ON u.id = tcn.triggered_by
         LEFT JOIN tasks t ON t.id = tcn.task_id
         WHERE tcn.user_id = ? AND tcn.is_read = 0
         ORDER BY tcn.created_at DESC
         LIMIT 20`,
        [userId]
      );

      commentRows.forEach(r => {
        notifications.push({
          id: `task-comment-${r.id}`,
          category: 'task_comment',
          priority: 'medium',
          title: r.task_title || 'Task Comment',
          subtitle: r.triggered_by_name || 'Someone',
          message: r.message,
          link: `/tasks`,
          date: r.created_at,
          days_overdue: 0,
        });
      });
    } catch (tcnErr) {
      if (tcnErr.code !== 'ER_NO_SUCH_TABLE') {
        console.error('Task comment notifications error:', tcnErr.message);
      }
    }

    // ─── 9. SMM Slot Notifications (from smm_notifications table) ────────────────
    try {
      const [smmRows] = await db.query(
        `SELECT sn.*, CONCAT(u.first_name, ' ', u.last_name) AS triggered_by_name
         FROM smm_notifications sn
         LEFT JOIN users u ON u.id = sn.triggered_by
         WHERE sn.user_id = ? AND sn.is_read = 0
         ORDER BY sn.created_at DESC
         LIMIT 15`,
        [userId]
      );

      smmRows.forEach(r => {
        const priorityMap = { slot_rejected: 'high', slot_submitted: 'medium', slot_assigned: 'medium', slot_approved: 'low', slot_completed: 'low' };
        notifications.push({
          id: `smm-${r.id}`,
          category: 'smm_notification',
          priority: priorityMap[r.type] || 'medium',
          title: r.title,
          subtitle: r.triggered_by_name || 'System',
          message: r.message || '',
          link: r.link || '/social/content-calendar',
          date: r.created_at,
          days_overdue: 0,
        });
      });
    } catch (smmErr) {
      if (smmErr.code !== 'ER_NO_SUCH_TABLE') {
        console.error('SMM notifications error:', smmErr.message);
      }
    }

    // ─── 9b. Service capacity alerts (replacement requirements) ──────────────────
    // Initial / reminder / deadline / overdue / escalation alerts for the Sales Head,
    // assigned Sales Executive and Founder. Unread only; full history is on the requirement.
    try {
      const [capRows] = await db.query(
        `SELECT n.id, n.requirement_id, n.type, n.severity, n.title, n.message, n.link, n.created_at
           FROM requirement_notifications n
          WHERE n.user_id = ? AND n.is_read = 0
          ORDER BY n.created_at DESC
          LIMIT 20`,
        [userId]
      );
      capRows.forEach(r => {
        notifications.push({
          id: `capacity-${r.id}`,
          category: 'capacity_alert',
          priority: r.severity === 'high' ? 'high' : r.severity === 'low' ? 'low' : 'medium',
          title: r.title,
          subtitle: r.type === 'escalation' || r.type === 'overdue' ? 'Escalation' : 'Service capacity',
          message: r.message || '',
          link: r.link || '/revenue/service-replacements',
          date: r.created_at,
          days_overdue: 0,
        });
      });
    } catch (capErr) {
      if (capErr.code !== 'ER_NO_SUCH_TABLE') {
        console.error('Service capacity notifications error:', capErr.message);
      }
    }

    // ─── 10. Approval requests awaiting action (tasks + tickets) ─────────────────
    // Admin / CEO: everything raised by Heads (plain members' items are handled by
    // their Head, same as the Approvals page). Head: their team members' items.
    try {
      const { isCeoUser, getTeamScopeForHead, getHeadUserIds } = require('../middleware/auth');
      const isTop = isAdmin || (await isCeoUser(req.user));
      let scopeIds = [];
      if (!isTop) {
        const ts = await getTeamScopeForHead(userId);
        if (ts.isHead) scopeIds = ts.memberIds.filter(id => id !== userId);
      }

      if (isTop || scopeIds.length > 0) {
        // [sql fragment, params] limiting rows to the viewer's approval scope
        const scope = (alias) => isTop
          ? [`(${alias}.assigned_to IS NULL OR NOT EXISTS (
                SELECT 1 FROM team_members tm_x
                JOIN teams t_x ON t_x.id = tm_x.team_id AND t_x.deleted = 0
                WHERE tm_x.user_id = ${alias}.assigned_to AND tm_x.role = 'member'))`, []]
          : [`${alias}.assigned_to IN (?)`, [scopeIds]];
        const push = (n) => notifications.push({ priority: 'medium', days_overdue: 0, ...n });

        // Pending task creation / completion
        const [tS, tP] = scope('t');
        const [pendTasks] = await db.query(
          `SELECT t.id, t.task_id_code, t.title, t.is_active, t.created_at,
                  CONCAT(u.first_name, ' ', u.last_name) AS assignee
             FROM tasks t LEFT JOIN users u ON u.id = t.assigned_to
            WHERE t.deleted = 0 AND t.is_active IN (0, 2) AND ${tS}
            ORDER BY t.created_at DESC LIMIT 15`, tP);
        pendTasks.forEach(r => push({
          id: `approval-task-${r.id}`, category: 'approval',
          title: r.title,
          subtitle: `${r.task_id_code || ''} • ${r.assignee || 'Unassigned'}`,
          message: r.is_active === 0 ? 'New task awaiting approval' : 'Task completion awaiting approval',
          link: '/approvals', date: r.created_at,
        }));

        // Task extension requests
        const [eS, eP] = scope('te');
        const [exts] = await db.query(
          `SELECT er.id, er.created_at, te.title, te.task_id_code,
                  CONCAT(u.first_name, ' ', u.last_name) AS requester
             FROM task_deadline_extension_requests er
             JOIN tasks te ON te.id = er.task_id
             LEFT JOIN users u ON u.id = er.requested_by
            WHERE er.deleted = 0 AND er.status = 'pending' AND ${eS}
            ORDER BY er.created_at DESC LIMIT 15`, eP);
        exts.forEach(r => push({
          id: `approval-ext-${r.id}`, category: 'approval',
          title: r.title,
          subtitle: `${r.task_id_code || ''} • ${r.requester || ''}`,
          message: 'Deadline extension request',
          link: '/approvals', date: r.created_at,
        }));

        // Task close requests
        const [cS, cP] = scope('tc');
        const [closes] = await db.query(
          `SELECT cr.id, cr.created_at, tc.title, tc.task_id_code,
                  CONCAT(u.first_name, ' ', u.last_name) AS requester
             FROM task_close_requests cr
             JOIN tasks tc ON tc.id = cr.task_id
             LEFT JOIN users u ON u.id = cr.requested_by
            WHERE cr.deleted = 0 AND cr.status = 'pending' AND ${cS}
            ORDER BY cr.created_at DESC LIMIT 15`, cP);
        closes.forEach(r => push({
          id: `approval-close-${r.id}`, category: 'approval',
          title: r.title,
          subtitle: `${r.task_id_code || ''} • ${r.requester || ''}`,
          message: 'Task close request',
          link: '/approvals', date: r.created_at,
        }));

        // Forward requests raised by a Head on their own task (Admin / CEO only)
        if (isTop) {
          const heads = [...(await getHeadUserIds())];
          if (heads.length > 0) {
            const [fwds] = await db.query(
              `SELECT fr.id, fr.created_at, tf.title, tf.task_id_code,
                      CONCAT(u1.first_name, ' ', u1.last_name) AS forwarded_by_name,
                      CONCAT(u2.first_name, ' ', u2.last_name) AS forwarded_to_name
                 FROM task_forward_requests fr
                 JOIN tasks tf ON tf.id = fr.task_id
                 LEFT JOIN users u1 ON u1.id = fr.forwarded_by
                 LEFT JOIN users u2 ON u2.id = fr.forwarded_to
                WHERE fr.deleted = 0 AND fr.status = 'pending'
                  AND fr.forwarded_by IN (?) AND tf.assigned_to = fr.forwarded_by
                ORDER BY fr.created_at DESC LIMIT 15`, [heads]);
            fwds.forEach(r => push({
              id: `approval-fwd-${r.id}`, category: 'approval',
              title: r.title,
              subtitle: `${r.task_id_code || ''} • ${r.forwarded_by_name} → ${r.forwarded_to_name}`,
              message: 'Forward request awaiting approval',
              link: '/approvals', date: r.created_at,
            }));
          }
        }

        // Ticket completion approvals
        const [kS, kP] = scope('tk');
        const [pendTickets] = await db.query(
          `SELECT tk.id, tk.title, tk.marked_done_at,
                  CONCAT(u.first_name, ' ', u.last_name) AS assignee
             FROM tickets tk LEFT JOIN users u ON u.id = tk.assigned_to
            WHERE tk.deleted = 0 AND tk.status = 'pending_done' AND ${kS}
            ORDER BY tk.marked_done_at DESC LIMIT 15`, kP);
        pendTickets.forEach(r => push({
          id: `approval-ticket-${r.id}`, category: 'approval',
          title: r.title,
          subtitle: `Ticket • ${r.assignee || 'Unassigned'}`,
          message: 'Ticket completion awaiting approval',
          link: '/tickets', date: r.marked_done_at,
        }));

        // Ticket extension requests
        const [xS, xP] = scope('tkx');
        const [tExts] = await db.query(
          `SELECT ter.id, ter.created_at, tkx.title,
                  CONCAT(u.first_name, ' ', u.last_name) AS requester
             FROM ticket_deadline_extension_requests ter
             JOIN tickets tkx ON tkx.id = ter.ticket_id
             LEFT JOIN users u ON u.id = ter.requested_by
            WHERE ter.deleted = 0 AND ter.status = 'pending' AND ${xS}
            ORDER BY ter.created_at DESC LIMIT 15`, xP);
        tExts.forEach(r => push({
          id: `approval-ticket-ext-${r.id}`, category: 'approval',
          title: r.title,
          subtitle: `Ticket • ${r.requester || ''}`,
          message: 'Ticket deadline extension request',
          link: '/tickets', date: r.created_at,
        }));
      }
    } catch (apprErr) {
      console.error('Approval notifications error:', apprErr.message);
    }

    // ─── 10. Reminders from CEO (only the recipient sees them) ──────────────────
    try {
      const [remRows] = await db.query(
        `SELECT id, title, type, priority, status, due_at, followup_count, delivered_at,
                (due_at IS NOT NULL AND due_at < NOW()) AS overdue,
                TIMESTAMPDIFF(DAY, due_at, NOW()) AS days_late
           FROM ceo_reminders
          WHERE deleted = 0 AND recipient_user_id = ?
            AND status IN ('pending','viewed','acknowledged','in_progress')
          ORDER BY FIELD(priority, 'critical','high','medium','low'), (due_at IS NULL), due_at ASC
          LIMIT 20`,
        [userId]
      );

      const undelivered = remRows.filter(r => !r.delivered_at).map(r => r.id);
      if (undelivered.length) {
        await db.query('UPDATE ceo_reminders SET delivered_at = NOW() WHERE id IN (?) AND delivered_at IS NULL', [undelivered]);
      }

      const typeLabel = {
        task: 'Task', ticket: 'Ticket', deadline: 'Deadline', meeting: 'Meeting',
        discussion: 'Discussion', follow_up: 'Follow-up', general: 'General',
      };
      remRows.forEach(r => {
        const overdue = !!r.overdue;
        const due = r.due_at
          ? new Date(String(r.due_at).replace(' ', 'T')).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
          : null;
        notifications.push({
          // follow-up count in the id makes a follow-up resurface even if dismissed
          id: `ceo-rem-${r.id}-${r.followup_count}`,
          category: 'ceo_reminder',
          priority: overdue || ['critical', 'high'].includes(r.priority) ? 'high' : r.priority === 'medium' ? 'medium' : 'low',
          title: `Reminder from CEO: ${r.title}`,
          subtitle: `${typeLabel[r.type] || 'Reminder'} · ${r.status.replace('_', ' ')}`,
          message: overdue ? 'Overdue' : due ? `Due ${due}` : 'No due date',
          link: '/dashboard?reminders=1',
          date: r.due_at,
          days_overdue: overdue ? Math.max(0, r.days_late || 0) : 0,
          // Not yet acknowledged → can't be dismissed from the bell
          sticky: r.status === 'pending' || r.status === 'viewed',
        });
      });
    } catch (remErr) {
      if (remErr.code !== 'ER_NO_SUCH_TABLE') {
        console.error('CEO reminders notifications error:', remErr.message);
      }
    }

    // ─── Sales Calendar: meetings that need an action from this user ────────────
    // One entry per meeting, showing the most urgent thing to do next.
    try {
      const H = require('../helpers/salesMeetingAlerts');
      const today = H.todayIST();
      const tomorrow = H.addDaysYMD(today, 1);
      const [rows] = await db.query(
        `SELECT sm.id, sm.meeting_date, sm.slot, sm.start_time, sm.title, sm.created_by, sm.attendee_id,
                sm.outcome, sm.accept_status, sm.assigned_at, sm.prep_completed_at, sm.completed_at,
                sm.report_submitted_at, sm.post_message_sent_at,
                l.name AS lead_name, l.business_name AS lead_business
           FROM sales_meetings sm
           LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
          WHERE sm.deleted = 0 AND sm.meeting_date >= DATE_SUB(?, INTERVAL 14 DAY)
            AND (sm.attendee_id = ? OR sm.created_by = ?)
          ORDER BY sm.meeting_date ASC LIMIT 200`,
        [today, userId, userId]
      );

      rows.forEach((r) => {
        const date = String(r.meeting_date).slice(0, 10);
        const mine = r.attendee_id === userId;
        const pending = r.outcome === 'pending';
        let priority = null;
        let message = null;

        if (pending && r.accept_status === 'pending' && mine) {
          priority = 'high'; message = 'Waiting for you to accept or reject';
        } else if (pending && r.accept_status === 'rejected' && r.created_by === userId) {
          priority = 'high'; message = 'Rejected by the Closer. Reassign it';
        } else if (r.completed_at && !r.report_submitted_at && mine) {
          priority = 'high'; message = 'Meeting report pending';
        } else if (r.report_submitted_at && r.assigned_at && !r.post_message_sent_at && mine) {
          priority = 'medium'; message = 'Confirm the post-meeting message you sent';
        } else if (pending && r.accept_status === 'accepted' && r.assigned_at && !r.prep_completed_at
          && mine && date >= today && date <= H.addDaysYMD(today, 2)) {
          priority = 'medium'; message = 'Preparation not complete';
        } else if (pending && r.accept_status !== 'rejected' && (date === today || date === tomorrow)) {
          priority = 'medium'; message = date === today ? 'Meeting today' : 'Meeting tomorrow';
        }
        if (!priority) return;

        notifications.push({
          id: `sales-meeting-${r.id}`,
          category: 'meeting',
          priority,
          title: r.lead_business || r.lead_name || r.title || 'Sales meeting',
          subtitle: H.fmtWhen(r),
          message,
          link: '/revenue/meetings',
          date: r.meeting_date,
          days_overdue: 0,
        });
      });
    } catch (smErr) {
      if (smErr.code !== 'ER_NO_SUCH_TABLE') console.error('Sales meeting notifications error:', smErr.message);
    }

    // ─── Sort: high priority first, then by date ────────────────────────────────
    const priorityOrder = { high: 0, medium: 1, low: 2 };
    notifications.sort((a, b) => {
      const pDiff = (priorityOrder[a.priority] ?? 2) - (priorityOrder[b.priority] ?? 2);
      if (pDiff !== 0) return pDiff;
      return (b.days_overdue ?? 0) - (a.days_overdue ?? 0);
    });

    // Summary counts
    const summary = {
      total: notifications.length,
      high: notifications.filter(n => n.priority === 'high').length,
      medium: notifications.filter(n => n.priority === 'medium').length,
      low: notifications.filter(n => n.priority === 'low').length,
      byCategory: {
        lead_followup: notifications.filter(n => n.category === 'lead_followup').length,
        task_deadline: notifications.filter(n => n.category === 'task_deadline').length,
        meeting: notifications.filter(n => n.category === 'meeting').length,
        ticket: notifications.filter(n => n.category === 'ticket').length,
        leave_approval: notifications.filter(n => n.category === 'leave_approval').length,
        invoice_overdue: notifications.filter(n => n.category === 'invoice_overdue').length,
        announcement: notifications.filter(n => n.category === 'announcement').length,
        task_comment: notifications.filter(n => n.category === 'task_comment').length,
        smm_notification: notifications.filter(n => n.category === 'smm_notification').length,
        approval: notifications.filter(n => n.category === 'approval').length,
        ceo_reminder: notifications.filter(n => n.category === 'ceo_reminder').length,
        capacity_alert: notifications.filter(n => n.category === 'capacity_alert').length,
      },
    };

    return res.json({ notifications, summary });
  } catch (err) {
    console.error('Unified notifications error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/notifications/task-comments/mark-read
 * Mark task comment notifications as read for the current user.
 * Body: { task_id } (optional — if provided, marks only that task's comments as read)
 */
exports.markTaskCommentsRead = async (req, res) => {
  try {
    const userId = req.user.id;
    const { task_id } = req.body;

    if (task_id) {
      await db.query(
        'UPDATE task_comment_notifications SET is_read = 1 WHERE user_id = ? AND task_id = ? AND is_read = 0',
        [userId, task_id]
      );
    } else {
      await db.query(
        'UPDATE task_comment_notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0',
        [userId]
      );
    }

    res.json({ message: 'Marked as read' });
  } catch (err) {
    console.error('Mark task comments read error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/notifications/task-comments/unread-count
 * Get unread task comment notifications count for the current user.
 * Only counts notifications for tasks that actually have comments.
 */
exports.getTaskCommentsUnreadCount = async (req, res) => {
  try {
    const userId = req.user.id;

    // First, clean up stale notifications (tasks with no comments)
    await db.query(
      `DELETE tcn FROM task_comment_notifications tcn
       LEFT JOIN task_comments tc ON tcn.task_id = tc.task_id
       WHERE tcn.user_id = ? 
         AND tcn.is_read = 0
         AND tc.id IS NULL`,
      [userId]
    );

    // Then count the remaining unread notifications
    const [rows] = await db.query(
      'SELECT COUNT(*) as count FROM task_comment_notifications WHERE user_id = ? AND is_read = 0',
      [userId]
    );

    res.json({ count: rows[0]?.count || 0 });
  } catch (err) {
    console.error('Get task comments unread count error:', err);
    // If table doesn't exist, return 0
    if (err.code === 'ER_NO_SUCH_TABLE') {
      res.json({ count: 0 });
    } else {
      res.status(500).json({ message: 'Server error' });
    }
  }
};
