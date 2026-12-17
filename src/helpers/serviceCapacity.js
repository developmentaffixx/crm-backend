const db = require('../config/db');
const { emitEvent } = require('../config/socket');
const { listFounders } = require('./founders');
const { todayIST, addDaysYMD } = require('./salesMeetingAlerts');
const { DEFAULT_SETTINGS } = require('../config/ensureServiceCapacity');

/**
 * Service Capacity Monitoring — the engine.
 *
 *   counting      → what is genuinely active per service (count + recurring revenue / project value)
 *   detection     → current shortfall + forecast shortfall (exits already on the calendar)
 *   urgency       → Very High / High / Medium / Normal and the pipeline deadline
 *   requirements  → exactly one open requirement per service + kind, created / updated / resolved here
 *   alerts        → initial, reminder, deadline, overdue + escalation (stored = full history)
 *
 * Engagements come from `client_plans` (Clients → client → Plans). A client is counted once
 * per service. Leads / proposals are never in client_plans, so they are never counted.
 */

// ─── Constants ───────────────────────────────────────────────────────────────

const STAGES = [
  { key: 'requirement_generated',  label: 'Requirement Generated' },
  { key: 'sales_head_notified',    label: 'Sales Head Notified' },
  { key: 'assigned',               label: 'Assigned to Sales Executive' },
  { key: 'lead_research',          label: 'Lead Research in Progress' },
  { key: 'prospect_engagement',    label: 'Prospect Engagement in Progress' },
  { key: 'qualified_opportunity',  label: 'Qualified Opportunity' },
  { key: 'meeting_scheduled',      label: 'Meeting Scheduled' },
  { key: 'proposal_submitted',     label: 'Proposal Submitted' },
  { key: 'negotiation',            label: 'Negotiation' },
  { key: 'client_won',             label: 'Client Won' },
  { key: 'replacement_confirmed',  label: 'Replacement Confirmed' },
  { key: 'requirement_closed',     label: 'Requirement Closed' },
];
const STAGE_INDEX = Object.fromEntries(STAGES.map((s, i) => [s.key, i]));
// Reaching this stage means the replacement opportunity is in the pipeline (the deadline target)
const PIPELINE_STAGE = STAGE_INDEX.qualified_opportunity;

const URGENCY_ORDER = ['very_high', 'high', 'medium', 'normal'];
const URGENCY_LABEL = { very_high: 'Very High', high: 'High', medium: 'Medium', normal: 'Normal' };

// Event types that announce a future exit (these drive forecasts)
const EXIT_EVENT_TYPES = ['cancellation_request', 'non_renewal', 'discontinuation', 'completion'];

const FAR_FUTURE = '9999-12-31';

// ─── Settings ────────────────────────────────────────────────────────────────

async function getSettings() {
  const merged = { ...DEFAULT_SETTINGS };
  try {
    const [rows] = await db.query('SELECT setting_key, setting_value FROM capacity_settings');
    rows.forEach((r) => { merged[r.setting_key] = r.setting_value; });
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
  }
  const S = { ...merged };
  Object.keys(DEFAULT_SETTINGS).forEach((k) => {
    if (!/_role$/.test(k) && k !== 'enabled') S[k] = Number(merged[k]);
  });
  S.enabled = String(merged.enabled) === '1';
  return S;
}

const daysForUrgency = (S, urgency) => S[`days_${urgency}`];

// ─── Small utilities ─────────────────────────────────────────────────────────

const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const money = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const diffDays = (a, b) => Math.round((new Date(`${a}T00:00:00Z`) - new Date(`${b}T00:00:00Z`)) / 86400000);
const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
const uniq = (arr) => [...new Set((arr || []).filter(Boolean).map(Number))];

// Plan end date used everywhere: the earlier of the plan's own end_date and any recorded exit event.
const EFFECTIVE_END_SQL = `LEAST(
  COALESCE(cp.end_date, DATE('${FAR_FUTURE}')),
  COALESCE((SELECT MIN(ee.effective_date) FROM engagement_events ee
             WHERE ee.client_plan_id = cp.id AND ee.is_active = 1
               AND ee.event_type IN (${EXIT_EVENT_TYPES.map((t) => `'${t}'`).join(',')})
               AND ee.effective_date IS NOT NULL), DATE('${FAR_FUTURE}')))`;

// ─── 1. Counting ─────────────────────────────────────────────────────────────

/**
 * Active engagements per service on a given date.
 *   clients  – distinct clients (a client is counted once per service)
 *   projects – active project/plan rows
 *   mrr      – recurring revenue, normalised to per-month (monthly / quarterly / half-yearly / yearly plans)
 *   amount   – one-time (project) value
 * Counted: status 'active', started, not past its end date or a recorded exit, client not deleted.
 * Not counted: leads, proposals, completed / expired / cancelled / upgraded plans.
 */
async function getMetrics(asOf = todayIST()) {
  const [rows] = await db.query(
    `SELECT service_id,
            COUNT(*)                 AS clients,
            SUM(plan_rows)           AS projects,
            SUM(mrr_value)           AS mrr,
            SUM(amount_value)        AS amount
       FROM (
         SELECT cp.service_id, cp.client_id,
                COUNT(*) AS plan_rows,
                MAX(CASE p.duration
                      WHEN 'monthly'     THEN cp.amount
                      WHEN 'quarterly'   THEN cp.amount / 3
                      WHEN 'half_yearly' THEN cp.amount / 6
                      WHEN 'yearly'      THEN cp.amount / 12
                      ELSE 0 END)    AS mrr_value,
                SUM(cp.amount)       AS amount_value
           FROM client_plans cp
           JOIN plans p ON p.id = cp.plan_id
           JOIN leads l ON l.id = cp.client_id AND l.deleted = 0
          WHERE cp.status = 'active'
            AND cp.start_date <= ?
            AND ${EFFECTIVE_END_SQL} >= ?
          GROUP BY cp.service_id, cp.client_id
       ) t
      GROUP BY service_id`,
    [asOf, asOf]
  );
  const map = {};
  rows.forEach((r) => {
    map[r.service_id] = {
      clients: Number(r.clients) || 0,
      projects: Number(r.projects) || 0,
      mrr: Number(r.mrr) || 0,
      amount: Number(r.amount) || 0,
    };
  });
  return map;
}

/** Count + value for one service according to its type. */
function activeFor(target, m = {}) {
  if (target.service_type === 'recurring') {
    return { count: m.clients || 0, value: m.mrr || 0 };
  }
  return { count: m.projects || 0, value: m.amount || 0 };
}

function targetFor(target) {
  return target.service_type === 'recurring'
    ? { count: Number(target.target_clients) || 0, value: Number(target.target_mrr) || 0 }
    : { count: Number(target.target_projects) || 0, value: Number(target.target_project_value) || 0 };
}

/** Count and value are checked independently (a met count never hides a value gap). */
function shortfallOf(target, m) {
  const want = targetFor(target);
  const have = activeFor(target, m);
  return {
    want, have,
    countShort: Math.max(0, want.count - have.count),
    valueShort: Math.max(0, Math.round((want.value - have.value) * 100) / 100),
  };
}

async function getMonitoredTargets() {
  const today = todayIST();
  const [rows] = await db.query(
    `SELECT st.*, s.name AS service_name
       FROM service_targets st
       JOIN services s ON s.id = st.service_id AND s.is_active = 1 AND s.deleted = 0
      WHERE st.status = 'active' AND st.effective_date <= ?
      ORDER BY s.name`,
    [today]
  );
  return rows;
}

// ─── 2. Pipeline coverage, recent losses, related records ────────────────────

/** Qualified opportunities already in the pipeline for this service (leads at Qualified or later, not Won/Lost). */
async function pipelineCount(serviceName) {
  const like = `%${escapeLike(serviceName)}%`;
  const stages = ['Qualified', 'Meeting', 'Proposal', 'Negotiation'];
  try {
    const [r] = await db.query(
      `SELECT COUNT(*) AS n FROM leads l
        WHERE l.deleted = 0 AND l.lead_stage IN (?)
          AND (l.service_required LIKE ? OR l.interested_services LIKE ?)`,
      [stages, like, like]
    );
    return Number(r[0].n) || 0;
  } catch (err) {
    // interested_services may not exist on very old databases
    const [r] = await db.query(
      `SELECT COUNT(*) AS n FROM leads l
        WHERE l.deleted = 0 AND l.lead_stage IN (?) AND l.service_required LIKE ?`,
      [stages, like]
    );
    return Number(r[0].n) || 0;
  }
}

/** Engagements cancelled in the last N days: how many and how much value. */
async function recentLosses(serviceId, days) {
  const [r] = await db.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(cp.amount), 0) AS v
       FROM client_plans cp
      WHERE cp.service_id = ? AND cp.status = 'cancelled'
        AND cp.updated_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [serviceId, days]
  );
  return { count: Number(r[0].n) || 0, value: Number(r[0].v) || 0 };
}

/** Plans (with client names) that explain a requirement: recent cancellations, or the plans ending on a date. */
async function relatedRecords(serviceId, { endingOn = null } = {}) {
  if (endingOn) {
    const [rows] = await db.query(
      `SELECT cp.id, cp.amount, l.business_name, l.name, ${EFFECTIVE_END_SQL} AS eff_end
         FROM client_plans cp JOIN leads l ON l.id = cp.client_id
        WHERE cp.service_id = ? AND cp.status = 'active'
          AND ${EFFECTIVE_END_SQL} = ?
        LIMIT 8`,
      [serviceId, endingOn]
    );
    return {
      ids: rows.map((r) => r.id).join(','),
      info: rows.map((r) => `${r.business_name || r.name} (${money(r.amount)}) ends ${ymd(r.eff_end)}`).join('; '),
    };
  }
  const [rows] = await db.query(
    `SELECT cp.id, cp.amount, cp.status, l.business_name, l.name, DATE(cp.updated_at) AS d
       FROM client_plans cp JOIN leads l ON l.id = cp.client_id
      WHERE cp.service_id = ? AND cp.status IN ('cancelled','expired')
        AND cp.updated_at >= DATE_SUB(NOW(), INTERVAL 45 DAY)
      ORDER BY cp.updated_at DESC LIMIT 8`,
    [serviceId]
  );
  return {
    ids: rows.map((r) => r.id).join(','),
    info: rows.map((r) => `${r.business_name || r.name} (${money(r.amount)}) ${r.status} ${ymd(r.d)}`).join('; '),
  };
}

// ─── 3. Urgency ──────────────────────────────────────────────────────────────

const bump = (level, steps = 1) => URGENCY_ORDER[Math.max(0, URGENCY_ORDER.indexOf(level) - steps)];

/**
 * Pure function: decide urgency from the numbers. Every threshold is a setting.
 * Considers: engagements lost, value lost, revenue exposure, size of the gap vs the target,
 * how soon a forecast exit lands, and whether the qualified pipeline already covers it.
 */
function classifyUrgency({ kind, targetCount, targetValue, countShort, valueShort, lost, covered, daysToExit }, S) {
  const countRatio = targetCount > 0 ? (countShort / targetCount) * 100 : 0;
  const valueRatio = targetValue > 0 ? (valueShort / targetValue) * 100 : 0;
  const ratio = Math.max(countRatio, valueRatio);
  const exposure = Math.max(valueShort, lost.value);

  if (kind === 'current') {
    if (countShort >= S.very_high_shortfall) return { level: 'very_high', reason: `${countShort} short of target (critical shortage)` };
    if (ratio >= S.critical_ratio) return { level: 'very_high', reason: `${Math.round(ratio)}% of target missing (critical shortage)` };
    if (exposure >= S.very_high_value) return { level: 'very_high', reason: `High-value exposure ${money(exposure)}` };
    if (lost.count >= S.multi_loss_count) return { level: 'very_high', reason: `${lost.count} engagements lost in ${S.multi_loss_days} days` };
    if (countShort <= 1 && ratio < S.moderate_ratio && exposure < S.high_value) {
      return { level: 'medium', reason: 'Moderate shortfall' };
    }
    return { level: 'high', reason: 'Below mandatory target' };
  }

  // forecast
  let level = 'normal';
  let reason = 'Planned replacement for a confirmed exit';
  if (!covered && daysToExit <= S.forecast_high_days) { level = 'high'; reason = `Exit in ${daysToExit} day(s), pipeline not covering`; }
  else if (!covered && daysToExit <= S.forecast_medium_days) { level = 'medium'; reason = `Exit in ${daysToExit} day(s), pipeline not covering`; }
  if (exposure >= S.very_high_value && level !== 'normal') { level = bump(level); reason += `; high-value exposure ${money(exposure)}`; }
  return { level, reason };
}

// ─── 4. Notifications ────────────────────────────────────────────────────────

async function usersByRole(roleName) {
  if (!roleName) return [];
  const [rows] = await db.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.deleted = 0 AND u.is_active = 1 AND LOWER(TRIM(r.name)) = LOWER(TRIM(?))`,
    [roleName]
  );
  return rows.map((r) => r.id);
}

async function adminUserIds() {
  const [rows] = await db.query('SELECT id FROM users WHERE is_admin = 1 AND deleted = 0 AND is_active = 1');
  return rows.map((r) => r.id);
}

/** Sales Head(s): users in the configured role; falls back to Admins when that role has no users. */
async function getSalesHeadIds(S) {
  const heads = await usersByRole(S.sales_head_role);
  return heads.length ? heads : adminUserIds();
}

async function getFounderIds() {
  try { return (await listFounders()).map((f) => f.id); } catch { return []; }
}

/**
 * Store one alert per (requirement, user, type, dedupe_key) and push a live pop-up.
 * The stored rows are the complete notification / escalation history.
 */
async function notify(req, type, userIds, { title, message, severity = 'medium', dedupeKey = '' }) {
  const link = `/revenue/service-replacements?req=${req.id}`;
  let sent = 0;
  for (const uid of uniq(userIds)) {
    const [r] = await db.query(
      `INSERT IGNORE INTO requirement_notifications
         (requirement_id, user_id, type, severity, title, message, link, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.id, uid, type, severity, title, message || null, link, dedupeKey]
    );
    if (r.affectedRows > 0) {
      sent += 1;
      emitEvent('service-capacity:alert', { kind: type, severity, title, message, requirement_id: req.id, link }, `user:${uid}`);
    }
  }
  return sent;
}

const severityOf = (urgency) => (urgency === 'very_high' || urgency === 'high' ? 'high' : urgency === 'medium' ? 'medium' : 'low');

function describe(req) {
  const unit = req.service_type === 'recurring' ? 'client' : 'project';
  const need = `${req.required_count} ${unit}${req.required_count === 1 ? '' : 's'}`;
  return `${req.service_name}: ${need} needed`;
}

// ─── 5. Requirement lifecycle ────────────────────────────────────────────────

async function logStage(requirementId, from, to, userId = null, note = null) {
  await db.query(
    'INSERT INTO requirement_stage_log (requirement_id, from_stage, to_stage, changed_by, note) VALUES (?, ?, ?, ?, ?)',
    [requirementId, from, to, userId, note]
  );
}

async function getOpen(serviceId, kind) {
  const [rows] = await db.query(
    "SELECT * FROM service_replacement_requirements WHERE service_id = ? AND kind = ? AND status IN ('open','overdue') LIMIT 1",
    [serviceId, kind]
  );
  return rows[0] || null;
}

async function reload(id) {
  const [rows] = await db.query('SELECT * FROM service_replacement_requirements WHERE id = ?', [id]);
  return rows[0];
}

/** How many replacements are needed: by count, else by value ÷ minimum replacement value. */
function requiredCount(countShort, valueShort, minReplacement) {
  if (countShort > 0) return countShort;
  if (valueShort > 0 && minReplacement > 0) return Math.max(1, Math.ceil(valueShort / minReplacement));
  return 1;
}

function minExpectedValue(target, required, valueShort) {
  const floor = Number(target.min_replacement_value) || 0;
  const share = required > 0 ? Math.ceil(valueShort / required) : 0;
  return Math.max(floor, share);
}

/**
 * Build / refresh the requirement for one service + kind.
 * `calc` carries the numbers; `forecastDate` is the first day the service is short (forecast only).
 */
async function upsertRequirement(S, target, kind, calc, heads, founders) {
  const { countShort, valueShort, have, want, forecastDate, relatedIds, relatedInfo, lost, pipeline } = calc;
  const required = requiredCount(countShort, valueShort, Number(target.min_replacement_value) || 0);
  const covered = pipeline >= required;
  const today = todayIST();
  const daysToExit = forecastDate ? Math.max(0, diffDays(forecastDate, today)) : 0;

  const { level, reason } = classifyUrgency({
    kind, targetCount: want.count, targetValue: want.value, countShort, valueShort, lost, covered, daysToExit,
  }, S);

  let deadline = addDaysYMD(today, daysForUrgency(S, level));
  if (kind === 'forecast' && forecastDate) deadline = forecastDate < deadline ? (forecastDate < today ? today : forecastDate) : deadline;

  const values = {
    target_count: want.count, active_count: have.count, shortfall_count: countShort,
    target_value: want.value, active_value: have.value, value_gap: valueShort,
    required_count: required, min_replacement_value: minExpectedValue(target, required, valueShort),
    pipeline_count: pipeline, pipeline_covered: covered ? 1 : 0,
    related_plan_ids: (relatedIds || '').slice(0, 255) || null, related_info: relatedInfo || null,
    forecast_date: kind === 'forecast' ? forecastDate : null,
  };

  let existing = await getOpen(target.service_id, kind);

  // A forecast that has now arrived becomes the current requirement: same record, progress kept, no duplicate.
  if (!existing && kind === 'current') {
    const forecast = await getOpen(target.service_id, 'forecast');
    if (forecast) {
      await db.query(
        "UPDATE service_replacement_requirements SET kind = 'current', forecast_date = NULL WHERE id = ? AND status IN ('open','overdue')",
        [forecast.id]
      ).catch(() => {});
      existing = await getOpen(target.service_id, 'current');
      if (existing) await logStage(existing.id, existing.stage, existing.stage, null, 'Forecasted shortfall is now a current shortfall');
    }
  }

  if (existing) {
    const cols = Object.keys(values);
    const sets = cols.map((c) => `${c} = ?`);
    const params = cols.map((c) => values[c]);
    // Urgency only ever goes up on its own; it is never relaxed automatically.
    if (URGENCY_ORDER.indexOf(level) < URGENCY_ORDER.indexOf(existing.urgency)) {
      const newDeadline = addDaysYMD(today, daysForUrgency(S, level));
      sets.push('urgency = ?', 'urgency_reason = ?');
      params.push(level, reason);
      if (newDeadline < ymd(existing.deadline_date)) { sets.push('deadline_date = ?'); params.push(newDeadline); }
    }
    params.push(existing.id);
    await db.query(`UPDATE service_replacement_requirements SET ${sets.join(', ')} WHERE id = ?`, params);
    const fresh = await reload(existing.id);
    if (fresh.urgency !== existing.urgency) {
      await notify(fresh, 'escalation', heads, {
        title: `Urgency raised to ${URGENCY_LABEL[fresh.urgency]}: ${describe(fresh)}`,
        message: reason, severity: severityOf(fresh.urgency), dedupeKey: `urg-${fresh.urgency}`,
      });
    }
    return fresh;
  }

  // New requirement
  let insertId;
  try {
    const [r] = await db.query(
      `INSERT INTO service_replacement_requirements
         (service_id, service_name, service_type, kind, target_count, active_count, shortfall_count,
          target_value, active_value, value_gap, required_count, min_replacement_value,
          urgency, urgency_reason, deadline_date, forecast_date, stage, status, open_flag,
          sales_head_id, pipeline_count, pipeline_covered, related_plan_ids, related_info)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sales_head_notified', 'open', 1, ?, ?, ?, ?, ?)`,
      [target.service_id, target.service_name, target.service_type, kind,
        values.target_count, values.active_count, values.shortfall_count,
        values.target_value, values.active_value, values.value_gap, values.required_count, values.min_replacement_value,
        level, reason, deadline, values.forecast_date,
        heads[0] || null, values.pipeline_count, values.pipeline_covered, values.related_plan_ids, values.related_info]
    );
    insertId = r.insertId;
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return null; // another run created it first: duplicate prevented
    throw err;
  }

  const year = new Date().getFullYear();
  await db.query('UPDATE service_replacement_requirements SET req_code = ? WHERE id = ?',
    [`REQ-${year}-${String(insertId).padStart(4, '0')}`, insertId]);
  const created = await reload(insertId);
  await logStage(insertId, null, 'requirement_generated', null, 'Auto-generated by service capacity monitor');
  await logStage(insertId, 'requirement_generated', 'sales_head_notified', null, 'Sales Head notified');

  const isForecast = kind === 'forecast';
  await notify(created, isForecast ? 'forecast' : 'initial', heads, {
    title: isForecast
      ? `Forecast: ${describe(created)} by ${forecastDate}`
      : `Service below target: ${describe(created)}`,
    message: `${URGENCY_LABEL[level]} urgency · pipeline deadline ${deadline}. ${reason}.`,
    severity: severityOf(level), dedupeKey: 'created',
  });
  if (level === 'very_high' && founders.length) {
    await notify(created, 'escalation', founders, {
      title: `Critical: ${describe(created)}`,
      message: `${reason}. Revenue exposure ${money(Math.max(valueShort, lost.value))}.`,
      severity: 'high', dedupeKey: 'critical',
    });
  }
  return created;
}

/** Close a requirement because its condition no longer exists. */
async function resolveRequirement(req, { improved }) {
  const reachedWon = STAGE_INDEX[req.stage] >= STAGE_INDEX.client_won;
  const replaced = req.kind === 'current' ? improved : reachedWon;
  const now = 'NOW()';
  if (replaced) {
    await db.query(
      `UPDATE service_replacement_requirements
          SET status = 'fulfilled', stage = 'replacement_confirmed', resolution = 'replacement',
              open_flag = NULL, fulfilled_at = ${now} WHERE id = ?`, [req.id]);
    await logStage(req.id, req.stage, 'replacement_confirmed', null, 'Target met: active engagement count and value restored');
    const heads = await getSalesHeadIds(await getSettings());
    await notify(req, 'fulfilled', [...heads, req.assigned_to], {
      title: `Replacement confirmed: ${req.service_name}`, message: 'The service is back at its mandatory target.',
      severity: 'low', dedupeKey: 'fulfilled',
    });
  } else {
    const resolution = req.kind === 'forecast' ? 'forecast_cleared' : 'target_changed';
    await db.query(
      `UPDATE service_replacement_requirements
          SET status = 'closed', resolution = ?, open_flag = NULL, closed_at = ${now} WHERE id = ?`,
      [resolution, req.id]);
    await logStage(req.id, req.stage, req.stage, null,
      req.kind === 'forecast' ? 'Forecasted shortfall no longer applies' : 'Shortfall cleared without a new engagement (target or data changed)');
  }
}

// ─── 6. Time-based pass: reminder, deadline, overdue, escalation ─────────────

async function runTimePass(S, heads, founders) {
  const today = todayIST();
  const [open] = await db.query(
    "SELECT * FROM service_replacement_requirements WHERE status IN ('open','overdue')");

  for (const r of open) {
    const stageIdx = STAGE_INDEX[r.stage] ?? 0;
    const deadline = ymd(r.deadline_date);
    const daysLeft = diffDays(deadline, today);
    const progressed = stageIdx >= PIPELINE_STAGE;
    const sev = severityOf(r.urgency);

    // Reminder: as the deadline approaches and there is no pipeline progress yet
    if (!progressed && daysLeft >= 0 && daysLeft <= S.reminder_days) {
      await notify(r, 'reminder', [...heads, r.assigned_to], {
        title: `Reminder: ${describe(r)} ${daysLeft === 0 ? 'today' : `in ${daysLeft} day(s)`}`,
        message: `No qualified opportunity yet. Pipeline deadline ${deadline}.`,
        severity: sev, dedupeKey: today,
      });
    }

    // Deadline reached
    if (daysLeft <= 0 && !r.deadline_notified_at) {
      await db.query('UPDATE service_replacement_requirements SET deadline_notified_at = NOW() WHERE id = ?', [r.id]);
      await notify(r, 'deadline', heads, {
        title: `Pipeline deadline reached: ${describe(r)}`,
        message: progressed ? 'A qualified opportunity is in the pipeline.' : 'No qualified opportunity in the pipeline yet.',
        severity: sev, dedupeKey: 'deadline',
      });
    }

    // Overdue + escalation: deadline passed without a qualified opportunity
    if (daysLeft < 0 && !progressed && r.status === 'open') {
      await db.query("UPDATE service_replacement_requirements SET status = 'overdue', overdue_at = NOW() WHERE id = ? AND status = 'open'", [r.id]);
      await notify(r, 'overdue', heads, {
        title: `OVERDUE: ${describe(r)}`,
        message: `Deadline ${deadline} passed without a qualified opportunity.`,
        severity: 'high', dedupeKey: 'overdue',
      });
    }
    if (daysLeft < 0 && !progressed) {
      if (!r.escalated_at) await db.query('UPDATE service_replacement_requirements SET escalated_at = NOW() WHERE id = ?', [r.id]);
      await notify(r, 'escalation', [...founders, ...heads], {
        title: `Escalation: ${describe(r)} is overdue`,
        message: `${URGENCY_LABEL[r.urgency]} urgency. Deadline ${deadline}, ${Math.abs(daysLeft)} day(s) overdue.`,
        severity: 'high', dedupeKey: 'overdue-escalation',
      });
    }
  }
}

// ─── 7. Main run ─────────────────────────────────────────────────────────────

let running = false;
let queued = null;

async function runCheck() {
  const S = await getSettings();
  if (!S.enabled) return { skipped: 'disabled' };
  if (running) return { skipped: 'already-running' };
  running = true;
  const summary = { services: 0, created: 0, resolved: 0 };
  try {
    const today = todayIST();
    const targets = await getMonitoredTargets();
    summary.services = targets.length;
    const heads = await getSalesHeadIds(S);
    const founders = await getFounderIds();
    const now = await getMetrics(today);

    // Exit dates inside the forecast horizon → candidate dates (the first day after the last active day)
    const horizon = addDaysYMD(today, S.forecast_horizon_days);
    const [exitRows] = await db.query(
      `SELECT DISTINCT DATE_ADD(${EFFECTIVE_END_SQL}, INTERVAL 1 DAY) AS first_gone
         FROM client_plans cp
        WHERE cp.status = 'active'
          AND ${EFFECTIVE_END_SQL} >= ? AND ${EFFECTIVE_END_SQL} < ?
        ORDER BY first_gone`,
      [today, horizon]
    );
    const exitDates = exitRows.map((r) => ymd(r.first_gone)).filter(Boolean);
    const futureMetrics = {};
    for (const d of exitDates) futureMetrics[d] = await getMetrics(d);

    const monitoredIds = new Set(targets.map((t) => t.service_id));

    for (const target of targets) {
      const sid = target.service_id;
      const cur = shortfallOf(target, now[sid]);
      const pipeline = await pipelineCount(target.service_name);

      // ── Current shortfall (count OR value)
      const open = await getOpen(sid, 'current');
      if (cur.countShort > 0 || cur.valueShort > 0) {
        const lost = await recentLosses(sid, S.multi_loss_days);
        const related = await relatedRecords(sid);
        const before = open ? open.id : null;
        const res = await upsertRequirement(S, target, 'current', {
          ...cur, lost, pipeline, relatedIds: related.ids, relatedInfo: related.info,
        }, heads, founders);
        if (res && !before) summary.created += 1;
      } else if (open) {
        await resolveRequirement(open, { improved: improvedSince(open, cur) });
        summary.resolved += 1;
      }

      // ── Forecast shortfall: first exit date where the projected position is worse than today
      let forecastHit = null;
      for (const d of exitDates) {
        const proj = shortfallOf(target, futureMetrics[d][sid]);
        const extraCount = proj.countShort - cur.countShort;
        const extraValue = Math.round((proj.valueShort - cur.valueShort) * 100) / 100;
        if (extraCount > 0 || extraValue > 0) {
          forecastHit = { date: d, proj, extraCount: Math.max(0, extraCount), extraValue: Math.max(0, extraValue) };
          break;
        }
      }
      const openForecast = await getOpen(sid, 'forecast');
      if (forecastHit) {
        const lost = await recentLosses(sid, S.multi_loss_days);
        const lastActive = addDaysYMD(forecastHit.date, -1);
        const related = await relatedRecords(sid, { endingOn: lastActive });
        const before = openForecast ? openForecast.id : null;
        const res = await upsertRequirement(S, target, 'forecast', {
          want: forecastHit.proj.want, have: forecastHit.proj.have,
          countShort: forecastHit.extraCount, valueShort: forecastHit.extraValue,
          forecastDate: forecastHit.date, lost, pipeline, relatedIds: related.ids, relatedInfo: related.info,
        }, heads, founders);
        if (res && !before) summary.created += 1;
      } else if (openForecast) {
        await resolveRequirement(openForecast, { improved: false });
        summary.resolved += 1;
      }
    }

    // Services that are no longer monitored (deactivated / target removed): close what is open, with a note
    const [stillOpen] = await db.query("SELECT * FROM service_replacement_requirements WHERE status IN ('open','overdue')");
    for (const r of stillOpen) {
      if (monitoredIds.has(r.service_id)) continue;
      await db.query(
        "UPDATE service_replacement_requirements SET status = 'closed', resolution = 'service_inactive', open_flag = NULL, closed_at = NOW() WHERE id = ?",
        [r.id]);
      await logStage(r.id, r.stage, r.stage, null, 'Service or target deactivated; requirement closed');
      summary.resolved += 1;
    }

    await runTimePass(S, heads, founders);
    return summary;
  } finally {
    running = false;
  }
}

/** Did active count / value go up compared to what the requirement last saw? */
function improvedSince(req, cur) {
  return cur.have.count > Number(req.active_count) || cur.have.value > Number(req.active_value);
}

/**
 * Run a check shortly after data changes (client plan added / changed), without blocking the request.
 * Calls close together are merged into one run.
 */
function scheduleCheck(delayMs = 3000) {
  if (queued) return;
  queued = setTimeout(async () => {
    queued = null;
    try { await runCheck(); } catch (err) { console.error('[service-capacity] triggered check failed:', err.message); }
  }, delayMs);
}

/** Write one row of client / project history (additions, cancellations, renewals, completions…). */
async function logEngagementEvent({ clientPlanId = null, clientId = null, serviceId = null, type, effectiveDate = null, amount = null, notes = null, userId = null }) {
  try {
    await db.query(
      `INSERT INTO engagement_events (client_plan_id, client_id, service_id, event_type, effective_date, amount, notes, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [clientPlanId, clientId, serviceId, type, effectiveDate, amount, notes, userId]
    );
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') console.error('[service-capacity] logEngagementEvent:', err.message);
  }
}

module.exports = {
  STAGES, STAGE_INDEX, PIPELINE_STAGE, URGENCY_ORDER, URGENCY_LABEL, EXIT_EVENT_TYPES, EFFECTIVE_END_SQL,
  getSettings, getMetrics, getMonitoredTargets, activeFor, targetFor, shortfallOf, pipelineCount,
  classifyUrgency, getSalesHeadIds, getFounderIds, usersByRole, notify, logStage,
  runCheck, scheduleCheck, logEngagementEvent, requiredCount, minExpectedValue, daysForUrgency,
};
