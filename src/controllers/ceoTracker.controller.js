const db = require('../config/db');
const { generateWithGemini } = require('../config/gemini');
const { fetchCrm, crmOverdueCount } = require('../helpers/ceoTrackerCrm');

// ─────────────────────────────────────────────────────────────────────────────
// Date helpers (all dates are 'YYYY-MM-DD' strings, computed in UTC to avoid
// server-timezone drift; "today" is Asia/Kolkata like the rest of the CRM).
// ─────────────────────────────────────────────────────────────────────────────
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const todayIST = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

const toUTC = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const fmt = (dt) => dt.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = toUTC(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };
const weekStart = (s) => { const d = toUTC(s); const dow = (d.getUTCDay() + 6) % 7; return addDays(s, -dow); };
const monthStart = (s) => `${s.slice(0, 7)}-01`;
const monthEnd = (s) => { const d = toUTC(monthStart(s)); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return fmt(d); };
const eachDay = (a, b) => { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push(d); return out; };
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);

const validDate = (s) => typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(toUTC(s).getTime());
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const flag = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);

const CATEGORIES = ['Sales', 'Client', 'Strategic', 'Recruitment', 'Finance', 'Project', 'Other'];
const DECISION_TYPES = ['None', 'Strategic', 'Recruitment', 'Financial', 'Project', 'Other'];
const MEETING_STATUSES = ['Scheduled', 'Completed', 'Cancelled'];
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'setup'];

const DEFAULT_MANDATORY = [
  ['Five Department Head Daily Morning Reporting Format', 'Collect the morning reporting format from all five Department Heads.', 'daily'],
  ['Five Department Head Daily Evening Email Format', 'Review the evening email report from all five Department Heads.', 'daily'],
  ['Weekly CEO–Department Heads Review System', 'Weekly review meeting between the CEO and the Department Heads.', 'weekly'],
  ['Monthly Department Head Performance Scorecard', 'Complete the monthly performance scorecard for each Department Head.', 'monthly'],
  ['Five Departmental CRM Dashboards', 'Management system setup / ongoing reference: the five departmental CRM dashboards.', 'setup'],
  ['CEO Escalation and Approval Matrix', 'Management system setup / ongoing reference: the CEO escalation and approval matrix.', 'setup'],
];

const periodKey = (frequency, date) => {
  if (frequency === 'weekly') return weekStart(date);
  if (frequency === 'monthly') return monthStart(date);
  if (frequency === 'setup') return 'setup';
  return date;
};
const periodEnd = (frequency, key) => {
  if (frequency === 'weekly') return addDays(key, 6);
  if (frequency === 'monthly') return monthEnd(key);
  if (frequency === 'setup') return '9999-12-31';
  return key;
};

const fail = (res, err, label) => {
  console.error(`CEO Tracker ${label} error:`, err);
  return res.status(500).json({ message: `Failed: ${label}` });
};

// ─────────────────────────────────────────────────────────────────────────────
// Mandatory tasks: seed defaults once per user (definitions only; periods are
// generated on read, so nothing needs to be "recreated" each day/week/month).
// ─────────────────────────────────────────────────────────────────────────────
async function ensureSeed(userId) {
  const [[{ c }]] = await db.query('SELECT COUNT(*) AS c FROM ceo_tracker_mandatory WHERE user_id = ?', [userId]);
  if (c > 0) return;
  for (let i = 0; i < DEFAULT_MANDATORY.length; i++) {
    const [name, description, frequency] = DEFAULT_MANDATORY[i];
    await db.query(
      'INSERT INTO ceo_tracker_mandatory (user_id, name, description, frequency, sort_order) VALUES (?,?,?,?,?)',
      [userId, name, description, frequency, i]
    );
  }
}

async function mandatoryForDate(userId, date) {
  await ensureSeed(userId);
  const [defs] = await db.query(
    'SELECT * FROM ceo_tracker_mandatory WHERE user_id = ? AND is_active = 1 ORDER BY sort_order, id', [userId]);
  if (!defs.length) return [];
  const keys = [...new Set(defs.map((d) => periodKey(d.frequency, date)))];
  const [logs] = await db.query(
    `SELECT * FROM ceo_tracker_mandatory_logs WHERE user_id = ? AND period_key IN (${keys.map(() => '?').join(',')})`,
    [userId, ...keys]);
  const map = new Map(logs.map((l) => [`${l.mandatory_id}|${l.period_key}`, l]));
  return defs.map((d) => {
    const key = periodKey(d.frequency, date);
    const l = map.get(`${d.id}|${key}`);
    return {
      id: d.id, name: d.name, description: d.description, frequency: d.frequency, period_key: key,
      is_completed: l ? !!l.is_completed : false,
      completed_at: l?.completed_at || null,
      comment: l?.comment || '',
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Core data collector. Used by Overview, Analytics and the AI report so that
// every number comes from the same saved records.
// ─────────────────────────────────────────────────────────────────────────────
async function collectRange(userId, start, end) {
  const today = todayIST();
  await ensureSeed(userId);

  const [ownTasks] = await db.query(
    `SELECT id, task_date, title, description, comment, is_priority, task_time, is_completed, completed_at,
            carried_from_id, carried_forward_to, 'tracker' AS source
       FROM ceo_tracker_tasks
      WHERE user_id = ? AND deleted = 0 AND task_date BETWEEN ? AND ?
      ORDER BY task_date, id`, [userId, start, end]);
  const [ownMeetings] = await db.query(
    `SELECT *, 'tracker' AS source FROM ceo_tracker_meetings
      WHERE user_id = ? AND deleted = 0 AND meeting_date BETWEEN ? AND ?
      ORDER BY meeting_date, start_time, id`, [userId, start, end]);

  // Merge existing CRM records (Tasks, Revenue Meetings, Meetings + MOM, CEO Reminders), read-only
  const crm = await fetchCrm(userId, { start, end });
  const byDateTime = (dk, tk) => (a, b) => String(a[dk]).localeCompare(String(b[dk]))
    || String(a[tk] || '99:99').localeCompare(String(b[tk] || '99:99'));
  const tasks = [...ownTasks, ...crm.tasks].sort(byDateTime('task_date', 'task_time'));
  const meetings = [...ownMeetings, ...crm.meetings].sort(byDateTime('meeting_date', 'start_time'));
  const reminders = crm.reminders;
  const [defs] = await db.query(
    'SELECT * FROM ceo_tracker_mandatory WHERE user_id = ? AND is_active = 1 ORDER BY sort_order, id', [userId]);
  const [logs] = await db.query(
    `SELECT * FROM ceo_tracker_mandatory_logs
      WHERE user_id = ? AND (period_key = 'setup' OR period_key BETWEEN ? AND ?)`, [userId, start, end]);

  // Tasks
  const completed = tasks.filter((t) => t.is_completed);
  const pendingTasks = tasks.filter((t) => !t.is_completed);
  const overdue = pendingTasks.filter((t) => t.task_date < today && !t.carried_forward_to);
  const priority = tasks.filter((t) => t.is_priority);
  const taskStats = {
    total: tasks.length,
    completed: completed.length,
    pending: pendingTasks.length,
    overdue: overdue.length,
    completion_pct: pct(completed.length, tasks.length),
    priority_total: priority.length,
    priority_completed: priority.filter((t) => t.is_completed).length,
    carried_in: tasks.filter((t) => t.carried_from_id).length,
    carried_out: tasks.filter((t) => t.carried_forward_to).length,
    active_days: new Set(tasks.map((t) => t.task_date)).size,
  };

  // Daily and weekly trend
  const lastDay = end < today ? end : today;
  const days = start <= lastDay ? eachDay(start, lastDay) : [];
  const byDate = new Map();
  tasks.forEach((t) => {
    const e = byDate.get(t.task_date) || { total: 0, completed: 0 };
    e.total += 1; if (t.is_completed) e.completed += 1;
    byDate.set(t.task_date, e);
  });
  const dailyTrend = days.map((d) => {
    const e = byDate.get(d) || { total: 0, completed: 0 };
    return { date: d, total: e.total, completed: e.completed, pct: e.total ? pct(e.completed, e.total) : null };
  });
  const weekMap = new Map();
  tasks.forEach((t) => {
    const k = weekStart(t.task_date);
    const e = weekMap.get(k) || { week_start: k, total: 0, completed: 0 };
    e.total += 1; if (t.is_completed) e.completed += 1;
    weekMap.set(k, e);
  });
  const weeklyTrend = [...weekMap.values()]
    .sort((a, b) => a.week_start.localeCompare(b.week_start))
    .map((w) => ({ ...w, pct: pct(w.completed, w.total) }));

  // Frequently missed / repeated pending (by title, past days only)
  const missMap = new Map();
  pendingTasks.filter((t) => t.task_date < today).forEach((t) => {
    const k = t.title.trim().toLowerCase();
    const e = missMap.get(k) || { title: t.title, count: 0, dates: [] };
    e.count += 1; e.dates.push(t.task_date);
    missMap.set(k, e);
  });
  const frequentlyMissed = [...missMap.values()].filter((e) => e.count >= 2)
    .sort((a, b) => b.count - a.count).slice(0, 10);
  const repeatedPending = pendingTasks.filter((t) => t.carried_from_id)
    .map((t) => ({ id: t.id, title: t.title, date: t.task_date }));

  // Mandatory tasks
  const logMap = new Map(logs.map((l) => [`${l.mandatory_id}|${l.period_key}`, l]));
  const mandatory = [];
  const missedMandatory = [];
  let expectedTotal = 0; let doneTotal = 0;
  for (const d of defs) {
    const created = String(d.created_at).slice(0, 10);
    const effStart = start > created ? start : created;
    const effEnd = lastDay;
    let keys = [];
    if (d.frequency === 'setup') keys = ['setup'];
    else if (effStart <= effEnd) {
      if (d.frequency === 'daily') keys = eachDay(effStart, effEnd);
      else if (d.frequency === 'weekly') keys = eachDay(effStart, effEnd).filter((x) => toUTC(x).getUTCDay() === 1);
      else keys = eachDay(effStart, effEnd).filter((x) => x.endsWith('-01'));
    }
    let done = 0; let missed = 0;
    const missedKeys = [];
    keys.forEach((k) => {
      const l = logMap.get(`${d.id}|${k}`);
      if (l && l.is_completed) done += 1;
      else if (d.frequency !== 'setup' && periodEnd(d.frequency, k) < today) { missed += 1; missedKeys.push(k); }
    });
    const lastLog = logs.filter((l) => l.mandatory_id === d.id && l.is_completed)
      .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)))[0];
    mandatory.push({
      id: d.id, name: d.name, frequency: d.frequency, expected: keys.length, completed: done, missed,
      pct: pct(done, keys.length), last_completed_at: lastLog?.completed_at || null,
    });
    missedKeys.forEach((k) => missedMandatory.push({ name: d.name, frequency: d.frequency, period: k }));
    if (d.frequency !== 'setup') { expectedTotal += keys.length; doneTotal += done; }
  }
  const mandatoryStats = {
    expected: expectedTotal, completed: doneTotal,
    missed: missedMandatory.length, completion_pct: pct(doneTotal, expectedTotal),
  };

  // Meetings
  const live = meetings.filter((m) => m.status !== 'Cancelled');
  const attended = live.filter((m) => m.status === 'Completed');
  const byCategory = {};
  CATEGORIES.forEach((c) => { byCategory[c] = 0; });
  live.forEach((m) => { byCategory[m.category] = (byCategory[m.category] || 0) + 1; });
  const minutes = live.reduce((s, m) => s + (Number(m.duration_minutes) || 0), 0);
  const decisions = live.filter((m) => m.decision_type !== 'None' || (m.decisions && m.decisions.trim()));
  const byDecisionType = {};
  DECISION_TYPES.filter((t) => t !== 'None').forEach((t) => { byDecisionType[t] = 0; });
  decisions.forEach((m) => {
    const t = m.decision_type === 'None' ? 'Other' : m.decision_type;
    byDecisionType[t] = (byDecisionType[t] || 0) + 1;
  });
  const meetingStats = {
    total: live.length,
    attended: attended.length,
    scheduled: live.filter((m) => m.status === 'Scheduled').length,
    by_category: byCategory,
    total_minutes: minutes,
    total_hours: Math.round((minutes / 60) * 10) / 10,
    duration_recorded: live.filter((m) => m.duration_minutes).length,
    decisions: decisions.length,
    by_decision_type: byDecisionType,
    follow_ups: live.filter((m) => m.follow_ups && m.follow_ups.trim()).length,
    pending_items: live.filter((m) => m.pending_items && m.pending_items.trim()).length,
  };

  // Source breakdown so the UI/AI can tell tracker entries from CRM records
  taskStats.from_crm = tasks.filter((t) => t.source !== 'tracker').length;
  taskStats.from_crm_completed = tasks.filter((t) => t.source !== 'tracker' && t.is_completed).length;
  meetingStats.from_crm = live.filter((m) => m.source !== 'tracker').length;

  const reminderStats = {
    total: reminders.length,
    open: reminders.filter((r) => r.is_open).length,
    overdue: reminders.filter((r) => r.is_overdue).length,
    completed: reminders.filter((r) => !r.is_open).length,
  };

  return {
    range: { start, end, today },
    taskStats, dailyTrend, weeklyTrend, frequentlyMissed, repeatedPending,
    tasks, meetings, mandatory, mandatoryStats, missedMandatory, meetingStats,
    decisionMeetings: decisions, reminders, reminderStats,
  };
}

// Deterministic monthly summary built only from recorded numbers
function buildSummary(data) {
  const { taskStats: t, mandatoryStats: m, meetingStats: mt, frequentlyMissed, missedMandatory } = data;
  const accomplishments = [];
  const missed = [];
  const improve = [];

  if (t.total) accomplishments.push(`Created ${t.total} tasks and completed ${t.completed} (${t.completion_pct}%).`);
  if (t.priority_total) accomplishments.push(`Completed ${t.priority_completed} of ${t.priority_total} high-priority tasks.`);
  if (m.expected) accomplishments.push(`Completed ${m.completed} of ${m.expected} mandatory recurring items (${m.completion_pct}%).`);
  if (mt.total) accomplishments.push(`Recorded ${mt.total} meetings/activities (${mt.attended} attended, ${mt.total_hours} hours with recorded duration) and ${mt.decisions} decisions.`);

  if (t.pending) missed.push(`${t.pending} tasks are still pending (${t.overdue} overdue and not carried forward).`);
  if (m.missed) missed.push(`${m.missed} mandatory recurring periods were missed.`);
  frequentlyMissed.slice(0, 5).forEach((f) => missed.push(`"${f.title}" was left pending on ${f.count} days.`));
  [...new Set(missedMandatory.map((x) => x.name))].slice(0, 5)
    .forEach((n) => missed.push(`Mandatory: "${n}" was missed ${missedMandatory.filter((x) => x.name === n).length} time(s).`));

  if (t.total && t.completion_pct < 70) improve.push('Daily task completion is below 70%. Consider planning fewer tasks per day.');
  if (m.expected && m.completion_pct < 90) improve.push('Mandatory recurring tasks are below 90% completion.');
  if (t.overdue > 0) improve.push('Review overdue tasks, then complete, carry forward or delete them.');
  if (mt.pending_items > 0) improve.push(`${mt.pending_items} meetings have pending items to close.`);
  if (mt.follow_ups > 0) improve.push(`${mt.follow_ups} meetings have follow-up actions to track.`);
  const rs = data.reminderStats;
  if (rs?.total) accomplishments.push(`Sent ${rs.total} CEO reminders to Department Heads; ${rs.completed} completed or closed.`);
  if (rs?.overdue) missed.push(`${rs.overdue} CEO reminders to Department Heads are overdue.`);
  if (rs?.open) improve.push(`${rs.open} CEO reminders are still open with Department Heads.`);
  if (!t.total && !mt.total) improve.push('No records were saved in this period, so no analysis is possible.');

  return { accomplishments, missed, improvement_areas: improve };
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

// GET /overview?date=
exports.overview = async (req, res) => {
  try {
    const userId = req.user.id;
    const date = validDate(req.query.date) ? req.query.date : todayIST();
    const dayData = await collectRange(userId, date, date);
    const mandatory = await mandatoryForDate(userId, date);
    const monthData = await collectRange(userId, monthStart(date), monthEnd(date));
    const daily = mandatory.filter((m) => m.frequency === 'daily');
    const [[{ overdue: ownOverdue }]] = await db.query(
      `SELECT COUNT(*) AS overdue FROM ceo_tracker_tasks
        WHERE user_id = ? AND deleted = 0 AND is_completed = 0 AND carried_forward_to IS NULL AND task_date < ?`,
      [userId, todayIST()]);
    const overdue = Number(ownOverdue) + Number(await crmOverdueCount(userId, todayIST()));

    res.json({
      date,
      today: todayIST(),
      stats: {
        ...dayData.taskStats,
        overdue_total: overdue,
        mandatory_daily_done: daily.filter((m) => m.is_completed).length,
        mandatory_daily_total: daily.length,
        mandatory_done: mandatory.filter((m) => m.is_completed).length,
        mandatory_total: mandatory.length,
        meetings_total: dayData.meetingStats.total,
        meetings_attended: dayData.meetingStats.attended,
        decisions: dayData.meetingStats.decisions,
        reminders_open: dayData.reminderStats.open,
        reminders_overdue: dayData.reminderStats.overdue,
      },
      tasks: dayData.tasks,
      mandatory,
      meetings: dayData.meetings,
      reminders: dayData.reminders.filter((r) => r.is_open).slice(0, 20),
      month: {
        month: date.slice(0, 7),
        taskStats: monthData.taskStats,
        mandatoryStats: monthData.mandatoryStats,
        meetingStats: monthData.meetingStats,
        dailyTrend: monthData.dailyTrend,
      },
    });
  } catch (err) { fail(res, err, 'overview'); }
};

// ── Tasks ───────────────────────────────────────────────────────────────────
exports.createTask = async (req, res) => {
  try {
    const title = str(req.body.title, 255);
    if (!title) return res.status(400).json({ message: 'Task title is required' });
    const date = validDate(req.body.task_date) ? req.body.task_date : todayIST();
    const time = TIME_RE.test(req.body.task_time || '') ? req.body.task_time : null;
    const [r] = await db.query(
      `INSERT INTO ceo_tracker_tasks (user_id, task_date, title, description, comment, is_priority, task_time)
       VALUES (?,?,?,?,?,?,?)`,
      [req.user.id, date, title, str(req.body.description, 5000), str(req.body.comment, 5000), flag(req.body.is_priority), time]);
    const [[row]] = await db.query('SELECT * FROM ceo_tracker_tasks WHERE id = ?', [r.insertId]);
    res.status(201).json(row);
  } catch (err) { fail(res, err, 'create task'); }
};

exports.updateTask = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [[task]] = await db.query('SELECT id FROM ceo_tracker_tasks WHERE id = ? AND user_id = ? AND deleted = 0', [id, req.user.id]);
    if (!task) return res.status(404).json({ message: 'Task not found' });
    const sets = []; const vals = [];
    const b = req.body;
    if (b.title !== undefined) {
      const t = str(b.title, 255);
      if (!t) return res.status(400).json({ message: 'Task title is required' });
      sets.push('title = ?'); vals.push(t);
    }
    if (b.description !== undefined) { sets.push('description = ?'); vals.push(str(b.description, 5000)); }
    if (b.comment !== undefined) { sets.push('comment = ?'); vals.push(str(b.comment, 5000)); }
    if (b.is_priority !== undefined) { sets.push('is_priority = ?'); vals.push(flag(b.is_priority)); }
    if (b.task_time !== undefined) { sets.push('task_time = ?'); vals.push(TIME_RE.test(b.task_time || '') ? b.task_time : null); }
    if (b.task_date !== undefined) {
      if (!validDate(b.task_date)) return res.status(400).json({ message: 'Invalid date' });
      sets.push('task_date = ?'); vals.push(b.task_date);
    }
    if (!sets.length) return res.status(400).json({ message: 'Nothing to update' });
    await db.query(`UPDATE ceo_tracker_tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...vals, id, req.user.id]);
    const [[row]] = await db.query('SELECT * FROM ceo_tracker_tasks WHERE id = ?', [id]);
    res.json(row);
  } catch (err) { fail(res, err, 'update task'); }
};

exports.toggleTask = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [[task]] = await db.query('SELECT is_completed FROM ceo_tracker_tasks WHERE id = ? AND user_id = ? AND deleted = 0', [id, req.user.id]);
    if (!task) return res.status(404).json({ message: 'Task not found' });
    const next = task.is_completed ? 0 : 1;
    await db.query('UPDATE ceo_tracker_tasks SET is_completed = ?, completed_at = ? WHERE id = ? AND user_id = ?',
      [next, next ? new Date() : null, id, req.user.id]);
    const [[row]] = await db.query('SELECT * FROM ceo_tracker_tasks WHERE id = ?', [id]);
    res.json(row);
  } catch (err) { fail(res, err, 'toggle task'); }
};

exports.deleteTask = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [r] = await db.query('UPDATE ceo_tracker_tasks SET deleted = 1 WHERE id = ? AND user_id = ? AND deleted = 0', [id, req.user.id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Task not found' });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'delete task'); }
};

// POST /tasks/carry-forward { ids: [], to_date }
exports.carryForward = async (req, res) => {
  try {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((n) => parseInt(n, 10)).filter(Boolean);
    if (!ids.length) return res.status(400).json({ message: 'Select at least one task' });
    const to = validDate(req.body.to_date) ? req.body.to_date : todayIST();
    const [rows] = await db.query(
      `SELECT * FROM ceo_tracker_tasks
        WHERE user_id = ? AND deleted = 0 AND is_completed = 0 AND carried_forward_to IS NULL
          AND id IN (${ids.map(() => '?').join(',')})`, [req.user.id, ...ids]);
    let moved = 0;
    for (const t of rows) {
      if (t.task_date === to) continue;
      await db.query(
        `INSERT INTO ceo_tracker_tasks (user_id, task_date, title, description, comment, is_priority, task_time, carried_from_id)
         VALUES (?,?,?,?,?,?,?,?)`,
        [req.user.id, to, t.title, t.description, t.comment, t.is_priority, t.task_time, t.id]);
      await db.query('UPDATE ceo_tracker_tasks SET carried_forward_to = ? WHERE id = ?', [to, t.id]);
      moved += 1;
    }
    res.json({ success: true, carried: moved, to_date: to });
  } catch (err) { fail(res, err, 'carry forward'); }
};

// GET /tasks/pending?before=  (all incomplete, un-carried tasks from earlier days)
exports.pendingTasks = async (req, res) => {
  try {
    const before = validDate(req.query.before) ? req.query.before : todayIST();
    const [rows] = await db.query(
      `SELECT * FROM ceo_tracker_tasks
        WHERE user_id = ? AND deleted = 0 AND is_completed = 0 AND carried_forward_to IS NULL AND task_date < ?
        ORDER BY task_date DESC, id DESC LIMIT 200`, [req.user.id, before]);
    res.json(rows);
  } catch (err) { fail(res, err, 'pending tasks'); }
};

// ── Mandatory ───────────────────────────────────────────────────────────────
exports.listMandatory = async (req, res) => {
  try {
    const date = validDate(req.query.date) ? req.query.date : todayIST();
    res.json({ date, items: await mandatoryForDate(req.user.id, date) });
  } catch (err) { fail(res, err, 'list mandatory'); }
};

async function loadOwnMandatory(req, res) {
  const id = parseInt(req.params.id, 10);
  const [[def]] = await db.query('SELECT * FROM ceo_tracker_mandatory WHERE id = ? AND user_id = ?', [id, req.user.id]);
  if (!def) { res.status(404).json({ message: 'Mandatory task not found' }); return null; }
  return def;
}

// POST /mandatory/:id/toggle { date, comment? }
exports.toggleMandatory = async (req, res) => {
  try {
    const def = await loadOwnMandatory(req, res); if (!def) return;
    const date = validDate(req.body.date) ? req.body.date : todayIST();
    const key = periodKey(def.frequency, date);
    const [[log]] = await db.query('SELECT * FROM ceo_tracker_mandatory_logs WHERE mandatory_id = ? AND period_key = ?', [def.id, key]);
    const next = log && log.is_completed ? 0 : 1;
    const note = str(req.body.comment, 2000);
    await db.query(
      `INSERT INTO ceo_tracker_mandatory_logs (user_id, mandatory_id, period_key, is_completed, completed_at, comment)
       VALUES (?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE is_completed = VALUES(is_completed), completed_at = VALUES(completed_at),
                               comment = IF(? <> '', ?, comment)`,
      [req.user.id, def.id, key, next, next ? new Date() : null, note, note, note]);
    await db.query(
      'INSERT INTO ceo_tracker_activity (user_id, mandatory_id, period_key, action, note) VALUES (?,?,?,?,?)',
      [req.user.id, def.id, key, next ? 'completed' : 'reopened', note || null]);
    res.json({ success: true, is_completed: !!next, period_key: key });
  } catch (err) { fail(res, err, 'toggle mandatory'); }
};

// POST /mandatory/:id/comment { date, note }
exports.commentMandatory = async (req, res) => {
  try {
    const def = await loadOwnMandatory(req, res); if (!def) return;
    const note = str(req.body.note, 2000);
    if (!note) return res.status(400).json({ message: 'Comment is required' });
    const date = validDate(req.body.date) ? req.body.date : todayIST();
    const key = periodKey(def.frequency, date);
    await db.query(
      `INSERT INTO ceo_tracker_mandatory_logs (user_id, mandatory_id, period_key, is_completed, comment)
       VALUES (?,?,?,0,?) ON DUPLICATE KEY UPDATE comment = VALUES(comment)`,
      [req.user.id, def.id, key, note]);
    await db.query(
      'INSERT INTO ceo_tracker_activity (user_id, mandatory_id, period_key, action, note) VALUES (?,?,?,?,?)',
      [req.user.id, def.id, key, 'comment', note]);
    res.json({ success: true });
  } catch (err) { fail(res, err, 'comment mandatory'); }
};

// GET /mandatory/:id/activity
exports.mandatoryActivity = async (req, res) => {
  try {
    const def = await loadOwnMandatory(req, res); if (!def) return;
    const [rows] = await db.query(
      'SELECT id, period_key, action, note, created_at FROM ceo_tracker_activity WHERE mandatory_id = ? AND user_id = ? ORDER BY id DESC LIMIT 100',
      [def.id, req.user.id]);
    res.json(rows);
  } catch (err) { fail(res, err, 'mandatory activity'); }
};

exports.createMandatory = async (req, res) => {
  try {
    const name = str(req.body.name, 255);
    if (!name) return res.status(400).json({ message: 'Name is required' });
    const frequency = FREQUENCIES.includes(req.body.frequency) ? req.body.frequency : 'daily';
    const [[{ m }]] = await db.query('SELECT COALESCE(MAX(sort_order), 0) AS m FROM ceo_tracker_mandatory WHERE user_id = ?', [req.user.id]);
    const [r] = await db.query(
      'INSERT INTO ceo_tracker_mandatory (user_id, name, description, frequency, sort_order) VALUES (?,?,?,?,?)',
      [req.user.id, name, str(req.body.description, 2000), frequency, m + 1]);
    res.status(201).json({ id: r.insertId });
  } catch (err) { fail(res, err, 'create mandatory'); }
};

exports.updateMandatory = async (req, res) => {
  try {
    const def = await loadOwnMandatory(req, res); if (!def) return;
    const sets = []; const vals = []; const b = req.body;
    if (b.name !== undefined) { const n = str(b.name, 255); if (!n) return res.status(400).json({ message: 'Name is required' }); sets.push('name = ?'); vals.push(n); }
    if (b.description !== undefined) { sets.push('description = ?'); vals.push(str(b.description, 2000)); }
    if (b.frequency !== undefined && FREQUENCIES.includes(b.frequency)) { sets.push('frequency = ?'); vals.push(b.frequency); }
    if (b.is_active !== undefined) { sets.push('is_active = ?'); vals.push(flag(b.is_active)); }
    if (!sets.length) return res.status(400).json({ message: 'Nothing to update' });
    await db.query(`UPDATE ceo_tracker_mandatory SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...vals, def.id, req.user.id]);
    res.json({ success: true });
  } catch (err) { fail(res, err, 'update mandatory'); }
};

// ── Meetings ────────────────────────────────────────────────────────────────
function meetingFields(b) {
  const title = str(b.title, 255);
  const date = validDate(b.meeting_date) ? b.meeting_date : todayIST();
  const dur = parseInt(b.duration_minutes, 10);
  return {
    title, date,
    category: CATEGORIES.includes(b.category) ? b.category : 'Other',
    start_time: TIME_RE.test(b.start_time || '') ? b.start_time : null,
    duration_minutes: Number.isFinite(dur) && dur > 0 && dur <= 1440 ? dur : null,
    participants: str(b.participants, 2000),
    summary: str(b.summary, 10000),
    decisions: str(b.decisions, 10000),
    decision_type: DECISION_TYPES.includes(b.decision_type) ? b.decision_type : 'None',
    follow_ups: str(b.follow_ups, 10000),
    pending_items: str(b.pending_items, 10000),
    status: MEETING_STATUSES.includes(b.status) ? b.status : 'Completed',
  };
}

exports.listMeetings = async (req, res) => {
  try {
    const params = [req.user.id]; let where = 'user_id = ? AND deleted = 0';
    if (validDate(req.query.date)) { where += ' AND meeting_date = ?'; params.push(req.query.date); }
    else if (MONTH_RE.test(req.query.month || '')) {
      where += ' AND meeting_date BETWEEN ? AND ?';
      params.push(`${req.query.month}-01`, monthEnd(`${req.query.month}-01`));
    }
    const [rows] = await db.query(`SELECT *, 'tracker' AS source FROM ceo_tracker_meetings WHERE ${where} ORDER BY meeting_date DESC, start_time DESC, id DESC LIMIT 500`, params);
    // Merge CRM meetings for the same date / month (read-only)
    let start = null; let end = null;
    if (validDate(req.query.date)) { start = req.query.date; end = req.query.date; }
    else if (MONTH_RE.test(req.query.month || '')) { start = `${req.query.month}-01`; end = monthEnd(start); }
    else { start = addDays(todayIST(), -90); end = addDays(todayIST(), 90); }
    const crm = await fetchCrm(req.user.id, { start, end });
    const all = [...rows, ...crm.meetings].sort((a, b) => String(b.meeting_date).localeCompare(String(a.meeting_date))
      || String(b.start_time || '').localeCompare(String(a.start_time || '')));
    res.json(all);
  } catch (err) { fail(res, err, 'list meetings'); }
};

exports.createMeeting = async (req, res) => {
  try {
    const f = meetingFields(req.body);
    if (!f.title) return res.status(400).json({ message: 'Meeting title is required' });
    const [r] = await db.query(
      `INSERT INTO ceo_tracker_meetings (user_id, title, category, meeting_date, start_time, duration_minutes, participants,
         summary, decisions, decision_type, follow_ups, pending_items, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.user.id, f.title, f.category, f.date, f.start_time, f.duration_minutes, f.participants, f.summary,
        f.decisions, f.decision_type, f.follow_ups, f.pending_items, f.status]);
    res.status(201).json({ id: r.insertId });
  } catch (err) { fail(res, err, 'create meeting'); }
};

exports.updateMeeting = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [[m]] = await db.query('SELECT id FROM ceo_tracker_meetings WHERE id = ? AND user_id = ? AND deleted = 0', [id, req.user.id]);
    if (!m) return res.status(404).json({ message: 'Meeting not found' });
    const f = meetingFields(req.body);
    if (!f.title) return res.status(400).json({ message: 'Meeting title is required' });
    await db.query(
      `UPDATE ceo_tracker_meetings SET title=?, category=?, meeting_date=?, start_time=?, duration_minutes=?, participants=?,
         summary=?, decisions=?, decision_type=?, follow_ups=?, pending_items=?, status=? WHERE id=? AND user_id=?`,
      [f.title, f.category, f.date, f.start_time, f.duration_minutes, f.participants, f.summary, f.decisions,
        f.decision_type, f.follow_ups, f.pending_items, f.status, id, req.user.id]);
    res.json({ success: true });
  } catch (err) { fail(res, err, 'update meeting'); }
};

exports.deleteMeeting = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const [r] = await db.query('UPDATE ceo_tracker_meetings SET deleted = 1 WHERE id = ? AND user_id = ? AND deleted = 0', [id, req.user.id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Meeting not found' });
    res.json({ success: true });
  } catch (err) { fail(res, err, 'delete meeting'); }
};

// ── Analytics / History ─────────────────────────────────────────────────────
// GET /analytics?month=YYYY-MM
exports.analytics = async (req, res) => {
  try {
    const month = MONTH_RE.test(req.query.month || '') ? req.query.month : todayIST().slice(0, 7);
    const start = `${month}-01`;
    const data = await collectRange(req.user.id, start, monthEnd(start));
    const { tasks, meetings, ...rest } = data;
    res.json({
      month, ...rest,
      summary: buildSummary(data),
      decisions: data.decisionMeetings.map((m) => ({
        id: m.id, date: m.meeting_date, title: m.title, category: m.category,
        decision_type: m.decision_type, decisions: m.decisions, follow_ups: m.follow_ups, pending_items: m.pending_items,
      })),
      follow_up_items: meetings
        .filter((m) => m.status !== 'Cancelled' && ((m.follow_ups && m.follow_ups.trim()) || (m.pending_items && m.pending_items.trim())))
        .map((m) => ({ id: m.id, date: m.meeting_date, title: m.title, follow_ups: m.follow_ups, pending_items: m.pending_items })),
      completed_priority: tasks.filter((t) => t.is_priority && t.is_completed)
        .map((t) => ({ id: t.id, date: t.task_date, title: t.title, source: t.source })),
      open_reminders: data.reminders.filter((r) => r.is_open),
    });
  } catch (err) { fail(res, err, 'analytics'); }
};

// GET /history?q=&month=&status=
exports.history = async (req, res) => {
  try {
    const q = str(req.query.q, 100);
    const params = [req.user.id]; let where = 'user_id = ? AND deleted = 0';
    if (MONTH_RE.test(req.query.month || '')) {
      where += ' AND task_date BETWEEN ? AND ?';
      params.push(`${req.query.month}-01`, monthEnd(`${req.query.month}-01`));
    }
    if (req.query.status === 'completed') where += ' AND is_completed = 1';
    if (req.query.status === 'pending') where += ' AND is_completed = 0';
    if (q) { where += ' AND (title LIKE ? OR description LIKE ? OR comment LIKE ?)'; params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const [tasks] = await db.query(`SELECT * FROM ceo_tracker_tasks WHERE ${where} ORDER BY task_date DESC, id DESC LIMIT 300`, params);

    const mp = [req.user.id]; let mw = 'user_id = ? AND deleted = 0';
    if (MONTH_RE.test(req.query.month || '')) {
      mw += ' AND meeting_date BETWEEN ? AND ?';
      mp.push(`${req.query.month}-01`, monthEnd(`${req.query.month}-01`));
    }
    if (q) {
      mw += ' AND (title LIKE ? OR participants LIKE ? OR summary LIKE ? OR decisions LIKE ?)';
      mp.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const [meetings] = await db.query(`SELECT *, 'tracker' AS source FROM ceo_tracker_meetings WHERE ${mw} ORDER BY meeting_date DESC, id DESC LIMIT 300`, mp);

    // Same filters applied to the merged CRM records
    const crmOpts = { q: q || undefined };
    if (MONTH_RE.test(req.query.month || '')) {
      crmOpts.start = `${req.query.month}-01`; crmOpts.end = monthEnd(crmOpts.start);
    } else if (!q) {
      crmOpts.start = addDays(todayIST(), -90); crmOpts.end = todayIST(); // keep the unfiltered list reasonable
    }
    const crm = await fetchCrm(req.user.id, crmOpts);
    let crmTasks = crm.tasks;
    if (req.query.status === 'completed') crmTasks = crmTasks.filter((t) => t.is_completed);
    if (req.query.status === 'pending') crmTasks = crmTasks.filter((t) => !t.is_completed);
    const desc = (k) => (a, b) => String(b[k]).localeCompare(String(a[k]));
    res.json({
      tasks: [...tasks.map((t) => ({ ...t, source: 'tracker' })), ...crmTasks].sort(desc('task_date')),
      meetings: [...meetings, ...crm.meetings].sort(desc('meeting_date')),
    });
  } catch (err) { fail(res, err, 'history'); }
};

// ── AI report ───────────────────────────────────────────────────────────────
function aiRange(period, date) {
  if (period === 'daily') return [date, date];
  if (period === 'weekly') { const s = weekStart(date); return [s, addDays(s, 6)]; }
  return [monthStart(date), monthEnd(date)];
}

const clip = (s, n = 400) => (s ? String(s).slice(0, n) : '');

function buildFacts(data, period) {
  const t = data.taskStats;
  return {
    period,
    range: data.range,
    task_stats: t,
    mandatory_stats: data.mandatoryStats,
    mandatory_items: data.mandatory,
    mandatory_missed_periods: data.missedMandatory.slice(0, 60),
    meeting_stats: data.meetingStats,
    daily_trend: data.dailyTrend,
    weekly_trend: data.weeklyTrend,
    frequently_pending_titles: data.frequentlyMissed,
    carried_forward_still_pending: data.repeatedPending.slice(0, 40),
    reminder_stats: data.reminderStats,
    ceo_reminders_to_heads: data.reminders.slice(0, 60).map((r) => ({
      title: r.title, type: r.type, priority: r.priority, recipient: r.recipient, team: r.team,
      due_at: r.due_at, status: r.status, overdue: !!r.is_overdue,
    })),
    tasks: data.tasks.slice(0, 300).map((x) => ({
      source: x.source === 'tracker' ? 'CEO Tracker' : 'CRM Tasks module',
      date: x.task_date, title: x.title, description: clip(x.description, 200), comment: clip(x.comment, 300),
      high_priority: !!x.is_priority, completed: !!x.is_completed, completed_at: x.completed_at,
      carried_from_earlier_task: !!x.carried_from_id, carried_forward_to: x.carried_forward_to,
    })),
    meetings: data.meetings.slice(0, 120).map((m) => ({
      source: m.source === 'tracker' ? 'CEO Tracker' : (m.source === 'sales_meeting' ? 'CRM Revenue Meetings' : 'CRM Meetings module'),
      date: m.meeting_date, title: m.title, category: m.category, status: m.status, minutes: m.duration_minutes,
      participants: clip(m.participants, 200), summary: clip(m.summary), decisions: clip(m.decisions),
      decision_type: m.decision_type, follow_ups: clip(m.follow_ups), pending_items: clip(m.pending_items),
    })),
  };
}

const SECTION_KEYS = [
  ['overall_productivity', 'Overall productivity and consistency'],
  ['daily_task_analysis', 'Daily task completion analysis'],
  ['meeting_activity_analysis', 'Meeting and business activity analysis'],
  ['decision_activity', 'Strategic and financial decision activity'],
  ['recurring_missed', 'Recurring responsibilities missed'],
  ['accomplishments', 'Important accomplishments'],
  ['pending_commitments', 'Pending commitments and follow-ups'],
  ['improvement_areas', 'Areas requiring improvement'],
  ['recommendations', 'Recommendations for the next period'],
];

function parseAiJson(text) {
  const cleaned = String(text).replace(/```json|```/gi, '').trim();
  const first = cleaned.indexOf('{'); const last = cleaned.lastIndexOf('}');
  if (first === -1 || last === -1) throw new Error('AI returned no JSON');
  return JSON.parse(cleaned.slice(first, last + 1));
}

// POST /ai-report { period: daily|weekly|monthly, date }
exports.generateAiReport = async (req, res) => {
  try {
    const period = ['daily', 'weekly', 'monthly'].includes(req.body.period) ? req.body.period : 'monthly';
    const date = validDate(req.body.date) ? req.body.date : todayIST();
    const [start, end] = aiRange(period, date);
    const data = await collectRange(req.user.id, start, end);
    const facts = buildFacts(data, period);

    if (!data.taskStats.total && !data.meetingStats.total && !data.mandatoryStats.completed && !data.reminderStats.total) {
      return res.status(400).json({ message: 'No records saved in this period. Add tasks or meetings first.' });
    }

    const prompt = `You are an executive performance analyst writing a ${period} CEO Performance Report.
Use ONLY the JSON records below. They are the CEO's actual saved records from the CRM.

STRICT RULES:
- Never invent tasks, meetings, decisions, achievements, names, numbers or dates that are not in the records.
- Every item in "facts" must be directly supported by the records (quote numbers/titles exactly).
- Put your own interpretation only in "observations". Keep observations short and say "appears" or "suggests" where it is an inference.
- If the records do not contain enough information for a section, say so in "facts" (for example "No decisions were recorded in this period.").
- Do not praise or criticise beyond what the numbers show. Be plain and concise.
- Use the CEO's comments as context only. Do not treat comments as proof of outcomes.
- Each task/meeting has a "source": entries typed into the CEO Tracker, or records merged from CRM modules (Tasks, Revenue Meetings, Meetings). "ceo_reminders_to_heads" are reminders the CEO sent to Department Heads; use them for pending commitments and follow-ups.

Return ONLY valid JSON with exactly these keys. Each value is {"facts": [string], "observations": [string]}:
${SECTION_KEYS.map(([k, label]) => `- "${k}": ${label}`).join('\n')}
For "recommendations", "facts" must be [] and "observations" holds the recommendations (each one tied to a recorded fact).
Also include "headline": one plain sentence summarising the period, using only recorded numbers.

RECORDS:
${JSON.stringify(facts)}`;

    let parsed;
    try {
      parsed = parseAiJson(await generateWithGemini(prompt));
    } catch (aiErr) {
      console.error('CEO Tracker AI error:', aiErr.message);
      return res.status(502).json({ message: 'AI could not generate the report. Please try again.' });
    }

    const report = { headline: String(parsed.headline || ''), sections: [] };
    SECTION_KEYS.forEach(([key, label]) => {
      const s = parsed[key] || {};
      const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x)).slice(0, 15) : []);
      report.sections.push({ key, label, facts: arr(s.facts), observations: arr(s.observations) });
    });

    const factsForStore = { task_stats: facts.task_stats, mandatory_stats: facts.mandatory_stats, meeting_stats: facts.meeting_stats };
    const [r] = await db.query(
      'INSERT INTO ceo_tracker_ai_reports (user_id, period_type, period_start, period_end, report_json, facts_json) VALUES (?,?,?,?,?,?)',
      [req.user.id, period, start, end, JSON.stringify(report), JSON.stringify(factsForStore)]);
    res.json({ id: r.insertId, period_type: period, period_start: start, period_end: end, report, facts: factsForStore });
  } catch (err) { fail(res, err, 'AI report'); }
};

exports.listAiReports = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, period_type, period_start, period_end, created_at FROM ceo_tracker_ai_reports
        WHERE user_id = ? ORDER BY id DESC LIMIT 100`, [req.user.id]);
    res.json(rows);
  } catch (err) { fail(res, err, 'list AI reports'); }
};

exports.getAiReport = async (req, res) => {
  try {
    const [[row]] = await db.query('SELECT * FROM ceo_tracker_ai_reports WHERE id = ? AND user_id = ?',
      [parseInt(req.params.id, 10), req.user.id]);
    if (!row) return res.status(404).json({ message: 'Report not found' });
    res.json({
      id: row.id, period_type: row.period_type, period_start: row.period_start, period_end: row.period_end,
      created_at: row.created_at, report: JSON.parse(row.report_json), facts: JSON.parse(row.facts_json || '{}'),
    });
  } catch (err) { fail(res, err, 'get AI report'); }
};
