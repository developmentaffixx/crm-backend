const db = require('../config/db');

/**
 * Read-only bridge between the CEO Tracker and existing CRM modules.
 * Nothing here writes to CRM tables. Each source is queried independently and
 * returns [] if its table/column is missing, so one module can't break the tracker.
 *
 * Returned items use the same shape as ceo_tracker_tasks / ceo_tracker_meetings,
 * plus `source`, `crm_id`, `crm_link` and `read_only: true`. Ids are prefixed strings
 * (e.g. "crm-task-12") so they never collide with tracker rows.
 */

const hhmm = (t) => (t ? String(t).slice(0, 5) : null);
const clean = (s) => (s === null || s === undefined ? '' : String(s).trim());

async function safe(label, fn) {
  try { return await fn(); } catch (err) {
    if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(err.code)) {
      console.error(`CEO Tracker CRM merge (${label}) error:`, err.message);
    }
    return [];
  }
}

function rangeSql(col, { start, end }) {
  const parts = []; const params = [];
  if (start) { parts.push(`${col} >= ?`); params.push(start); }
  if (end) { parts.push(`${col} <= ?`); params.push(end); }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params };
}

// ── Tasks module: tasks assigned to the user, placed on their deadline date ──
// Completed = is_active 3 (closed), same rule as the Tasks page summary.
async function crmTasks(userId, opts) {
  return safe('tasks', async () => {
    const r = rangeSql('t.deadline', opts);
    const q = opts.q ? ' AND (t.title LIKE ? OR t.description LIKE ?)' : '';
    const qp = opts.q ? [`%${opts.q}%`, `%${opts.q}%`] : [];
    const [rows] = await db.query(
      `SELECT t.id, t.task_id_code, t.title, t.description, t.deadline, t.priority, t.is_active, t.updated_at
         FROM tasks t
        WHERE t.deleted = 0 AND t.is_active IN (1, 2, 3) AND t.deadline IS NOT NULL
          AND (t.assigned_to = ? OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?))
          ${r.sql}${q}
        ORDER BY t.deadline, t.id LIMIT 500`,
      [userId, userId, ...r.params, ...qp]);
    return rows.map((t) => ({
      id: `crm-task-${t.id}`,
      source: 'crm_task',
      source_label: 'CRM Task',
      crm_id: t.id,
      crm_link: `/tasks/${t.id}`,
      read_only: true,
      task_date: String(t.deadline).slice(0, 10),
      title: t.task_id_code ? `${t.title} (${t.task_id_code})` : t.title,
      description: t.description || '',
      comment: t.is_active === 2 ? 'Marked done in Tasks, waiting for closing approval.' : '',
      is_priority: t.priority === 'high' ? 1 : 0,
      task_time: null,
      is_completed: t.is_active === 3 ? 1 : 0,
      completed_at: t.is_active === 3 ? t.updated_at : null,
      carried_from_id: null,
      carried_forward_to: null,
    }));
  });
}

function salesStatus(m) {
  if (m.cancelled_at || m.outcome === 'cancelled') return 'Cancelled';
  if (m.completed_at || m.report_submitted_at || ['attended', 'converted', 'follow_up'].includes(m.outcome)) return 'Completed';
  return 'Scheduled';
}

// ── Revenue → Meetings (sales_meetings) the user booked or attends, with MOM ──
async function crmSalesMeetings(userId, opts) {
  return safe('sales_meetings', async () => {
    const r = rangeSql('sm.meeting_date', opts);
    const q = opts.q ? ' AND (sm.title LIKE ? OR l.business_name LIKE ? OR l.name LIKE ? OR mm.decisions LIKE ? OR mm.discussion LIKE ?)' : '';
    const qp = opts.q ? Array(5).fill(`%${opts.q}%`) : [];
    const [rows] = await db.query(
      `SELECT sm.id, sm.meeting_date, sm.start_time, sm.duration_minutes, sm.slot, sm.title, sm.notes, sm.outcome,
              sm.completed_at, sm.report_submitted_at, sm.cancelled_at, sm.meeting_type,
              l.business_name, l.name AS lead_name,
              CONCAT(ua.first_name, ' ', ua.last_name) AS attendee_name,
              mm.discussion, mm.decisions, mm.next_steps,
              (SELECT GROUP_CONCAT(ai.title SEPARATOR '; ') FROM meeting_action_items ai
                WHERE ai.source = 'sales' AND ai.meeting_id = sm.id AND ai.deleted = 0 AND ai.converted_id IS NULL) AS open_actions
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id
         LEFT JOIN users ua ON ua.id = sm.attendee_id
         LEFT JOIN meeting_moms mm ON mm.source = 'sales' AND mm.meeting_id = sm.id
        WHERE sm.deleted = 0 AND (sm.created_by = ? OR sm.attendee_id = ?)${r.sql}${q}
        ORDER BY sm.meeting_date, sm.start_time, sm.id LIMIT 500`,
      [userId, userId, ...r.params, ...qp]);
    return rows.map((m) => {
      const who = clean(m.business_name) || clean(m.lead_name);
      return {
        id: `crm-sales-${m.id}`,
        source: 'sales_meeting',
        source_label: 'Revenue Meeting',
        crm_id: m.id,
        crm_link: '/revenue/meetings',
        read_only: true,
        title: who ? `Sales meeting – ${who}` : (clean(m.title) || 'Sales meeting'),
        category: 'Sales',
        meeting_date: String(m.meeting_date).slice(0, 10),
        start_time: hhmm(m.start_time),
        duration_minutes: m.duration_minutes || null,
        participants: [who, clean(m.attendee_name)].filter(Boolean).join(', '),
        summary: clean(m.discussion) || clean(m.notes),
        decisions: clean(m.decisions),
        decision_type: 'None',
        follow_ups: clean(m.next_steps),
        pending_items: clean(m.open_actions),
        status: salesStatus(m),
      };
    });
  });
}

const GENERAL_STATUS = { scheduled: 'Scheduled', in_progress: 'Scheduled', completed: 'Completed', cancelled: 'Cancelled' };

// ── Meetings module (meetings) the user organised or is a member of, with MOM ──
async function crmGeneralMeetings(userId, opts) {
  return safe('meetings', async () => {
    const r = rangeSql('m.meeting_date', opts);
    const q = opts.q ? ' AND (m.title LIKE ? OR m.description LIKE ? OR mm.decisions LIKE ? OR mm.discussion LIKE ?)' : '';
    const qp = opts.q ? Array(4).fill(`%${opts.q}%`) : [];
    const [rows] = await db.query(
      `SELECT m.id, m.title, m.description, m.meeting_type, m.meeting_date, m.start_time, m.end_time, m.status, m.mom,
              l.business_name AS client_name,
              mm.discussion, mm.decisions, mm.next_steps,
              (SELECT GROUP_CONCAT(CONCAT(u.first_name, ' ', u.last_name) SEPARATOR ', ')
                 FROM meeting_members mb JOIN users u ON u.id = mb.user_id
                WHERE mb.meeting_id = m.id AND mb.user_id <> ?) AS members,
              (SELECT GROUP_CONCAT(ai.title SEPARATOR '; ') FROM meeting_action_items ai
                WHERE ai.source = 'general' AND ai.meeting_id = m.id AND ai.deleted = 0 AND ai.converted_id IS NULL) AS open_actions
         FROM meetings m
         LEFT JOIN leads l ON l.id = m.client_id
         LEFT JOIN meeting_moms mm ON mm.source = 'general' AND mm.meeting_id = m.id
        WHERE m.deleted = 0
          AND (m.created_by = ? OR EXISTS (SELECT 1 FROM meeting_members x WHERE x.meeting_id = m.id AND x.user_id = ?))
          ${r.sql}${q}
        ORDER BY m.meeting_date, m.start_time, m.id LIMIT 500`,
      [userId, userId, userId, ...r.params, ...qp]);
    return rows.map((m) => {
      let dur = null;
      if (m.start_time && m.end_time) {
        const toMin = (t) => { const [h, mi] = String(t).split(':').map(Number); return h * 60 + mi; };
        const d = toMin(m.end_time) - toMin(m.start_time);
        dur = d > 0 ? d : null;
      }
      return {
        id: `crm-meeting-${m.id}`,
        source: 'meeting',
        source_label: 'Meetings',
        crm_id: m.id,
        crm_link: '/meetings',
        read_only: true,
        title: m.title,
        category: m.meeting_type === 'client' ? 'Client' : 'Other',
        meeting_date: String(m.meeting_date).slice(0, 10),
        start_time: hhmm(m.start_time),
        duration_minutes: dur,
        participants: [clean(m.client_name), clean(m.members)].filter(Boolean).join(', '),
        summary: clean(m.discussion) || clean(m.mom) || clean(m.description),
        decisions: clean(m.decisions),
        decision_type: 'None',
        follow_ups: clean(m.next_steps),
        pending_items: clean(m.open_actions),
        status: GENERAL_STATUS[m.status] || 'Scheduled',
      };
    });
  });
}

// ── CEO Reminders the user sent to Department Heads ──
const REMINDER_DONE = ['completed', 'closed'];
async function crmReminders(userId, opts) {
  return safe('ceo_reminders', async () => {
    const parts = []; const params = [userId];
    if (opts.start) { parts.push('DATE(COALESCE(r.due_at, r.created_at)) >= ?'); params.push(opts.start); }
    if (opts.end) { parts.push('DATE(COALESCE(r.due_at, r.created_at)) <= ?'); params.push(opts.end); }
    // In a range query, also keep anything still open (pending follow-ups carry over)
    const rangeWhere = parts.length ? ` AND ((${parts.join(' AND ')}) OR r.status NOT IN ('completed','closed'))` : '';
    const [rows] = await db.query(
      `SELECT r.id, r.reminder_code, r.title, r.type, r.priority, r.due_at, r.status, r.team_name, r.created_at,
              r.completed_at, r.closed_at, CONCAT(u.first_name, ' ', u.last_name) AS recipient_name
         FROM ceo_reminders r
         LEFT JOIN users u ON u.id = r.recipient_user_id
        WHERE r.deleted = 0 AND r.created_by = ?${rangeWhere}
        ORDER BY COALESCE(r.due_at, r.created_at) DESC LIMIT 300`,
      params);
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      code: r.reminder_code,
      title: r.title,
      type: r.type,
      priority: r.priority,
      recipient: clean(r.recipient_name),
      team: clean(r.team_name),
      due_at: r.due_at,
      created_at: r.created_at,
      status: r.status,
      is_open: !REMINDER_DONE.includes(r.status),
      is_overdue: !REMINDER_DONE.includes(r.status) && r.due_at && new Date(r.due_at).getTime() < now,
    }));
  });
}

async function crmOverdueCount(userId, today) {
  const rows = await safe('tasks overdue', async () => {
    const [r] = await db.query(
      `SELECT COUNT(*) AS c FROM tasks t
        WHERE t.deleted = 0 AND t.is_active IN (1, 2) AND t.deadline < ?
          AND (t.assigned_to = ? OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = ?))`,
      [today, userId, userId]);
    return r;
  });
  return rows[0]?.c || 0;
}

/** Everything from the CRM for a user in [start, end] (dates inclusive). */
async function fetchCrm(userId, opts = {}) {
  const [tasks, sales, general, reminders] = await Promise.all([
    crmTasks(userId, opts),
    crmSalesMeetings(userId, opts),
    crmGeneralMeetings(userId, opts),
    crmReminders(userId, opts),
  ]);
  return { tasks, meetings: [...sales, ...general], reminders };
}

module.exports = { fetchCrm, crmOverdueCount };
