const db = require('../config/db');
const { getSubmenuAccess, getUserModulePermission } = require('../middleware/auth');
const H = require('../helpers/salesMeetingAlerts');

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// SALES CALENDAR (sales_meetings)
//
// Lifecycle (attendee_id is the Closer, created_by is whoever booked it):
//   1. Book      -> Closer is notified, must Accept (or Reject) within the acceptance window
//   2. Prepare   -> pre-meeting analysis, due 15 minutes before the start
//   3. Meet      -> Arrived / Joined, Started, Completed (each timestamped)
//   4. Report    -> mandatory structured report with outcome Yes / No / Potential to Convert
//   5. Message   -> the exact post-meeting message sent to the client, confirmed
//   Side paths: Reschedule (new linked meeting), Cancel, No-show.
//
// `outcome` keeps its older meaning so dashboards that read it still work:
//   attended = meeting held, converted = outcome "yes", follow_up = "potential to convert".
// The commercial result is stored cleanly in `commercial_outcome`.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// CONSTANTS
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const SLOTS         = ['morning', 'afternoon', 'evening'];
const MODES         = ['online', 'offline'];
const MEETING_TYPES = ['discovery', 'demo', 'proposal', 'negotiation', 'follow_up', 'other'];
const COMMERCIAL    = ['yes', 'no', 'potential'];
const NO_REASONS    = ['not_interested', 'no_fit', 'budget', 'timing', 'competitor', 'no_authority', 'other'];
const POST_CHANNELS = ['whatsapp', 'email', 'sms', 'other'];

// Outcomes where the client actually met us
const ATTENDED_OUTCOMES = ['attended', 'converted', 'follow_up'];
// Outcomes that do not count as a booked meeting any more
const NOT_BOOKED = ['rescheduled', 'cancelled'];

const PREP_FIELDS = [
  'objective', 'research_summary', 'opportunity_notes', 'decision_maker', 'talking_points',
  'discovery_questions', 'value_pitch', 'objections', 'assets_required', 'desired_next_step',
];
const PREP_REQUIRED = ['objective', 'talking_points', 'desired_next_step'];

// Targets. They will move to the Sales Targets feature later; kept in one place.
const TARGETS = {
  weekly: 15,             // 3 slots x 5 working days
  monthly: 60,
  attendance: 85,         // % of held meetings that are attended
  conversion: 20,         // % of attended meetings with outcome "yes"
  meetings_of_leads: 5,   // % of leads that turn into a meeting
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// HELPERS
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendError(res, err, label) {
  if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
  console.error(`Sales meetings ${label} error:`, err);
  return res.status(500).json({ message: err.message || 'Server error' });
}

const todayIST = H.todayIST;
const isWeekend = H.isWeekend;

function isValidYMD(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const toIntOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

/**
 * Optional exact start time + duration.
 * A field that is not in the body is left out of the result (undefined = no change).
 * An empty string clears it (null).
 * Returns { error } or { start_time, duration_minutes }.
 */
function parseTiming(body) {
  const out = {};
  if (body.start_time !== undefined) {
    const raw = body.start_time === null ? '' : String(body.start_time).trim();
    if (raw === '') {
      out.start_time = null;
    } else {
      const m = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(raw);
      if (!m) return { error: 'start_time must be a valid time (HH:MM)' };
      out.start_time = `${m[1]}:${m[2]}:00`;
    }
  }
  if (body.duration_minutes !== undefined) {
    const raw = body.duration_minutes === null ? '' : String(body.duration_minutes).trim();
    if (raw === '') {
      out.duration_minutes = null;
    } else {
      const n = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || n < 5 || n > 480) return { error: 'duration_minutes must be between 5 and 480' };
      out.duration_minutes = n;
    }
  }
  return out;
}

/** 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' -> 'YYYY-MM-DD HH:mm:00', or null when invalid. */
function parseDateTime(value, defaultTime = '10:00') {
  const s = str(value);
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (!m || !isValidYMD(m[1])) return null;
  const time = m[2] ? `${m[2]}:${m[3]}` : defaultTime;
  return `${m[1]} ${time}:00`;
}

/** The one status shown on the calendar, derived from the lifecycle fields. */
function deriveStatus(m) {
  if (m.outcome === 'cancelled') return 'cancelled';
  if (m.outcome === 'rescheduled') return 'rescheduled';
  if (m.outcome === 'no_show') return 'no_show';
  if (m.report_submitted_at) return 'report_completed';
  if (m.completed_at) return 'report_pending';
  if (m.accept_status === 'rejected') return 'rejected';
  if (m.started_at || m.arrived_at) return 'in_progress';
  if (m.accept_status === 'pending') return 'awaiting_acceptance';
  if (m.pre_confirmed) return 'confirmed';
  return 'accepted';
}

function decorate(row) {
  if (row) row.status_key = deriveStatus(row);
  return row;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// ACCESS  (Settings â†’ Roles & Permissions â†’ Sales)
//   view   : "Meetings" submenu level  0 none / 1 own / 2 all
//   book / attend / edit / del / team : on/off switches
// Admins always have everything. A user override wins over the role.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function resolveAccess(user) {
  if (user.is_admin) {
    return { view: 2, book: true, attend: true, edit: true, del: true, team: true };
  }
  const [view, book, attend, edit, del, team] = await Promise.all([
    getSubmenuAccess(user.id, 'revenue', 'meetings'),
    getSubmenuAccess(user.id, 'revenue', 'meeting_book'),
    getSubmenuAccess(user.id, 'revenue', 'meeting_attend'),
    getSubmenuAccess(user.id, 'revenue', 'meeting_edit'),
    getSubmenuAccess(user.id, 'revenue', 'meeting_delete'),
    getSubmenuAccess(user.id, 'revenue', 'team_meetings'),
  ]);
  return {
    view: Number(view) || 0,
    book: book >= 1,
    attend: attend >= 1,
    edit: edit >= 1,
    del: del >= 1,
    team: team >= 1,
  };
}

/** Middleware: loads req.access. Every route needs the Meetings menu (or Team Reports for /report). */
exports.loadAccess = async (req, res, next) => {
  try {
    req.access = await resolveAccess(req.user);
    return next();
  } catch (err) {
    console.error('Sales meetings access error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

function requireView(req, res) {
  if (!req.access || req.access.view < 1) {
    res.status(403).json({ message: 'You do not have access to Meetings' });
    return false;
  }
  return true;
}

/** Own = booked by me OR assigned to me as Closer. "All" level sees everything. */
function inScope(access, user, meeting) {
  if (access.view >= 2) return true;
  return meeting.created_by === user.id || meeting.attendee_id === user.id;
}

/** SQL fragment + params restricting rows to the user's scope. */
function scopeClause(access, user, alias = 'sm') {
  if (access.view >= 2) return { sql: '', params: [] };
  return {
    sql: ` AND (${alias}.created_by = ? OR ${alias}.attendee_id = ?)`,
    params: [user.id, user.id],
  };
}

/** Effective access value of a submenu key for a user alias `u` (user override, then role). */
function effectiveAccessSql(key) {
  return `COALESCE(
    (SELECT usp.can_access FROM user_submenu_permissions usp WHERE usp.user_id = u.id AND usp.module = 'revenue' AND usp.submenu = '${key}' LIMIT 1),
    (SELECT rsp.can_access FROM role_submenu_permissions rsp WHERE rsp.role_id = u.role_id AND rsp.module = 'revenue' AND rsp.submenu = '${key}' LIMIT 1),
    0)`;
}

/** Can this user be chosen as a Closer? (admin, or "Attend" switch on) */
async function canAttend(userId) {
  const [rows] = await db.query(
    'SELECT id, is_admin FROM users WHERE id = ? AND deleted = 0 AND is_active = 1',
    [userId]
  );
  if (!rows.length) return { exists: false, ok: false };
  if (rows[0].is_admin === 1) return { exists: true, ok: true };
  const level = await getSubmenuAccess(userId, 'revenue', 'meeting_attend');
  return { exists: true, ok: level >= 1 };
}

/** The Closer for this meeting (or an admin / "All" level user acting for them). */
function isCloser(req, meeting) {
  if (!req.access.attend) return false;
  if (req.user.is_admin || req.access.view >= 2) return true;
  return (meeting.attendee_id || meeting.created_by) === req.user.id;
}

/** Closer, or anyone with the Edit switch who can see this meeting (reschedule / cancel). */
function canManage(req, meeting) {
  return isCloser(req, meeting) || (req.access.edit && inScope(req.access, req.user, meeting));
}

/** Meeting is finished with: held, no-show, cancelled or rescheduled. Its schedule is frozen. */
function isClosedOut(meeting) {
  return !!(meeting.post_confirmed || meeting.completed_at || (meeting.outcome && meeting.outcome !== 'pending'));
}

/**
 * Run fn while holding a lock for one Closer + date + slot, so two people booking the same
 * slot at the same moment cannot both pass the clash check.
 */
async function withSlotLock(attendeeId, date, slot, fn) {
  const conn = await db.getConnection();
  const key = `salesmtg:${attendeeId || 0}:${date}:${slot}`;
  let locked = false;
  try {
    const [r] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [key]);
    if (!r[0] || Number(r[0].got) !== 1) {
      throw new HttpError(409, 'Another booking for this slot is in progress. Please try again.');
    }
    locked = true;
    return await fn();
  } finally {
    if (locked) {
      try { await conn.query('SELECT RELEASE_LOCK(?)', [key]); } catch (e) { /* ignore */ }
    }
    conn.release();
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// SCHEDULE VALIDATION (shared by create / edit / reschedule)
// Returns an error message, or null when OK.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function validateSchedule({ date, slot, attendeeId, excludeId = null, checkPast = true }) {
  if (!isValidYMD(date)) return 'meeting_date must be a valid date (YYYY-MM-DD)';
  if (isWeekend(date)) return 'Meetings can be scheduled Monday to Friday only';
  if (checkPast && date < todayIST()) return 'You cannot schedule a meeting in the past';
  if (!SLOTS.includes(slot)) return 'slot must be morning, afternoon, or evening';

  if (attendeeId) {
    const [clash] = await db.query(
      `SELECT id FROM sales_meetings
       WHERE deleted = 0 AND attendee_id = ? AND meeting_date = ? AND slot = ?
         AND outcome NOT IN ('rescheduled', 'cancelled') AND id <> ?
       LIMIT 1`,
      [attendeeId, date, slot, excludeId || 0]
    );
    if (clash.length) return 'The Closer already has a meeting in this slot';
  }
  return null;
}

const scheduleStatus = (message) => (message.includes('already has') ? 409 : 400);

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// SHARED SELECT
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const MEETING_SELECT = `
  SELECT sm.*,
         l.name          AS lead_name,
         l.lead_id       AS lead_code,
         l.business_name AS lead_business,
         l.lead_stage    AS lead_stage,
         CONCAT(u.first_name, ' ', u.last_name) AS created_by_name,
         CONCAT(a.first_name, ' ', a.last_name) AS attendee_name
  FROM sales_meetings sm
  LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
  LEFT JOIN users u ON u.id = sm.created_by
  LEFT JOIN users a ON a.id = sm.attendee_id`;

async function fetchMeeting(id) {
  const [rows] = await db.query(`${MEETING_SELECT} WHERE sm.id = ?`, [id]);
  return decorate(rows[0] || null);
}

async function findActiveMeeting(id) {
  const [rows] = await db.query('SELECT * FROM sales_meetings WHERE id = ? AND deleted = 0', [id]);
  return rows[0] || null;
}

/** Loads the meeting for a handler and applies view + scope checks. Sends the error itself. */
async function loadMeeting(req, res) {
  if (!requireView(req, res)) return null;
  const meeting = await findActiveMeeting(req.params.id);
  if (!meeting) {
    res.status(404).json({ message: 'Meeting not found' });
    return null;
  }
  if (!inScope(req.access, req.user, meeting)) {
    res.status(403).json({ message: 'Access denied' });
    return null;
  }
  return meeting;
}

/** Same as loadMeeting, but also requires the Closer rights. */
async function loadForCloser(req, res) {
  const meeting = await loadMeeting(req, res);
  if (!meeting) return null;
  if (!isCloser(req, meeting)) {
    res.status(403).json({ message: 'Only the assigned Closer can do this' });
    return null;
  }
  return meeting;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// LEAD SYNC
// Keeps the lead's stage and follow-ups in step with what happens to its meetings.
// A failure here never undoes the meeting action; callers report `sync_failed`.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const STAGE_ORDER = ['New', 'Contacted', 'Replied', 'Interested', 'Qualified', 'Meeting', 'Proposal', 'Negotiation', 'Long R&R', 'Won', 'Lost'];

/** Move a lead forward only (Lost is the one allowed step back, never from Won). */
async function advanceLead(leadId, stage, temperature, score, userId) {
  const [rows] = await db.query('SELECT lead_stage FROM leads WHERE id = ? AND deleted = 0', [leadId]);
  if (!rows.length) return;
  const current = rows[0].lead_stage || 'New';
  const curIdx = STAGE_ORDER.indexOf(current);
  const newIdx = STAGE_ORDER.indexOf(stage);
  const allowed = stage === 'Lost' ? current !== 'Won' && current !== 'Lost' : newIdx > curIdx && current !== 'Lost';
  if (!allowed) return;

  await db.query(
    'UPDATE leads SET lead_stage = ?, status = ?, temperature = ?, lead_score = ? WHERE id = ?',
    [stage, stage, temperature, score, leadId]
  );
  await db.query(
    'INSERT INTO lead_status_history (lead_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
    [leadId, current, stage, userId]
  );
}

async function addLeadFollowUp(meeting, userId, outcome, note, followUpDate) {
  const [result] = await db.query(
    `INSERT INTO lead_follow_ups (lead_id, type, outcome, note, follow_up_date, created_by, created_at)
     VALUES (?, 'Meeting', ?, ?, ?, ?, NOW())`,
    [meeting.lead_id, outcome, note, followUpDate, userId]
  );
  // Daily Reporting uses this link so the follow-up is not counted as a second "meeting booked"
  await db.query('UPDATE sales_meetings SET linked_follow_up_id = ? WHERE id = ?', [result.insertId, meeting.id]);
  return result.insertId;
}

const dayAt10 = (ymdStr) => `${ymdStr} 10:00:00`;

async function syncLead(meeting, event, userId, opts = {}) {
  if (!meeting.lead_id) return;
  const when = ymd(meeting.meeting_date);
  const nextDay = dayAt10(H.nextWorkingDay(todayIST()));

  switch (event) {
    case 'booked':
      await advanceLead(meeting.lead_id, 'Meeting', 'warm', 3, userId);
      break;

    case 'rescheduled':
      await addLeadFollowUp(meeting, userId, 'Callback Requested',
        `Meeting rescheduled from ${when} to ${opts.newDate}. Reason: ${opts.reason}`, dayAt10(opts.newDate));
      break;

    case 'cancelled':
      await addLeadFollowUp(meeting, userId, 'Callback Requested',
        `Meeting on ${when} cancelled. Reason: ${opts.reason}`, nextDay);
      break;

    case 'no_show':
      await addLeadFollowUp(meeting, userId, 'Callback Requested',
        `Client did not attend the ${meeting.mode} meeting on ${when}. ${opts.note || ''}`.trim(), nextDay);
      break;

    case 'report': {
      const r = opts.report;
      if (r.commercial_outcome === 'yes') {
        await addLeadFollowUp(meeting, userId, 'Proposal Requested',
          `Meeting on ${when}: client wants to proceed. Next: ${r.next_action}`, r.next_action_at);
        await advanceLead(meeting.lead_id, 'Proposal', 'hot', 4, userId);
      } else if (r.commercial_outcome === 'potential') {
        await addLeadFollowUp(meeting, userId, 'Callback Requested',
          `Meeting on ${when}: potential to convert. Next: ${r.next_action}`, r.next_action_at);
        await advanceLead(meeting.lead_id, 'Meeting', 'warm', 3, userId);
      } else if (r.keep_nurture) {
        await addLeadFollowUp(meeting, userId, 'Callback Requested',
          `Meeting on ${when}: not now (${r.no_reason}). Kept for nurture.`,
          r.next_action_at || dayAt10(H.addDaysYMD(todayIST(), 30)));
      } else {
        await addLeadFollowUp(meeting, userId, 'Not Interested',
          `Meeting on ${when}: closed as lost (${r.no_reason}). ${r.no_reason_note || ''}`.trim(), nextDay);
        await advanceLead(meeting.lead_id, 'Lost', 'cold', 1, userId);
      }
      break;
    }
    default:
      break;
  }
}

/** Run a lead sync; returns true when it failed (the meeting action itself already succeeded). */
async function trySyncLead(meeting, event, userId, opts) {
  try {
    await syncLead(meeting, event, userId, opts);
    return false;
  } catch (err) {
    console.error(`Sales meeting lead sync (${event}) failed:`, err);
    return true;
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings
// Query: start, end (YYYY-MM-DD), user_id (booked by OR assigned to; "All" level only), lead_id
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.list = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    const { start, end, user_id, lead_id } = req.query;

    let where = 'sm.deleted = 0';
    const params = [];

    if (start) {
      if (!isValidYMD(start)) return res.status(400).json({ message: 'start must be YYYY-MM-DD' });
      where += ' AND sm.meeting_date >= ?'; params.push(start);
    }
    if (end) {
      if (!isValidYMD(end)) return res.status(400).json({ message: 'end must be YYYY-MM-DD' });
      where += ' AND sm.meeting_date <= ?'; params.push(end);
    }
    const leadId = toIntOrNull(lead_id);
    if (leadId) { where += ' AND sm.lead_id = ?'; params.push(leadId); }

    const scope = scopeClause(req.access, req.user);
    where += scope.sql;
    params.push(...scope.params);

    const uid = toIntOrNull(user_id);
    if (req.access.view >= 2 && uid) {
      where += ' AND (sm.created_by = ? OR sm.attendee_id = ?)';
      params.push(uid, uid);
    }

    const [rows] = await db.query(
      `${MEETING_SELECT}
       WHERE ${where}
       ORDER BY sm.meeting_date ASC, FIELD(sm.slot, 'morning', 'afternoon', 'evening'), sm.start_time ASC`,
      params
    );
    return res.json(rows.map(decorate));
  } catch (err) {
    return sendError(res, err, 'list');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings/attendees
// People who can be chosen as Closer (Attend switch on, or admin).
// ?scope=any  returns everyone who can book OR attend (used by the person filter).
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.attendees = async (req, res) => {
  try {
    if (!requireView(req, res)) return;

    const cond = req.query.scope === 'any'
      ? `(${effectiveAccessSql('meeting_attend')} >= 1 OR ${effectiveAccessSql('meeting_book')} >= 1)`
      : `${effectiveAccessSql('meeting_attend')} >= 1`;

    const [rows] = await db.query(
      `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name
       FROM users u
       WHERE u.deleted = 0 AND u.is_active = 1 AND (u.is_admin = 1 OR ${cond})
       ORDER BY u.first_name, u.last_name`
    );
    return res.json(rows);
  } catch (err) {
    return sendError(res, err, 'attendees');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings/stats
// Query: week_start (YYYY-MM-DD, a Monday), month (YYYY-MM), user_id ("All" level only)
//   count      = meetings booked (a rescheduled or cancelled meeting is not counted again)
//   attendance = attended / (attended + no-show), among meetings with a recorded outcome
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.stats = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    const { week_start, month, user_id } = req.query;

    let userFilter = '';
    const baseParams = [];
    const scope = scopeClause(req.access, req.user);
    userFilter += scope.sql;
    baseParams.push(...scope.params);

    const uid = toIntOrNull(user_id);
    if (req.access.view >= 2 && uid) {
      userFilter += ' AND (sm.created_by = ? OR sm.attendee_id = ?)';
      baseParams.push(uid, uid);
    }

    let weeklyCount = 0;
    if (week_start) {
      if (!isValidYMD(week_start)) return res.status(400).json({ message: 'week_start must be YYYY-MM-DD' });
      const [weekRows] = await db.query(
        `SELECT COUNT(*) AS cnt FROM sales_meetings sm
         WHERE sm.deleted = 0
           AND sm.meeting_date >= ?
           AND sm.meeting_date < DATE_ADD(?, INTERVAL 5 DAY)
           AND sm.outcome NOT IN ('rescheduled', 'cancelled')
           ${userFilter}`,
        [week_start, week_start, ...baseParams]
      );
      weeklyCount = weekRows[0]?.cnt || 0;
    }

    let monthlyCount = 0;
    let outcomeBreakdown = [];
    let attendance = { attended: 0, no_show: 0, rate: null, target: TARGETS.attendance };
    if (month) {
      if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ message: 'month must be YYYY-MM' });

      const [obRows] = await db.query(
        `SELECT sm.outcome, COUNT(*) AS cnt FROM sales_meetings sm
         WHERE sm.deleted = 0
           AND DATE_FORMAT(sm.meeting_date, '%Y-%m') = ?
           ${userFilter}
         GROUP BY sm.outcome`,
        [month, ...baseParams]
      );
      outcomeBreakdown = obRows;

      let attended = 0;
      let noShow = 0;
      obRows.forEach(r => {
        const n = Number(r.cnt);
        if (!NOT_BOOKED.includes(r.outcome)) monthlyCount += n;
        if (ATTENDED_OUTCOMES.includes(r.outcome)) attended += n;
        if (r.outcome === 'no_show') noShow += n;
      });
      const held = attended + noShow;
      attendance = {
        attended,
        no_show: noShow,
        rate: held > 0 ? Math.round((attended / held) * 100) : null,
        target: TARGETS.attendance,
      };
    }

    return res.json({
      weekly:  { count: weeklyCount,  target: TARGETS.weekly },
      monthly: { count: monthlyCount, target: TARGETS.monthly },
      attendance,
      outcomeBreakdown,
      rules: { accept_window_hours: H.ACCEPT_WINDOW_HOURS, prep_deadline_minutes: H.PREP_DEADLINE_MINUTES },
    });
  } catch (err) {
    return sendError(res, err, 'stats');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings/queue
// "Needs attention" list for the current user (all users for the "All" level).
//   accept  : assigned to me as Closer, not accepted yet
//   rejected: I booked it and the Closer rejected it (needs reassigning)
//   prep    : my upcoming meeting (next 2 days) without finished preparation
//   report  : I completed the meeting but have not submitted the report
//   message : report done, post-meeting message not confirmed
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.queue = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    const all = req.access.view >= 2;
    const me = req.user.id;
    const today = todayIST();
    const horizon = H.addDaysYMD(today, 2);

    const scope = scopeClause(req.access, req.user);
    const [rows] = await db.query(
      `SELECT sm.id, sm.meeting_date, sm.slot, sm.start_time, sm.title, sm.created_by, sm.attendee_id,
              sm.outcome, sm.accept_status, sm.assigned_at, sm.prep_completed_at, sm.completed_at,
              sm.report_submitted_at, sm.post_message_sent_at,
              l.name AS lead_name, l.business_name AS lead_business,
              CONCAT(a.first_name, ' ', a.last_name) AS attendee_name
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
         LEFT JOIN users a ON a.id = sm.attendee_id
        WHERE sm.deleted = 0
          AND sm.meeting_date >= DATE_SUB(?, INTERVAL 30 DAY)
          ${scope.sql}
        ORDER BY sm.meeting_date ASC, sm.start_time ASC
        LIMIT 500`,
      [today, ...scope.params]
    );

    const counts = { accept: 0, rejected: 0, prep: 0, report: 0, message: 0 };
    const items = [];
    const push = (kind, r) => {
      counts[kind] += 1;
      if (items.length < 60) {
        items.push({
          id: r.id, kind, meeting_date: r.meeting_date, slot: r.slot, start_time: r.start_time,
          label: r.lead_business || r.lead_name || r.title || 'Sales meeting',
          closer: r.attendee_name,
        });
      }
    };

    rows.forEach((r) => {
      const mineAsCloser = all || r.attendee_id === me;
      const date = ymd(r.meeting_date);
      const pending = r.outcome === 'pending';

      if (pending && r.accept_status === 'pending' && mineAsCloser) push('accept', r);
      else if (pending && r.accept_status === 'rejected' && (all || r.created_by === me)) push('rejected', r);
      else if (pending && r.accept_status === 'accepted' && r.assigned_at && !r.prep_completed_at
        && date >= today && date <= horizon && mineAsCloser) push('prep', r);

      if (r.completed_at && !r.report_submitted_at && mineAsCloser) push('report', r);
      else if (r.report_submitted_at && r.assigned_at && !r.post_message_sent_at && mineAsCloser) push('message', r);
    });

    return res.json({ counts, items });
  } catch (err) {
    return sendError(res, err, 'queue');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings/report   (Team Meetings report, needs the "Team Reports" switch)
// Query: from, to (YYYY-MM-DD). Defaults to the current month (IST).
// Not shown on the Meetings page any more; kept for the Sales Reports page.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function summarize(rows) {
  const c = { pending: 0, attended: 0, no_show: 0, rescheduled: 0, cancelled: 0, converted: 0, follow_up: 0 };
  let total = 0;
  rows.forEach(r => {
    const n = Number(r.cnt) || 0;
    c[r.outcome] = (c[r.outcome] || 0) + n;
    total += n;
  });
  const booked = total - c.rescheduled - c.cancelled;
  const attendedTotal = c.attended + c.converted + c.follow_up;
  const held = attendedTotal + c.no_show;
  return {
    booked,
    pending: c.pending,
    attended: attendedTotal,
    no_show: c.no_show,
    rescheduled: c.rescheduled,
    cancelled: c.cancelled,
    converted: c.converted,
    follow_up: c.follow_up,
    attendance_rate: held > 0 ? Math.round((attendedTotal / held) * 100) : null,
    conversion_rate: attendedTotal > 0 ? Math.round((c.converted / attendedTotal) * 100) : null,
  };
}

exports.report = async (req, res) => {
  try {
    if (!req.access.team) return res.status(403).json({ message: 'You do not have access to Team Meetings reports' });

    const today = todayIST();
    let { from, to } = req.query;
    if (!from || !to) {
      from = `${today.slice(0, 7)}-01`;
      const [y, m] = today.split('-').map(Number);
      to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // last day of month
    }
    if (!isValidYMD(from) || !isValidYMD(to)) return res.status(400).json({ message: 'from and to must be YYYY-MM-DD' });
    if (from > to) return res.status(400).json({ message: 'from must not be after to' });

    const range = [from, to];

    const [overall] = await db.query(
      `SELECT outcome, COUNT(*) AS cnt FROM sales_meetings
       WHERE deleted = 0 AND meeting_date BETWEEN ? AND ?
       GROUP BY outcome`,
      range
    );
    const [byAttendee] = await db.query(
      `SELECT attendee_id AS uid, outcome, COUNT(*) AS cnt FROM sales_meetings
       WHERE deleted = 0 AND meeting_date BETWEEN ? AND ? AND attendee_id IS NOT NULL
       GROUP BY attendee_id, outcome`,
      range
    );
    const [byBooker] = await db.query(
      `SELECT created_by AS uid, COUNT(*) AS cnt FROM sales_meetings
       WHERE deleted = 0 AND meeting_date BETWEEN ? AND ? AND outcome NOT IN ('rescheduled', 'cancelled')
       GROUP BY created_by`,
      range
    );
    const [byMode] = await db.query(
      `SELECT mode AS k, outcome, COUNT(*) AS cnt FROM sales_meetings
       WHERE deleted = 0 AND meeting_date BETWEEN ? AND ?
       GROUP BY mode, outcome`,
      range
    );
    const [byType] = await db.query(
      `SELECT meeting_type AS k, outcome, COUNT(*) AS cnt FROM sales_meetings
       WHERE deleted = 0 AND meeting_date BETWEEN ? AND ?
       GROUP BY meeting_type, outcome`,
      range
    );
    const [leadRows] = await db.query(
      'SELECT COUNT(*) AS cnt FROM leads WHERE deleted = 0 AND DATE(created_at) BETWEEN ? AND ?',
      range
    );

    const group = (rows, keyField) => {
      const map = new Map();
      rows.forEach(r => {
        const k = r[keyField];
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(r);
      });
      return map;
    };

    // People
    const attendeeMap = group(byAttendee, 'uid');
    const bookerMap = new Map(byBooker.map(r => [r.uid, Number(r.cnt)]));
    const ids = [...new Set([...attendeeMap.keys(), ...bookerMap.keys()])];
    const names = {};
    if (ids.length) {
      const [users] = await db.query(
        "SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id IN (?)",
        [ids]
      );
      users.forEach(u => { names[u.id] = u.name; });
    }
    const by_person = ids.map(uid => ({
      user_id: uid,
      name: names[uid] || `User #${uid}`,
      booked_by_them: bookerMap.get(uid) || 0,
      as_attendee: summarize(attendeeMap.get(uid) || []),
    })).sort((a, b) => a.name.localeCompare(b.name));

    const labelled = (rows) => [...group(rows, 'k').entries()].map(([k, list]) => ({ key: k, ...summarize(list) }));

    const summary = summarize(overall);
    const leadsInPeriod = Number(leadRows[0]?.cnt) || 0;

    return res.json({
      from,
      to,
      targets: TARGETS,
      summary,
      leads_in_period: leadsInPeriod,
      meetings_pct_of_leads: leadsInPeriod > 0 ? Math.round((summary.booked / leadsInPeriod) * 1000) / 10 : null,
      by_person,
      by_mode: labelled(byMode),
      by_type: labelled(byType),
    });
  } catch (err) {
    return sendError(res, err, 'report');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// POST /api/sales-meetings   (needs the "Book" switch)
// Body: { meeting_date, slot, start_time, attendee_id?, lead_id?, mode?, meeting_type?, title?,
//         location_or_link?, notes?, duration_minutes? }
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.create = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    if (!req.access.book) return res.status(403).json({ message: 'You do not have permission to book meetings' });

    const { meeting_date, slot, lead_id, mode, title, notes, meeting_type, location_or_link } = req.body;

    const modeVal = mode || 'online';
    if (!MODES.includes(modeVal)) return res.status(400).json({ message: 'mode must be online or offline' });
    const typeVal = meeting_type || 'discovery';
    if (!MEETING_TYPES.includes(typeVal)) return res.status(400).json({ message: 'Invalid meeting_type' });

    const timing = parseTiming(req.body);
    if (timing.error) return res.status(400).json({ message: timing.error });
    if (!timing.start_time) return res.status(400).json({ message: 'Start time is required' });

    // Closer: default to the booker, but only if the booker can attend
    let attendeeId = toIntOrNull(req.body.attendee_id);
    if (!attendeeId) {
      if (!req.access.attend && !req.user.is_admin) {
        return res.status(400).json({ message: 'Choose the Closer for this meeting' });
      }
      attendeeId = req.user.id;
    }
    const att = await canAttend(attendeeId);
    if (!att.exists) return res.status(400).json({ message: 'Closer not found' });
    if (!att.ok) return res.status(400).json({ message: 'The selected person is not allowed to attend meetings' });

    const leadId = toIntOrNull(lead_id);
    if (leadId) {
      const [leadRows] = await db.query('SELECT id FROM leads WHERE id = ? AND deleted = 0', [leadId]);
      if (!leadRows.length) return res.status(400).json({ message: 'Lead not found' });
    }

    const selfAssigned = attendeeId === req.user.id;

    const newId = await withSlotLock(attendeeId, meeting_date, slot, async () => {
      const scheduleError = await validateSchedule({ date: meeting_date, slot, attendeeId });
      if (scheduleError) throw new HttpError(scheduleStatus(scheduleError), scheduleError);

      const [result] = await db.query(
        `INSERT INTO sales_meetings
           (lead_id, created_by, attendee_id, meeting_date, slot, start_time, duration_minutes, mode, meeting_type,
            title, location_or_link, notes, accept_status, assigned_at, accepted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ${selfAssigned ? 'NOW()' : 'NULL'})`,
        [leadId, req.user.id, attendeeId, meeting_date, slot, timing.start_time, timing.duration_minutes ?? null,
         modeVal, typeVal, title || null, location_or_link || null, notes || null,
         selfAssigned ? 'accepted' : 'pending']
      );
      return result.insertId;
    });

    const meeting = await fetchMeeting(newId);
    await H.logEvent(newId, 'booked', req.user.id, `Assigned to ${meeting.attendee_name || 'Closer'}`);
    if (selfAssigned) await H.logEvent(newId, 'accepted', req.user.id, 'Self-assigned');

    await trySyncLead(meeting, 'booked', req.user.id);

    if (!selfAssigned) {
      H.emitAlert([attendeeId], {
        message: `New meeting assigned: ${H.labelOf(meeting)} on ${H.fmtWhen(meeting)}. Please accept it.`,
      });
    }
    H.emitChanged([req.user.id, attendeeId]);

    return res.status(201).json(meeting);
  } catch (err) {
    return sendError(res, err, 'create');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// GET /api/sales-meetings/:id
// Includes the Closer's preparation, the report, the timeline and the lead's SWOT points.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.getOne = async (req, res) => {
  try {
    if (!requireView(req, res)) return;

    const [rows] = await db.query(
      `SELECT sm.*, l.name AS lead_name, l.lead_id AS lead_code, l.business_name AS lead_business,
              l.lead_stage, l.temperature, l.phone AS lead_phone, l.service_required AS lead_service,
              l.industry AS lead_industry,
              l.assigned_to AS lead_assigned_to, l.created_by AS lead_created_by,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name,
              CONCAT(a.first_name, ' ', a.last_name) AS attendee_name
       FROM sales_meetings sm
       LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
       LEFT JOIN users u ON u.id = sm.created_by
       LEFT JOIN users a ON a.id = sm.attendee_id
       WHERE sm.id = ? AND sm.deleted = 0`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Meeting not found' });

    const meeting = decorate(rows[0]);
    if (!inScope(req.access, req.user, meeting)) return res.status(403).json({ message: 'Access denied' });

    // Lead contact details only for the lead's owner, or people who can see all sales data
    let canSeeContact = !!req.user.is_admin
      || meeting.lead_assigned_to === req.user.id
      || meeting.lead_created_by === req.user.id;
    // The Closer assigned to this meeting needs the phone number to call the prospect
    if (!canSeeContact && meeting.attendee_id === req.user.id) canSeeContact = true;
    if (!canSeeContact) {
      const perms = await getUserModulePermission(req.user.id, 'revenue');
      canSeeContact = (perms.can_view || 0) >= 2;
    }
    if (!canSeeContact) meeting.lead_phone = null;
    delete meeting.lead_assigned_to;
    delete meeting.lead_created_by;

    const [[prep], [report], [events]] = await Promise.all([
      db.query('SELECT * FROM sales_meeting_prep WHERE meeting_id = ?', [meeting.id]),
      db.query('SELECT * FROM sales_meeting_reports WHERE meeting_id = ?', [meeting.id]),
      db.query(
        `SELECT e.id, e.event_type, e.note, e.event_at, e.actor_id,
                CONCAT(u.first_name, ' ', u.last_name) AS actor_name
           FROM sales_meeting_events e LEFT JOIN users u ON u.id = e.actor_id
          WHERE e.meeting_id = ? ORDER BY e.id ASC`,
        [meeting.id]
      ),
    ]);

    let opportunityPoints = [];
    if (meeting.lead_id) {
      try {
        const [pts] = await db.query(
          `SELECT id, category, point FROM lead_swot WHERE lead_id = ?
            ORDER BY FIELD(category, 'opportunity', 'weakness', 'strength'), id`,
          [meeting.lead_id]
        );
        opportunityPoints = pts;
      } catch (e) {
        if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
      }
    }

    return res.json({
      ...meeting,
      prep: prep[0] || null,
      report: report[0] || null,
      events,
      opportunity_points: opportunityPoints,
    });
  } catch (err) {
    return sendError(res, err, 'getOne');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// PUT /api/sales-meetings/:id   (needs the "Edit / Reschedule" switch)
// After the meeting is held / closed out only title, notes, location and timing can change.
// Changing the Closer sends the meeting back to "awaiting acceptance".
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.update = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    if (!req.access.edit) return res.status(403).json({ message: 'You do not have permission to edit meetings' });

    const meeting = await findActiveMeeting(req.params.id);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });
    if (!inScope(req.access, req.user, meeting)) return res.status(403).json({ message: 'Access denied' });

    const b = req.body;
    const updates = {};
    const rawSets = [];

    if (b.title !== undefined) updates.title = b.title || null;
    if (b.notes !== undefined) updates.notes = b.notes || null;
    if (b.location_or_link !== undefined) updates.location_or_link = b.location_or_link || null;

    const timing = parseTiming(b);
    if (timing.error) return res.status(400).json({ message: timing.error });
    if (timing.start_time !== undefined) {
      if (timing.start_time === null) return res.status(400).json({ message: 'Start time is required' });
      updates.start_time = timing.start_time;
    }
    if (timing.duration_minutes !== undefined) updates.duration_minutes = timing.duration_minutes;

    const newDate = b.meeting_date !== undefined ? ymd(b.meeting_date) : ymd(meeting.meeting_date);
    const newSlot = b.slot !== undefined ? b.slot : meeting.slot;
    const newAttendee = b.attendee_id !== undefined ? toIntOrNull(b.attendee_id) : meeting.attendee_id;
    const newLead = b.lead_id !== undefined ? toIntOrNull(b.lead_id) : meeting.lead_id;
    const newMode = b.mode !== undefined ? b.mode : meeting.mode;
    const newType = b.meeting_type !== undefined ? b.meeting_type : meeting.meeting_type;

    const dateChanged = newDate !== ymd(meeting.meeting_date);
    const slotChanged = newSlot !== meeting.slot;
    const attendeeChanged = newAttendee !== meeting.attendee_id;
    const leadChanged = newLead !== meeting.lead_id;
    const modeChanged = newMode !== meeting.mode;
    const typeChanged = newType !== meeting.meeting_type;
    const timeChanged = updates.start_time !== undefined
      && String(updates.start_time).slice(0, 5) !== String(meeting.start_time || '').slice(0, 5);

    const coreChanged = dateChanged || slotChanged || attendeeChanged || leadChanged || modeChanged || typeChanged;
    const closedOut = isClosedOut(meeting);

    if (coreChanged && closedOut) {
      return res.status(409).json({ message: 'This meeting is already closed out. Only title, notes, location and timing can be changed' });
    }

    const apply = async () => {
      if (coreChanged) {
        if (!MODES.includes(newMode)) throw new HttpError(400, 'mode must be online or offline');
        if (!MEETING_TYPES.includes(newType)) throw new HttpError(400, 'Invalid meeting_type');

        if (attendeeChanged) {
          if (!newAttendee) throw new HttpError(400, 'Choose the Closer for this meeting');
          const att = await canAttend(newAttendee);
          if (!att.exists) throw new HttpError(400, 'Closer not found');
          if (!att.ok) throw new HttpError(400, 'The selected person is not allowed to attend meetings');
        }
        if (leadChanged && newLead) {
          const [leadRows] = await db.query('SELECT id FROM leads WHERE id = ? AND deleted = 0', [newLead]);
          if (!leadRows.length) throw new HttpError(400, 'Lead not found');
        }
        if (dateChanged || slotChanged || attendeeChanged) {
          const scheduleError = await validateSchedule({
            date: newDate, slot: newSlot, attendeeId: newAttendee,
            excludeId: meeting.id, checkPast: dateChanged,
          });
          if (scheduleError) throw new HttpError(scheduleStatus(scheduleError), scheduleError);
        }

        Object.assign(updates, {
          meeting_date: newDate, slot: newSlot, attendee_id: newAttendee,
          lead_id: newLead, mode: newMode, meeting_type: newType,
        });

        // A changed date / slot / Closer means the earlier confirmation no longer applies
        if (dateChanged || slotChanged || attendeeChanged) {
          updates.pre_confirmed = 0;
          updates.pre_confirmed_at = null;
          updates.pre_confirmed_by = null;
        }
        // A new Closer has to accept it again
        if (attendeeChanged) {
          const self = newAttendee === req.user.id;
          updates.accept_status = self ? 'accepted' : 'pending';
          updates.reject_reason = null;
          rawSets.push('assigned_at = NOW()');
          rawSets.push(self ? 'accepted_at = NOW()' : 'accepted_at = NULL');
        }
      }

      if (Object.keys(updates).length === 0) throw new HttpError(400, 'No changes to save');

      const sets = [...Object.keys(updates).map(k => `${k} = ?`), ...rawSets];
      await db.query(`UPDATE sales_meetings SET ${sets.join(', ')} WHERE id = ?`, [...Object.values(updates), meeting.id]);
    };

    if (dateChanged || slotChanged || attendeeChanged) {
      await withSlotLock(newAttendee, newDate, newSlot, apply);
    } else {
      await apply();
    }

    const updated = await fetchMeeting(meeting.id);

    if (dateChanged || slotChanged || timeChanged) {
      await H.logEvent(meeting.id, 'schedule_changed', req.user.id,
        `${ymd(meeting.meeting_date)} ${H.startHHMM(meeting)} (${meeting.slot}) -> ${ymd(updated.meeting_date)} ${H.startHHMM(updated)} (${updated.slot})`);
    }
    if (attendeeChanged) {
      await H.logEvent(meeting.id, 'reassigned', req.user.id, `Closer changed to ${updated.attendee_name || 'Closer'}`);
    }
    if (dateChanged || slotChanged || attendeeChanged || timeChanged) {
      await H.resetAlerts(meeting.id);
    }

    if (attendeeChanged && newAttendee !== req.user.id) {
      H.emitAlert([newAttendee], {
        message: `Meeting assigned to you: ${H.labelOf(updated)} on ${H.fmtWhen(updated)}. Please accept it.`,
      });
    } else if (dateChanged || slotChanged || timeChanged) {
      H.emitAlert([updated.attendee_id, updated.created_by].filter(id => id !== req.user.id), {
        message: `Meeting moved: ${H.labelOf(updated)} is now on ${H.fmtWhen(updated)}.`,
      });
    }
    H.emitChanged([meeting.attendee_id, meeting.created_by, updated.attendee_id]);

    return res.json(updated);
  } catch (err) {
    return sendError(res, err, 'update');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// PATCH /api/sales-meetings/:id/pre-confirm   (Book or Attend switch)
// "Client confirmed": the client has confirmed time and place.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.preConfirm = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    if (!req.access.book && !req.access.attend) {
      return res.status(403).json({ message: 'You do not have permission to confirm meetings' });
    }

    const meeting = await findActiveMeeting(req.params.id);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });
    if (!inScope(req.access, req.user, meeting)) return res.status(403).json({ message: 'Access denied' });
    if (isClosedOut(meeting)) return res.status(409).json({ message: 'This meeting is already closed out' });

    if (!meeting.pre_confirmed) {
      await db.query(
        'UPDATE sales_meetings SET pre_confirmed = 1, pre_confirmed_at = NOW(), pre_confirmed_by = ? WHERE id = ?',
        [req.user.id, meeting.id]
      );
      await H.logEvent(meeting.id, 'client_confirmed', req.user.id);
      H.emitChanged([meeting.attendee_id, meeting.created_by]);
    }
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'pre-confirm');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STEP 1: POST /:id/accept  and  POST /:id/reject
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.accept = async (req, res) => {
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (isClosedOut(meeting)) return res.status(409).json({ message: 'This meeting is already closed out' });

    if (meeting.accept_status !== 'accepted') {
      await db.query(
        "UPDATE sales_meetings SET accept_status = 'accepted', accepted_at = NOW(), reject_reason = NULL WHERE id = ?",
        [meeting.id]
      );
      await H.logEvent(meeting.id, 'accepted', req.user.id);

      const full = await fetchMeeting(meeting.id);
      if (meeting.created_by !== req.user.id) {
        H.emitAlert([meeting.created_by], {
          message: `${full.attendee_name || 'The Closer'} accepted the meeting with ${H.labelOf(full)} (${H.fmtWhen(full)}).`,
        });
      }
      H.emitChanged([meeting.attendee_id, meeting.created_by]);
    }
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'accept');
  }
};

exports.reject = async (req, res) => {
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (isClosedOut(meeting) || meeting.arrived_at || meeting.started_at) {
      return res.status(409).json({ message: 'This meeting can no longer be rejected' });
    }
    const reason = str(req.body.reason);
    if (reason.length < 3) return res.status(400).json({ message: 'Please give a reason for rejecting the meeting' });

    await db.query(
      "UPDATE sales_meetings SET accept_status = 'rejected', reject_reason = ?, accepted_at = NULL WHERE id = ?",
      [reason.slice(0, 500), meeting.id]
    );
    await H.logEvent(meeting.id, 'rejected', req.user.id, reason);

    const full = await fetchMeeting(meeting.id);
    const admins = await H.escalationIds();
    H.emitAlert([meeting.created_by, ...admins].filter(id => id !== req.user.id), {
      message: `${full.attendee_name || 'The Closer'} rejected the meeting with ${H.labelOf(full)} (${H.fmtWhen(full)}): ${reason}. Please reassign it.`,
    });
    H.emitChanged([meeting.attendee_id]);
    return res.json(full);
  } catch (err) {
    return sendError(res, err, 'reject');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STEP 2: PUT /:id/prep (save draft)  and  POST /:id/prep/complete
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.savePrep = async (req, res) => {
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (isClosedOut(meeting) || meeting.started_at) {
      return res.status(409).json({ message: 'Preparation can only be changed before the meeting starts' });
    }

    const [existing] = await db.query('SELECT * FROM sales_meeting_prep WHERE meeting_id = ?', [meeting.id]);
    const current = existing[0] || {};
    const values = PREP_FIELDS.map(f => (req.body[f] !== undefined ? str(req.body[f]) || null : (current[f] ?? null)));

    await db.query(
      `INSERT INTO sales_meeting_prep (meeting_id, ${PREP_FIELDS.join(', ')}, updated_by)
       VALUES (?, ${PREP_FIELDS.map(() => '?').join(', ')}, ?)
       ON DUPLICATE KEY UPDATE ${PREP_FIELDS.map(f => `${f} = VALUES(${f})`).join(', ')}, updated_by = VALUES(updated_by)`,
      [meeting.id, ...values, req.user.id]
    );
    return res.json({ ok: true });
  } catch (err) {
    return sendError(res, err, 'save-prep');
  }
};

exports.completePrep = async (req, res) => {
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (isClosedOut(meeting) || meeting.started_at) {
      return res.status(409).json({ message: 'Preparation can only be changed before the meeting starts' });
    }

    const [rows] = await db.query('SELECT * FROM sales_meeting_prep WHERE meeting_id = ?', [meeting.id]);
    const prep = rows[0] || {};
    const missing = PREP_REQUIRED.filter(f => !str(prep[f]));
    if (missing.length) {
      return res.status(400).json({ message: `Fill these before marking preparation complete: ${missing.join(', ').replace(/_/g, ' ')}` });
    }

    if (!meeting.prep_completed_at) {
      await db.query('UPDATE sales_meetings SET prep_completed_at = NOW() WHERE id = ?', [meeting.id]);
      await H.logEvent(meeting.id, 'prep_completed', req.user.id);
      H.emitChanged([meeting.attendee_id, meeting.created_by]);
    }
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'complete-prep');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STEP 3: POST /:id/arrive  /start  /complete  /no-show
// Only on or after the meeting day, and only after the Closer accepted.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function loadForMeetingDay(req, res, { needAccepted = true } = {}) {
  const meeting = await loadForCloser(req, res);
  if (!meeting) return null;
  if (isClosedOut(meeting)) {
    res.status(409).json({ message: 'This meeting is already closed out' });
    return null;
  }
  if (needAccepted && meeting.accept_status !== 'accepted') {
    res.status(409).json({ message: 'Accept the meeting first' });
    return null;
  }
  if (!needAccepted && meeting.accept_status === 'rejected') {
    res.status(409).json({ message: 'This meeting was rejected by the Closer' });
    return null;
  }
  if (ymd(meeting.meeting_date) > todayIST()) {
    res.status(400).json({ message: 'This can only be done on or after the meeting day' });
    return null;
  }
  return meeting;
}

exports.arrive = async (req, res) => {
  try {
    const meeting = await loadForMeetingDay(req, res);
    if (!meeting) return;
    if (!meeting.arrived_at) {
      await db.query('UPDATE sales_meetings SET arrived_at = NOW() WHERE id = ?', [meeting.id]);
      await H.logEvent(meeting.id, 'arrived', req.user.id, meeting.mode === 'online' ? 'Joined online' : 'Arrived at client location');
      H.emitChanged([meeting.attendee_id, meeting.created_by]);
    }
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'arrive');
  }
};

exports.start = async (req, res) => {
  try {
    const meeting = await loadForMeetingDay(req, res);
    if (!meeting) return;
    if (!meeting.started_at) {
      await db.query('UPDATE sales_meetings SET started_at = NOW() WHERE id = ?', [meeting.id]);
      await H.logEvent(meeting.id, 'started', req.user.id);
      H.emitChanged([meeting.attendee_id, meeting.created_by]);
    }
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'start');
  }
};

exports.complete = async (req, res) => {
  try {
    const meeting = await loadForMeetingDay(req, res);
    if (!meeting) return;

    const [upd] = await db.query(
      `UPDATE sales_meetings
          SET completed_at = NOW(), started_at = COALESCE(started_at, NOW()), outcome = 'attended'
        WHERE id = ? AND completed_at IS NULL AND outcome = 'pending'`,
      [meeting.id]
    );
    if (!upd.affectedRows) return res.status(409).json({ message: 'This meeting is already closed out' });
    await H.logEvent(meeting.id, 'completed', req.user.id);

    const full = await fetchMeeting(meeting.id);
    H.emitAlert([meeting.attendee_id], {
      message: `Meeting with ${H.labelOf(full)} completed. Please submit the meeting report.`,
    });
    H.emitChanged([meeting.created_by]);
    return res.json(full);
  } catch (err) {
    return sendError(res, err, 'complete');
  }
};

exports.noShow = async (req, res) => {
  try {
    const meeting = await loadForMeetingDay(req, res, { needAccepted: false });
    if (!meeting) return;
    const note = str(req.body.note);

    const [upd] = await db.query(
      `UPDATE sales_meetings
          SET outcome = 'no_show', post_confirmed = 1, post_confirmed_at = NOW(), post_confirmed_note = ?
        WHERE id = ? AND outcome = 'pending' AND completed_at IS NULL`,
      [note || null, meeting.id]
    );
    if (!upd.affectedRows) return res.status(409).json({ message: 'This meeting is already closed out' });
    await H.logEvent(meeting.id, 'no_show', req.user.id, note || null);

    const full = await fetchMeeting(meeting.id);
    const syncFailed = await trySyncLead(full, 'no_show', req.user.id, { note });
    if (meeting.created_by !== req.user.id) {
      H.emitAlert([meeting.created_by], {
        message: `Client did not attend the meeting with ${H.labelOf(full)} (${H.fmtWhen(full)}).`,
      });
    }
    H.emitChanged([meeting.attendee_id, meeting.created_by]);
    return res.json({ ...full, sync_failed: syncFailed });
  } catch (err) {
    return sendError(res, err, 'no-show');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STEP 4: POST /:id/report
// Mandatory structured report. Outcome Yes / No / Potential to Convert:
//   yes       -> next action + due date (proposal / quotation / next commercial step)
//   potential -> objection, next action and follow-up date (stays in the follow-up queue)
//   no        -> reason; closes the lead as Lost unless "keep for nurture" is ticked
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function validateReport(b) {
  const r = {
    attendees: str(b.attendees),
    needs: str(b.needs),
    pain_points: str(b.pain_points) || null,
    service_interest: str(b.service_interest) || null,
    budget_range: str(b.budget_range) || null,
    objections: str(b.objections) || null,
    competitor_context: str(b.competitor_context) || null,
    client_response: str(b.client_response),
    proposal_required: b.proposal_required ? 1 : 0,
    decision_timeline: str(b.decision_timeline) || null,
    commercial_outcome: str(b.commercial_outcome),
    next_action: str(b.next_action) || null,
    next_action_at: null,
    no_reason: str(b.no_reason) || null,
    no_reason_note: str(b.no_reason_note) || null,
    keep_nurture: b.keep_nurture ? 1 : 0,
  };

  if (!r.attendees) return { error: 'Who attended the meeting is required' };
  if (!r.needs) return { error: "The client's needs are required" };
  if (!r.client_response) return { error: "The client's response is required" };
  if (!COMMERCIAL.includes(r.commercial_outcome)) return { error: 'Choose the outcome: Yes, No or Potential to Convert' };

  if (b.next_action_at) {
    const when = parseDateTime(b.next_action_at);
    if (!when) return { error: 'next_action_at must be a valid date' };
    if (when.slice(0, 10) < todayIST()) return { error: 'The next action date cannot be in the past' };
    r.next_action_at = when;
  }

  if (r.commercial_outcome === 'yes') {
    if (!r.next_action) return { error: 'Next step is required (e.g. send proposal or quotation)' };
    if (!r.next_action_at) return { error: 'A due date for the next step is required' };
  } else if (r.commercial_outcome === 'potential') {
    if (!r.objections) return { error: 'Record the objection or what the decision is waiting on' };
    if (!r.next_action) return { error: 'Next action is required for Potential to Convert' };
    if (!r.next_action_at) return { error: 'A follow-up date is required for Potential to Convert' };
  } else {
    if (!NO_REASONS.includes(r.no_reason)) return { error: 'Choose the reason for No' };
  }
  return { data: r };
}

const REPORT_TO_OUTCOME = { yes: 'converted', potential: 'follow_up', no: 'attended' };

exports.submitReport = async (req, res) => {
  let conn;
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (!meeting.completed_at) return res.status(409).json({ message: 'Mark the meeting as completed before submitting the report' });
    if (meeting.report_submitted_at) return res.status(409).json({ message: 'The report is already submitted' });

    const { error, data } = validateReport(req.body);
    if (error) return res.status(400).json({ message: error });

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [upd] = await conn.query(
      `UPDATE sales_meetings
          SET report_submitted_at = NOW(), commercial_outcome = ?, outcome = ?,
              post_confirmed = 1, post_confirmed_at = NOW(), post_confirmed_note = ?
        WHERE id = ? AND report_submitted_at IS NULL AND deleted = 0`,
      [data.commercial_outcome, REPORT_TO_OUTCOME[data.commercial_outcome], data.client_response, meeting.id]
    );
    if (!upd.affectedRows) {
      await conn.rollback();
      return res.status(409).json({ message: 'The report is already submitted' });
    }

    await conn.query(
      `INSERT INTO sales_meeting_reports
         (meeting_id, attendees, needs, pain_points, service_interest, budget_range, objections, competitor_context,
          client_response, proposal_required, decision_timeline, commercial_outcome, next_action, next_action_at,
          no_reason, no_reason_note, keep_nurture, submitted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [meeting.id, data.attendees, data.needs, data.pain_points, data.service_interest, data.budget_range,
       data.objections, data.competitor_context, data.client_response, data.proposal_required, data.decision_timeline,
       data.commercial_outcome, data.next_action, data.next_action_at, data.no_reason, data.no_reason_note,
       data.keep_nurture, req.user.id]
    );
    await conn.commit();
    conn.release();
    conn = null;

    await H.logEvent(meeting.id, 'report_submitted', req.user.id, `Outcome: ${data.commercial_outcome}`);

    const full = await fetchMeeting(meeting.id);
    const syncFailed = await trySyncLead(full, 'report', req.user.id, { report: data });

    const admins = await H.escalationIds();

    // Tell the person who booked the meeting what the Closer decided
    if (meeting.created_by !== req.user.id) {
      const outcomeText = { yes: 'Yes', potential: 'Potential to convert', no: 'No' }[data.commercial_outcome];
      H.emitAlert([meeting.created_by], {
        message: `${full.attendee_name || 'The Closer'} submitted the report for ${H.labelOf(full)}. Outcome: ${outcomeText}.`,
      });
    }
    H.emitChanged([meeting.attendee_id, meeting.created_by, ...admins]);
    return res.json({ ...full, sync_failed: syncFailed });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (e) { /* ignore */ }
      conn.release();
    }
    return sendError(res, err, 'report-submit');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// STEP 5: POST /:id/post-message
// The exact message sent to the client after the meeting, with confirmation it was sent.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.postMessage = async (req, res) => {
  try {
    const meeting = await loadForCloser(req, res);
    if (!meeting) return;
    if (!meeting.completed_at) return res.status(409).json({ message: 'Complete the meeting first' });
    if (meeting.post_message_sent_at) return res.status(409).json({ message: 'The post-meeting message is already recorded' });

    const message = str(req.body.message);
    const channel = str(req.body.channel) || 'whatsapp';
    if (message.length < 10) return res.status(400).json({ message: 'Paste the exact message you sent to the client' });
    if (!POST_CHANNELS.includes(channel)) return res.status(400).json({ message: 'Invalid channel' });
    if (req.body.confirmed !== true) return res.status(400).json({ message: 'Confirm that the message was sent' });

    await db.query(
      'UPDATE sales_meetings SET post_message = ?, post_message_channel = ?, post_message_sent_at = NOW() WHERE id = ?',
      [message, channel, meeting.id]
    );
    await H.logEvent(meeting.id, 'message_sent', req.user.id, `Sent via ${channel}`);
    H.emitChanged([meeting.attendee_id, meeting.created_by]);
    return res.json(await fetchMeeting(meeting.id));
  } catch (err) {
    return sendError(res, err, 'post-message');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// POST /:id/reschedule   Body: { new_meeting_date, new_slot, new_start_time, reason }
// Closes this meeting as "rescheduled" (history kept) and creates a linked new meeting.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.reschedule = async (req, res) => {
  try {
    const meeting = await loadMeeting(req, res);
    if (!meeting) return;
    if (!canManage(req, meeting)) return res.status(403).json({ message: 'You do not have permission to reschedule this meeting' });
    if (isClosedOut(meeting)) return res.status(409).json({ message: 'This meeting is already closed out' });

    const { new_meeting_date, new_slot } = req.body;
    const reason = str(req.body.reason);
    if (reason.length < 3) return res.status(400).json({ message: 'Please give a reason for rescheduling' });

    const timing = parseTiming({ start_time: req.body.new_start_time });
    if (timing.error) return res.status(400).json({ message: timing.error.replace('start_time', 'new start time') });
    if (!timing.start_time) return res.status(400).json({ message: 'New start time is required' });

    if (new_meeting_date === ymd(meeting.meeting_date) && new_slot === meeting.slot
      && timing.start_time.slice(0, 5) === String(meeting.start_time || '').slice(0, 5)) {
      return res.status(400).json({ message: 'Choose a different date, slot or time' });
    }

    let newId;
    await withSlotLock(meeting.attendee_id, new_meeting_date, new_slot, async () => {
      const scheduleError = await validateSchedule({
        date: new_meeting_date, slot: new_slot, attendeeId: meeting.attendee_id, excludeId: meeting.id,
      });
      if (scheduleError) throw new HttpError(scheduleStatus(scheduleError), scheduleError);

      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();

        const [upd] = await conn.query(
          `UPDATE sales_meetings
              SET outcome = 'rescheduled', post_confirmed = 1, post_confirmed_at = NOW(), post_confirmed_note = ?
            WHERE id = ? AND outcome = 'pending' AND completed_at IS NULL AND deleted = 0`,
          [reason, meeting.id]
        );
        if (!upd.affectedRows) throw new HttpError(409, 'This meeting is already closed out');

        const keepAccepted = meeting.accept_status === 'accepted';
        const [ins] = await conn.query(
          `INSERT INTO sales_meetings
             (lead_id, created_by, attendee_id, meeting_date, slot, start_time, duration_minutes, mode, meeting_type,
              title, location_or_link, notes, reschedule_of, accept_status, assigned_at, accepted_at, prep_completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ${keepAccepted ? 'NOW()' : 'NULL'}, ?)`,
          [meeting.lead_id, meeting.created_by, meeting.attendee_id, new_meeting_date, new_slot, timing.start_time,
           meeting.duration_minutes, meeting.mode, meeting.meeting_type, meeting.title, meeting.location_or_link,
           meeting.notes, meeting.id, keepAccepted ? 'accepted' : 'pending', meeting.prep_completed_at]
        );
        newId = ins.insertId;

        await conn.query('UPDATE sales_meetings SET followup_meeting_id = ? WHERE id = ?', [newId, meeting.id]);

        // The Closer's preparation carries over to the new date
        await conn.query(
          `INSERT INTO sales_meeting_prep (meeting_id, ${PREP_FIELDS.join(', ')}, updated_by)
           SELECT ?, ${PREP_FIELDS.join(', ')}, updated_by FROM sales_meeting_prep WHERE meeting_id = ?`,
          [newId, meeting.id]
        );

        await H.logEvent(meeting.id, 'rescheduled', req.user.id, `To ${new_meeting_date} (${new_slot}). Reason: ${reason}`, conn);
        await H.logEvent(newId, 'booked', req.user.id, `Rescheduled from meeting #${meeting.id}. Reason: ${reason}`, conn);
        await conn.commit();
      } catch (e) {
        try { await conn.rollback(); } catch (e2) { /* ignore */ }
        throw e;
      } finally {
        conn.release();
      }
    });

    const created = await fetchMeeting(newId);
    const syncFailed = await trySyncLead(meeting, 'rescheduled', req.user.id, { newDate: new_meeting_date, reason });

    H.emitAlert([meeting.attendee_id, meeting.created_by].filter(id => id !== req.user.id), {
      message: `Meeting rescheduled: ${H.labelOf(created)} is now on ${H.fmtWhen(created)}. Reason: ${reason}`,
    });
    H.emitChanged([meeting.attendee_id, meeting.created_by]);
    return res.json({ ...created, new_meeting_id: newId, sync_failed: syncFailed });
  } catch (err) {
    return sendError(res, err, 'reschedule');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// POST /:id/cancel   Body: { reason }
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.cancel = async (req, res) => {
  try {
    const meeting = await loadMeeting(req, res);
    if (!meeting) return;
    if (!canManage(req, meeting)) return res.status(403).json({ message: 'You do not have permission to cancel this meeting' });

    const reason = str(req.body.reason);
    if (reason.length < 3) return res.status(400).json({ message: 'Please give a reason for cancelling' });

    const [upd] = await db.query(
      `UPDATE sales_meetings
          SET outcome = 'cancelled', cancelled_at = NOW(), cancel_reason = ?,
              post_confirmed = 1, post_confirmed_at = NOW(), post_confirmed_note = ?
        WHERE id = ? AND outcome = 'pending' AND completed_at IS NULL AND deleted = 0`,
      [reason.slice(0, 500), reason, meeting.id]
    );
    if (!upd.affectedRows) return res.status(409).json({ message: 'This meeting is already closed out' });
    await H.logEvent(meeting.id, 'cancelled', req.user.id, reason);

    const full = await fetchMeeting(meeting.id);
    const syncFailed = await trySyncLead(full, 'cancelled', req.user.id, { reason });

    H.emitAlert([meeting.attendee_id, meeting.created_by].filter(id => id !== req.user.id), {
      message: `Meeting cancelled: ${H.labelOf(full)} (${H.fmtWhen(full)}). Reason: ${reason}`,
    });
    H.emitChanged([meeting.attendee_id, meeting.created_by]);
    return res.json({ ...full, sync_failed: syncFailed });
  } catch (err) {
    return sendError(res, err, 'cancel');
  }
};

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// DELETE /api/sales-meetings/:id (soft delete, needs the "Delete" switch)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
exports.remove = async (req, res) => {
  try {
    if (!requireView(req, res)) return;
    if (!req.access.del) return res.status(403).json({ message: 'You do not have permission to delete meetings' });

    const meeting = await findActiveMeeting(req.params.id);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });
    if (!inScope(req.access, req.user, meeting)) return res.status(403).json({ message: 'Access denied' });

    await db.query('UPDATE sales_meetings SET deleted = 1 WHERE id = ?', [meeting.id]);
    await H.logEvent(meeting.id, 'deleted', req.user.id);
    H.emitChanged([meeting.attendee_id, meeting.created_by]);
    return res.json({ message: 'Meeting deleted' });
  } catch (err) {
    return sendError(res, err, 'delete');
  }
};
