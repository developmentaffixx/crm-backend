const db = require('../config/db');
const { emitEvent } = require('../config/socket');

/**
 * Shared helpers for the Sales Calendar (sales_meetings): IST date/time maths,
 * real-time socket events and "send this alert only once" bookkeeping.
 * Used by salesMeetings.controller.js and jobs/salesMeetingsCron.js.
 */

// A meeting booked with only a slot (older rows) is treated as starting at the slot's opening hour
const SLOT_START = { morning: '09:00', afternoon: '12:00', evening: '16:00' };

// Closer must accept an assigned meeting within this many hours, otherwise it is escalated
const ACCEPT_WINDOW_HOURS = 2;

// Closer must finish the pre-meeting analysis this many minutes before the start
const PREP_DEADLINE_MINUTES = 15;

/** Current IST wall-clock time as 'YYYY-MM-DD HH:mm:ss', independent of the server timezone. */
function istNow() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' });
}

/** Today's date in IST as YYYY-MM-DD. */
function todayIST() {
  return istNow().slice(0, 10);
}

function isWeekend(ymd) {
  const day = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

function addDaysYMD(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The next Monday-Friday after the given date. */
function nextWorkingDay(ymd) {
  let d = addDaysYMD(ymd, 1);
  while (isWeekend(d)) d = addDaysYMD(d, 1);
  return d;
}

/** 'HH:MM' the meeting starts at (exact start time, else the slot's opening hour). */
function startHHMM(meeting) {
  if (meeting.start_time) return String(meeting.start_time).slice(0, 5);
  return SLOT_START[meeting.slot] || '09:00';
}

/** Minutes from now until the meeting starts (negative once it has started). */
function minutesUntilStart(meeting) {
  const date = String(meeting.meeting_date).slice(0, 10);
  const start = new Date(`${date}T${startHHMM(meeting)}:00+05:30`);
  return Math.round((start.getTime() - Date.now()) / 60000);
}

function fmt12(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** e.g. "28 Nov, 10:30 AM" */
function fmtWhen(meeting) {
  const date = String(meeting.meeting_date).slice(0, 10);
  const day = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${day}, ${fmt12(startHHMM(meeting))}`;
}

/** Short name for a meeting in messages. */
function labelOf(meeting) {
  return meeting.lead_business || meeting.lead_name || meeting.title || 'Sales meeting';
}

async function adminIds() {
  const [rows] = await db.query('SELECT id FROM users WHERE is_admin = 1 AND deleted = 0 AND is_active = 1');
  return rows.map((r) => r.id);
}

/**
 * Who is told when something is stuck: admins, plus every non-admin whose Sales → Meetings
 * access is set to "All" (the sales coordinator).
 */
async function escalationIds() {
  const [rows] = await db.query(
    `SELECT u.id FROM users u
      WHERE u.deleted = 0 AND u.is_active = 1
        AND (u.is_admin = 1 OR COALESCE(
              (SELECT usp.can_access FROM user_submenu_permissions usp
                WHERE usp.user_id = u.id AND usp.module = 'revenue' AND usp.submenu = 'meetings' LIMIT 1),
              (SELECT rsp.can_access FROM role_submenu_permissions rsp
                WHERE rsp.role_id = u.role_id AND rsp.module = 'revenue' AND rsp.submenu = 'meetings' LIMIT 1),
              0) >= 2)`
  );
  return rows.map((r) => r.id);
}

const uniqueIds = (ids) => [...new Set((ids || []).filter(Boolean).map(Number))];

/** Tell these users' open screens to refresh the calendar / queue / bell. */
function emitChanged(userIds, payload = {}) {
  uniqueIds(userIds).forEach((uid) => emitEvent('sales-meetings:changed', payload, `user:${uid}`));
}

/** Pop-up alert (toast) for these users, plus a refresh. */
function emitAlert(userIds, payload = {}) {
  uniqueIds(userIds).forEach((uid) => {
    emitEvent('sales-meetings:alert', payload, `user:${uid}`);
    emitEvent('sales-meetings:changed', payload, `user:${uid}`);
  });
}

/** Record that an alert type was sent for a meeting. Returns true only the first time. */
async function claimAlert(meetingId, type) {
  const [r] = await db.query(
    'INSERT IGNORE INTO sales_meeting_alerts (meeting_id, alert_type) VALUES (?, ?)',
    [meetingId, type]
  );
  return r.affectedRows > 0;
}

/** Send an alert at most once per meeting + type. */
async function sendAlertOnce(meetingId, type, userIds, payload) {
  const ids = uniqueIds(userIds);
  if (!(await claimAlert(meetingId, type))) return false;
  if (ids.length) emitAlert(ids, { ...payload, kind: type, meeting_id: meetingId });
  return true;
}

/** Forget sent alerts so reminders fire again (after a reschedule or reassignment). */
async function resetAlerts(meetingId) {
  await db.query('DELETE FROM sales_meeting_alerts WHERE meeting_id = ?', [meetingId]);
}

/** Append to the meeting's timeline. */
async function logEvent(meetingId, type, actorId, note = null, conn = db) {
  await conn.query(
    'INSERT INTO sales_meeting_events (meeting_id, event_type, actor_id, note) VALUES (?, ?, ?, ?)',
    [meetingId, type, actorId || null, note]
  );
}

module.exports = {
  SLOT_START,
  ACCEPT_WINDOW_HOURS,
  PREP_DEADLINE_MINUTES,
  istNow,
  todayIST,
  isWeekend,
  addDaysYMD,
  nextWorkingDay,
  startHHMM,
  minutesUntilStart,
  fmtWhen,
  labelOf,
  adminIds,
  escalationIds,
  uniqueIds,
  emitChanged,
  emitAlert,
  claimAlert,
  sendAlertOnce,
  resetAlerts,
  logEvent,
};
