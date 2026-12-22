const db = require('../config/db');
const { getSubmenuAccess } = require('../middleware/auth');
const { todayIST, addDaysYMD } = require('../helpers/salesMeetingAlerts');
const { DEFAULT_SETTINGS } = require('../config/ensureServiceCapacity');
const C = require('../helpers/serviceCapacity');

/**
 * Service Capacity Monitoring — API.
 * Mounted at /api/service-capacity (see routes/serviceCapacity.routes.js).
 */

const OPEN = "('open','overdue')";

// ─── Access ──────────────────────────────────────────────────────────────────
//  admin       – everything, configures targets / rules
//  founder     – CEO role: sees all service health, exposure, overdue (read only)
//  head        – Sales Head: sees all, assigns, moves stages, closes
//  coordinator – sees all, updates stages
//  finance     – sees all values / gaps (read only)
//  member      – Sales Executive: only requirements assigned to them, can update their stage
async function resolveAccess(user) {
  const S = await C.getSettings();
  const base = { S, level: 'member', all: false, configure: false, assign: false, stage: false, close: false, run: false, blocked: false };
  if (user.is_admin) {
    return { ...base, level: 'admin', all: true, configure: true, assign: true, stage: true, close: true, run: true };
  }
  // Settings → Roles & Permissions → Sales → "Service Replacements" switch (role, or per-user override)
  if ((await getSubmenuAccess(user.id, 'revenue', 'service_replacements')) < 1) {
    return { ...base, blocked: true };
  }
  const [[row]] = await db.query(
    'SELECT LOWER(TRIM(r.name)) AS role FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ?', [user.id]);
  const role = row?.role || '';
  const is = (name) => role && role === String(name || '').trim().toLowerCase();

  if (is(S.sales_head_role) || (await getSubmenuAccess(user.id, 'dashboard', 'dashboard_sales')) >= 2) {
    return { ...base, level: 'head', all: true, assign: true, stage: true, close: true, run: true };
  }
  const founders = await C.getFounderIds();
  if (founders.includes(user.id)) return { ...base, level: 'founder', all: true };
  if (is(S.coordinator_role)) return { ...base, level: 'coordinator', all: true, stage: true };
  if (is(S.finance_role)) return { ...base, level: 'finance', all: true };
  return { ...base, level: 'member', stage: true };
}

/** Middleware: attaches req.cap. */
exports.attachAccess = async (req, res, next) => {
  try {
    req.cap = await resolveAccess(req.user);
    // Switched off for this user: only /access answers (so the screen can say so); everything else is refused
    if (req.cap.blocked && req.path !== '/access') {
      return res.status(403).json({ message: 'Service Replacements is not enabled for your role' });
    }
    next();
  } catch (err) {
    console.error('service-capacity access error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

const requireCap = (flag) => (req, res, next) =>
  (req.cap && req.cap[flag] ? next() : res.status(403).json({ message: 'Access denied' }));
exports.requireConfigure = requireCap('configure');
exports.requireAssign = requireCap('assign');
exports.requireRun = requireCap('run');

const fail = (res, err, label) => {
  console.error(`service-capacity ${label} error:`, err);
  return res.status(500).json({ message: 'Server error' });
};

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// ─── Shaping ─────────────────────────────────────────────────────────────────

function statusLabel(r) {
  if (r.status === 'overdue') return 'Overdue';
  if (r.status === 'fulfilled') return 'Fulfilled';
  if (r.status === 'closed') return 'Closed';
  const idx = C.STAGE_INDEX[r.stage] ?? 0;
  if (idx >= C.PIPELINE_STAGE) return 'In Pipeline';
  return r.assigned_to ? 'In Progress' : 'Sales Action Required';
}

function shape(r) {
  const today = todayIST();
  const deadline = String(r.deadline_date).slice(0, 10);
  const stage = C.STAGES.find((s) => s.key === r.stage);
  return {
    ...r,
    stage_label: stage ? stage.label : r.stage,
    urgency_label: C.URGENCY_LABEL[r.urgency],
    status_label: statusLabel(r),
    days_left: ['open', 'overdue'].includes(r.status)
      ? Math.round((new Date(`${deadline}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000)
      : null,
  };
}

const REQ_SELECT = `
  SELECT r.*,
         CONCAT(ua.first_name, ' ', ua.last_name) AS assigned_name,
         CONCAT(uh.first_name, ' ', uh.last_name) AS sales_head_name
    FROM service_replacement_requirements r
    LEFT JOIN users ua ON ua.id = r.assigned_to
    LEFT JOIN users uh ON uh.id = r.sales_head_id`;

/** WHERE fragments from the query string (+ member scope). */
function buildFilters(q, cap, userId) {
  const where = [];
  const params = [];
  const statusQ = q.status || 'active';
  if (statusQ === 'active') where.push(`r.status IN ${OPEN}`);
  else if (statusQ === 'done') where.push("r.status IN ('fulfilled','closed')");
  else if (statusQ !== 'all') { where.push('r.status = ?'); params.push(statusQ); }
  if (q.service_id) { where.push('r.service_id = ?'); params.push(Number(q.service_id)); }
  if (q.service_type) { where.push('r.service_type = ?'); params.push(q.service_type); }
  if (q.urgency) { where.push('r.urgency = ?'); params.push(q.urgency); }
  if (q.kind) { where.push('r.kind = ?'); params.push(q.kind); }
  if (q.assigned_to) { where.push('r.assigned_to = ?'); params.push(Number(q.assigned_to)); }
  if (q.generated_from) { where.push('DATE(r.generated_at) >= ?'); params.push(q.generated_from); }
  if (q.generated_to) { where.push('DATE(r.generated_at) <= ?'); params.push(q.generated_to); }
  if (q.deadline_from) { where.push('r.deadline_date >= ?'); params.push(q.deadline_from); }
  if (q.deadline_to) { where.push('r.deadline_date <= ?'); params.push(q.deadline_to); }
  if (!cap.all) { where.push('r.assigned_to = ?'); params.push(userId); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// ─── Live service health ─────────────────────────────────────────────────────

async function buildHealth() {
  const targets = await C.getMonitoredTargets();
  const now = await C.getMetrics(todayIST());
  const [open] = await db.query(`SELECT * FROM service_replacement_requirements WHERE status IN ${OPEN}`);
  const byKey = {};
  open.forEach((r) => { byKey[`${r.service_id}:${r.kind}`] = r; });

  return targets.map((t) => {
    const sf = C.shortfallOf(t, now[t.service_id]);
    const cur = byKey[`${t.service_id}:current`];
    const fc = byKey[`${t.service_id}:forecast`];
    const below = sf.countShort > 0 || sf.valueShort > 0;
    return {
      service_id: t.service_id,
      service_name: t.service_name,
      service_type: t.service_type,
      target_count: sf.want.count,
      active_count: sf.have.count,
      count_short: sf.countShort,
      target_value: sf.want.value,
      active_value: Math.round(sf.have.value * 100) / 100,
      value_gap: sf.valueShort,
      count_met: sf.countShort === 0,
      value_met: sf.valueShort === 0 || sf.want.value === 0,
      min_replacement_value: Number(t.min_replacement_value) || 0,
      health: below ? 'below_target' : fc ? 'forecast_risk' : 'on_target',
      requirement_id: cur?.id || null,
      requirement_code: cur?.req_code || null,
      urgency: cur?.urgency || null,
      forecast_requirement_id: fc?.id || null,
      forecast_date: fc?.forecast_date || null,
      forecast_short: fc?.shortfall_count || 0,
      forecast_value_gap: fc ? Number(fc.value_gap) : 0,
    };
  });
}

// ─── GET /access ─────────────────────────────────────────────────────────────

exports.getAccess = async (req, res) => {
  const { S, ...cap } = req.cap;
  res.json({ ...cap, enabled: S.enabled, stages: C.STAGES });
};

// ─── GET /summary  (dashboard) ───────────────────────────────────────────────

exports.getSummary = async (req, res) => {
  try {
    const cap = req.cap;
    const f = buildFilters({ status: 'active' }, cap, req.user.id);
    const [rows] = await db.query(`${REQ_SELECT} ${f.sql} ORDER BY FIELD(r.urgency,'very_high','high','medium','normal'), r.deadline_date`, f.params);
    const reqs = rows.map(shape);
    const sum = (arr, k) => arr.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const recurring = reqs.filter((r) => r.service_type === 'recurring');
    const project = reqs.filter((r) => r.service_type === 'project');

    const out = {
      enabled: cap.S.enabled,
      level: cap.level,
      replacement_clients_required: sum(recurring, 'required_count'),
      replacement_projects_required: sum(project, 'required_count'),
      recurring_revenue_gap: sum(recurring, 'value_gap'),
      project_value_gap: sum(project, 'value_gap'),
      urgency: {
        very_high: reqs.filter((r) => r.urgency === 'very_high').length,
        high: reqs.filter((r) => r.urgency === 'high').length,
        medium: reqs.filter((r) => r.urgency === 'medium').length,
        normal: reqs.filter((r) => r.urgency === 'normal').length,
      },
      open_total: reqs.length,
      current_total: reqs.filter((r) => r.kind === 'current').length,
      forecast_total: reqs.filter((r) => r.kind === 'forecast').length,
      overdue: reqs.filter((r) => r.status === 'overdue').length,
      covered_by_pipeline: reqs.filter((r) => r.pipeline_covered).length,
      unassigned: reqs.filter((r) => !r.assigned_to).length,
      top: reqs.slice(0, 6),
    };

    if (cap.all) {
      const health = await buildHealth();
      out.services_monitored = health.length;
      out.services_meeting = health.filter((h) => h.health !== 'below_target').length;
      out.services_below = health.filter((h) => h.health === 'below_target').length;
      out.services_forecast_risk = health.filter((h) => h.health === 'forecast_risk').length;
      out.health = health;
      // Commercial exposure = value that would be lost if nothing is replaced
      out.exposure = out.recurring_revenue_gap + out.project_value_gap;
    }
    res.json(out);
  } catch (err) { fail(res, err, 'summary'); }
};

// ─── GET /health ─────────────────────────────────────────────────────────────

exports.getHealth = async (req, res) => {
  try {
    if (!req.cap.all) return res.status(403).json({ message: 'Access denied' });
    res.json(await buildHealth());
  } catch (err) { fail(res, err, 'health'); }
};

// ─── Requirements ────────────────────────────────────────────────────────────

exports.listRequirements = async (req, res) => {
  try {
    const f = buildFilters(req.query, req.cap, req.user.id);
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const [rows] = await db.query(
      `${REQ_SELECT} ${f.sql}
       ORDER BY FIELD(r.status,'overdue','open','fulfilled','closed'),
                FIELD(r.urgency,'very_high','high','medium','normal'), r.deadline_date, r.id DESC
       LIMIT ?`, [...f.params, limit]);
    res.json(rows.map(shape));
  } catch (err) { fail(res, err, 'list'); }
};

async function loadRequirement(req, res) {
  const [rows] = await db.query(`${REQ_SELECT} WHERE r.id = ?`, [req.params.id]);
  if (!rows.length) { res.status(404).json({ message: 'Requirement not found' }); return null; }
  const r = rows[0];
  if (!req.cap.all && r.assigned_to !== req.user.id) { res.status(403).json({ message: 'Access denied' }); return null; }
  return r;
}

exports.getRequirement = async (req, res) => {
  try {
    const r = await loadRequirement(req, res);
    if (!r) return;
    const [stageLog] = await db.query(
      `SELECT l.*, CONCAT(u.first_name, ' ', u.last_name) AS changed_by_name
         FROM requirement_stage_log l LEFT JOIN users u ON u.id = l.changed_by
        WHERE l.requirement_id = ? ORDER BY l.created_at, l.id`, [r.id]);
    let notifications = [];
    if (req.cap.all) {
      [notifications] = await db.query(
        `SELECT n.id, n.type, n.severity, n.title, n.message, n.created_at,
                CONCAT(u.first_name, ' ', u.last_name) AS user_name
           FROM requirement_notifications n LEFT JOIN users u ON u.id = n.user_id
          WHERE n.requirement_id = ? ORDER BY n.created_at DESC, n.id DESC`, [r.id]);
    }
    // Opening a requirement counts as reading its alerts
    await db.query('UPDATE requirement_notifications SET is_read = 1 WHERE requirement_id = ? AND user_id = ?', [r.id, req.user.id]);
    const [events] = await db.query(
      `SELECT e.*, CONCAT(u.first_name, ' ', u.last_name) AS recorded_by_name,
              COALESCE(l.business_name, l.name) AS client_name
         FROM engagement_events e
         LEFT JOIN users u ON u.id = e.recorded_by
         LEFT JOIN leads l ON l.id = e.client_id
        WHERE e.service_id = ? AND e.event_type IN (${C.EXIT_EVENT_TYPES.map(() => '?').join(',')})
        ORDER BY e.created_at DESC LIMIT 10`, [r.service_id, ...C.EXIT_EVENT_TYPES]);
    res.json({ ...shape(r), stage_log: stageLog, notifications, exit_events: events, stages: C.STAGES });
  } catch (err) { fail(res, err, 'detail'); }
};

exports.assignRequirement = async (req, res) => {
  try {
    const r = await loadRequirement(req, res);
    if (!r) return;
    if (!['open', 'overdue'].includes(r.status)) return res.status(400).json({ message: 'Requirement is not open' });
    const assignedTo = Number(req.body.assigned_to);
    const [[u]] = await db.query('SELECT id FROM users WHERE id = ? AND deleted = 0 AND is_active = 1', [assignedTo]);
    if (!u) return res.status(400).json({ message: 'Select a valid user' });

    const sets = ['assigned_to = ?', 'assigned_at = NOW()'];
    const params = [assignedTo];
    if ((C.STAGE_INDEX[r.stage] ?? 0) < C.STAGE_INDEX.assigned) { sets.push("stage = 'assigned'"); }
    params.push(r.id);
    await db.query(`UPDATE service_replacement_requirements SET ${sets.join(', ')} WHERE id = ?`, params);
    if ((C.STAGE_INDEX[r.stage] ?? 0) < C.STAGE_INDEX.assigned) {
      await C.logStage(r.id, r.stage, 'assigned', req.user.id, req.body.note || 'Assigned to Sales Executive');
    } else {
      await C.logStage(r.id, r.stage, r.stage, req.user.id, 'Re-assigned to a different Sales Executive');
    }
    await C.notify(r, 'assignment', [assignedTo], {
      title: `Assigned to you: ${r.service_name}`,
      message: `${C.URGENCY_LABEL[r.urgency]} urgency. Bring a qualified opportunity into the pipeline by ${String(r.deadline_date).slice(0, 10)}.`,
      severity: r.urgency === 'very_high' || r.urgency === 'high' ? 'high' : 'medium',
      dedupeKey: `assign-${assignedTo}-${Date.now()}`,
    });
    const [rows] = await db.query(`${REQ_SELECT} WHERE r.id = ?`, [r.id]);
    res.json(shape(rows[0]));
  } catch (err) { fail(res, err, 'assign'); }
};

// Stages a person can set by hand. Confirmed / Closed are controlled by the system (see below).
const MANUAL_STAGES = ['assigned', 'lead_research', 'prospect_engagement', 'qualified_opportunity',
  'meeting_scheduled', 'proposal_submitted', 'negotiation', 'client_won'];

exports.updateStage = async (req, res) => {
  try {
    const r = await loadRequirement(req, res);
    if (!r) return;
    if (!req.cap.stage) return res.status(403).json({ message: 'Access denied' });
    if (!['open', 'overdue'].includes(r.status)) return res.status(400).json({ message: 'Requirement is not open' });
    const { stage, note } = req.body;
    if (!MANUAL_STAGES.includes(stage)) {
      return res.status(400).json({
        message: 'Replacement Confirmed is set automatically once the active count and value are restored; closing is done from the requirement.',
      });
    }
    if (stage === r.stage) return res.status(400).json({ message: 'Already at this stage' });
    if (stage !== 'assigned' && !r.assigned_to) {
      return res.status(400).json({ message: 'Assign a Sales Executive first' });
    }
    await db.query('UPDATE service_replacement_requirements SET stage = ? WHERE id = ?', [stage, r.id]);
    await C.logStage(r.id, r.stage, stage, req.user.id, note || null);

    if (stage === 'client_won') {
      const S = req.cap.S;
      const heads = await C.getSalesHeadIds(S);
      await C.notify(r, 'progress', heads, {
        title: `Client won: ${r.service_name}`,
        message: 'Requirement stays open until the engagement is active in Clients → Plans with the agreed value.',
        severity: 'low', dedupeKey: `won-${Date.now()}`,
      });
    }
    const [rows] = await db.query(`${REQ_SELECT} WHERE r.id = ?`, [r.id]);
    res.json(shape(rows[0]));
  } catch (err) { fail(res, err, 'stage'); }
};

exports.closeRequirement = async (req, res) => {
  try {
    const r = await loadRequirement(req, res);
    if (!r) return;
    if (!req.cap.close) return res.status(403).json({ message: 'Access denied' });
    const note = (req.body.note || '').trim();

    if (r.status === 'fulfilled') {
      await db.query("UPDATE service_replacement_requirements SET status = 'closed', stage = 'requirement_closed', closed_at = NOW() WHERE id = ?", [r.id]);
      await C.logStage(r.id, r.stage, 'requirement_closed', req.user.id, note || 'Closed after confirmation');
    } else if (['open', 'overdue'].includes(r.status)) {
      // An open requirement is only closed by an admin, with a reason, and keeps that on record.
      if (req.cap.level !== 'admin') return res.status(403).json({ message: 'Only an Admin can close a requirement that is not yet fulfilled' });
      if (!note) return res.status(400).json({ message: 'A reason is required' });
      await db.query(
        "UPDATE service_replacement_requirements SET status = 'closed', resolution = 'manual_close', open_flag = NULL, closed_at = NOW() WHERE id = ?", [r.id]);
      await C.logStage(r.id, r.stage, r.stage, req.user.id, `Closed manually: ${note}`);
    } else {
      return res.status(400).json({ message: 'Requirement is already closed' });
    }
    const [rows] = await db.query(`${REQ_SELECT} WHERE r.id = ?`, [r.id]);
    res.json(shape(rows[0]));
  } catch (err) { fail(res, err, 'close'); }
};

exports.listAssignees = async (_req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name, r.name AS role
         FROM users u LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.deleted = 0 AND u.is_active = 1 AND COALESCE(r.is_executive, 0) = 0
        ORDER BY u.first_name, u.last_name`);
    res.json(rows);
  } catch (err) { fail(res, err, 'assignees'); }
};

// ─── Run now ─────────────────────────────────────────────────────────────────

exports.runNow = async (_req, res) => {
  try {
    res.json(await C.runCheck());
  } catch (err) { fail(res, err, 'run'); }
};

// ─── Targets (admin) ─────────────────────────────────────────────────────────

const TARGET_FIELDS = ['service_type', 'target_clients', 'target_projects', 'target_mrr', 'target_project_value',
  'min_engagement_value', 'min_replacement_value', 'effective_date', 'status'];

exports.listTargets = async (req, res) => {
  try {
    if (!req.cap.all) return res.status(403).json({ message: 'Access denied' });
    const [rows] = await db.query(
      `SELECT s.id AS service_id, s.name AS service_name, s.icon, s.is_active AS service_active, st.id AS target_id,
              st.service_type, st.target_clients, st.target_projects, st.target_mrr, st.target_project_value,
              st.min_engagement_value, st.min_replacement_value, st.effective_date, st.status, st.updated_at
         FROM services s LEFT JOIN service_targets st ON st.service_id = s.id
        WHERE s.deleted = 0 ORDER BY s.name`);
    const now = await C.getMetrics(todayIST());
    res.json(rows.map((r) => {
      const m = now[r.service_id] || {};
      const type = r.service_type || 'recurring';
      const have = C.activeFor({ service_type: type }, m);
      return { ...r, configured: !!r.target_id, current_clients: m.clients || 0, current_projects: m.projects || 0,
        current_mrr: Math.round((m.mrr || 0) * 100) / 100, current_project_value: Math.round((m.amount || 0) * 100) / 100,
        current_count: have.count, current_value: Math.round(have.value * 100) / 100 };
    }));
  } catch (err) { fail(res, err, 'targets'); }
};

exports.saveTarget = async (req, res) => {
  try {
    const serviceId = Number(req.params.serviceId);
    const [[svc]] = await db.query('SELECT id FROM services WHERE id = ? AND deleted = 0', [serviceId]);
    if (!svc) return res.status(404).json({ message: 'Service not found' });

    const b = req.body;
    if (!['recurring', 'project'].includes(b.service_type)) return res.status(400).json({ message: 'Service type must be recurring or project' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.effective_date || ''))) return res.status(400).json({ message: 'Effective date is required' });
    if (!['active', 'inactive'].includes(b.status || 'active')) return res.status(400).json({ message: 'Invalid status' });

    const next = {
      service_type: b.service_type,
      target_clients: Math.floor(num(b.target_clients)),
      target_projects: Math.floor(num(b.target_projects)),
      target_mrr: num(b.target_mrr),
      target_project_value: num(b.target_project_value),
      min_engagement_value: num(b.min_engagement_value),
      min_replacement_value: num(b.min_replacement_value),
      effective_date: String(b.effective_date).slice(0, 10),
      status: b.status || 'active',
    };

    const [[old]] = await db.query('SELECT * FROM service_targets WHERE service_id = ?', [serviceId]);
    if (old) {
      const oldVals = {}; const newVals = {};
      const NUMERIC = ['target_clients', 'target_projects', 'target_mrr', 'target_project_value', 'min_engagement_value', 'min_replacement_value'];
      TARGET_FIELDS.forEach((k) => {
        const o = k === 'effective_date' ? String(old[k]).slice(0, 10) : old[k];
        const changed = NUMERIC.includes(k) ? Number(o) !== Number(next[k]) : String(o) !== String(next[k]);
        if (changed) { oldVals[k] = o; newVals[k] = next[k]; }
      });
      if (Object.keys(newVals).length) {
        await db.query(
          `UPDATE service_targets SET ${TARGET_FIELDS.map((k) => `${k} = ?`).join(', ')}, updated_by = ? WHERE service_id = ?`,
          [...TARGET_FIELDS.map((k) => next[k]), req.user.id, serviceId]);
        await db.query(
          'INSERT INTO service_target_history (service_id, changed_by, action, old_values, new_values) VALUES (?, ?, ?, ?, ?)',
          [serviceId, req.user.id, 'updated', JSON.stringify(oldVals), JSON.stringify(newVals)]);
      }
    } else {
      await db.query(
        `INSERT INTO service_targets (service_id, ${TARGET_FIELDS.join(', ')}, updated_by) VALUES (?, ${TARGET_FIELDS.map(() => '?').join(', ')}, ?)`,
        [serviceId, ...TARGET_FIELDS.map((k) => next[k]), req.user.id]);
      await db.query(
        'INSERT INTO service_target_history (service_id, changed_by, action, old_values, new_values) VALUES (?, ?, ?, ?, ?)',
        [serviceId, req.user.id, 'created', null, JSON.stringify(next)]);
    }
    C.scheduleCheck(1000);
    res.json({ message: 'Target saved' });
  } catch (err) { fail(res, err, 'save-target'); }
};

exports.targetHistory = async (req, res) => {
  try {
    if (!req.cap.all) return res.status(403).json({ message: 'Access denied' });
    const [rows] = await db.query(
      `SELECT h.*, CONCAT(u.first_name, ' ', u.last_name) AS changed_by_name
         FROM service_target_history h LEFT JOIN users u ON u.id = h.changed_by
        WHERE h.service_id = ? ORDER BY h.changed_at DESC, h.id DESC LIMIT 100`, [req.params.serviceId]);
    res.json(rows);
  } catch (err) { fail(res, err, 'target-history'); }
};

// ─── Settings (admin) ────────────────────────────────────────────────────────

exports.getSettings = async (_req, res) => {
  try {
    const S = await C.getSettings();
    res.json({ ...S, enabled: S.enabled ? 1 : 0 });
  } catch (err) { fail(res, err, 'settings'); }
};

exports.saveSettings = async (req, res) => {
  try {
    const before = await C.getSettings();
    const changes = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (req.body[key] === undefined) continue;
      let value = req.body[key];
      if (key === 'enabled') value = value === true || value === 1 || value === '1' ? '1' : '0';
      else if (/_role$/.test(key)) value = String(value).trim().slice(0, 100);
      else {
        value = Number(value);
        if (!Number.isFinite(value) || value < 0) return res.status(400).json({ message: `Invalid value for ${key}` });
        value = String(value);
      }
      await db.query(
        `INSERT INTO capacity_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
        [key, value, req.user.id]);
      const was = key === 'enabled' ? (before.enabled ? '1' : '0') : String(before[key]);
      if (was !== value) changes[key] = { from: was, to: value };
    }
    if (Object.keys(changes).length) {
      await db.query('INSERT INTO audit_logs (user_id, action, entity_type, details) VALUES (?, ?, ?, ?)',
        [req.user.id, 'service_capacity_settings', 'service_capacity', JSON.stringify(changes)]).catch(() => {});
    }
    C.scheduleCheck(1000);
    const S = await C.getSettings();
    res.json({ ...S, enabled: S.enabled ? 1 : 0 });
  } catch (err) { fail(res, err, 'save-settings'); }
};

// ─── Exit events (cancellation request, non-renewal, completion…) ────────────

exports.createEvent = async (req, res) => {
  try {
    const { client_plan_id, event_type, effective_date, notes } = req.body;
    if (!C.EXIT_EVENT_TYPES.includes(event_type)) return res.status(400).json({ message: 'Invalid event type' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(effective_date || ''))) return res.status(400).json({ message: 'Last active date is required' });
    const [[plan]] = await db.query('SELECT id, client_id, service_id, amount FROM client_plans WHERE id = ?', [Number(client_plan_id)]);
    if (!plan) return res.status(404).json({ message: 'Client plan not found' });

    await C.logEngagementEvent({
      clientPlanId: plan.id, clientId: plan.client_id, serviceId: plan.service_id, type: event_type,
      effectiveDate: String(effective_date).slice(0, 10), amount: plan.amount, notes: notes || null, userId: req.user.id,
    });
    C.scheduleCheck(1000);
    res.status(201).json({ message: 'Recorded. The forecast will update shortly.' });
  } catch (err) { fail(res, err, 'create-event'); }
};

exports.listEvents = async (req, res) => {
  try {
    const where = []; const params = [];
    if (req.query.client_plan_id) { where.push('e.client_plan_id = ?'); params.push(Number(req.query.client_plan_id)); }
    if (req.query.client_id) { where.push('e.client_id = ?'); params.push(Number(req.query.client_id)); }
    if (req.query.service_id) { where.push('e.service_id = ?'); params.push(Number(req.query.service_id)); }
    if (req.query.upcoming) { where.push(`e.is_active = 1 AND e.event_type IN (${C.EXIT_EVENT_TYPES.map(() => '?').join(',')})`); params.push(...C.EXIT_EVENT_TYPES); }
    const [rows] = await db.query(
      `SELECT e.*, s.name AS service_name, COALESCE(l.business_name, l.name) AS client_name,
              CONCAT(u.first_name, ' ', u.last_name) AS recorded_by_name
         FROM engagement_events e
         LEFT JOIN services s ON s.id = e.service_id
         LEFT JOIN leads l ON l.id = e.client_id
         LEFT JOIN users u ON u.id = e.recorded_by
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY e.created_at DESC, e.id DESC LIMIT 200`, params);
    res.json(rows);
  } catch (err) { fail(res, err, 'list-events'); }
};

exports.withdrawEvent = async (req, res) => {
  try {
    const [r] = await db.query('UPDATE engagement_events SET is_active = 0 WHERE id = ?', [req.params.id]);
    if (!r.affectedRows) return res.status(404).json({ message: 'Event not found' });
    C.scheduleCheck(1000);
    res.json({ message: 'Withdrawn. The forecast will update shortly.' });
  } catch (err) { fail(res, err, 'withdraw-event'); }
};

// ─── My notifications ────────────────────────────────────────────────────────

exports.myNotifications = async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM requirement_notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [req.user.id]);
    res.json({ notifications: rows, unread: rows.filter((n) => !n.is_read).length });
  } catch (err) { fail(res, err, 'my-notifications'); }
};

exports.markRead = async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
    if (ids.length) await db.query('UPDATE requirement_notifications SET is_read = 1 WHERE user_id = ? AND id IN (?)', [req.user.id, ids]);
    else await db.query('UPDATE requirement_notifications SET is_read = 1 WHERE user_id = ?', [req.user.id]);
    res.json({ message: 'ok' });
  } catch (err) { fail(res, err, 'mark-read'); }
};

// ─── Reports ─────────────────────────────────────────────────────────────────

const MONTHLY_VALUE_SQL = `(CASE WHEN st.service_type = 'project' THEN cp.amount
  ELSE CASE p.duration WHEN 'monthly' THEN cp.amount WHEN 'quarterly' THEN cp.amount / 3
       WHEN 'half_yearly' THEN cp.amount / 6 WHEN 'yearly' THEN cp.amount / 12 ELSE 0 END END)`;

const REPORTS = {
  target_vs_actual: async () => {
    const h = await buildHealth();
    return {
      title: 'Service-wise target vs actual',
      columns: [
        { key: 'service_name', label: 'Service' }, { key: 'service_type', label: 'Type' },
        { key: 'target_count', label: 'Target count' }, { key: 'active_count', label: 'Active count' },
        { key: 'count_short', label: 'Count shortfall' },
        { key: 'target_value', label: 'Target value (₹)' }, { key: 'active_value', label: 'Active value (₹)' },
        { key: 'value_gap', label: 'Value gap (₹)' }, { key: 'health', label: 'Health' },
      ],
      rows: h,
    };
  },

  movement: async ({ from, to }) => {
    const [rows] = await db.query(
      `SELECT m.month, s.name AS service,
              SUM(m.added) AS added, SUM(m.lost) AS lost,
              ROUND(SUM(m.added_value), 2) AS value_gained, ROUND(SUM(m.lost_value), 2) AS value_lost
         FROM (
           SELECT DATE_FORMAT(cp.start_date, '%Y-%m') AS month, cp.service_id, 1 AS added, 0 AS lost,
                  ${MONTHLY_VALUE_SQL} AS added_value, 0 AS lost_value
             FROM client_plans cp JOIN plans p ON p.id = cp.plan_id
             LEFT JOIN service_targets st ON st.service_id = cp.service_id
            WHERE cp.start_date BETWEEN ? AND ?
           UNION ALL
           SELECT DATE_FORMAT(COALESCE(cp.end_date, DATE(cp.updated_at)), '%Y-%m'), cp.service_id, 0, 1,
                  0, ${MONTHLY_VALUE_SQL}
             FROM client_plans cp JOIN plans p ON p.id = cp.plan_id
             LEFT JOIN service_targets st ON st.service_id = cp.service_id
            WHERE cp.status IN ('cancelled','expired')
              AND COALESCE(cp.end_date, DATE(cp.updated_at)) BETWEEN ? AND ?
         ) m
         JOIN services s ON s.id = m.service_id
        GROUP BY m.month, s.id, s.name ORDER BY m.month DESC, s.name`,
      [from, to, from, to]);
    return {
      title: 'Monthly client / project additions, losses and revenue movement',
      columns: [
        { key: 'month', label: 'Month' }, { key: 'service', label: 'Service' },
        { key: 'added', label: 'Added (clients / projects)' }, { key: 'lost', label: 'Lost / completed' },
        { key: 'value_gained', label: 'Recurring revenue / project value gained (₹)' },
        { key: 'value_lost', label: 'Recurring revenue lost / project value completed (₹)' },
      ],
      rows,
    };
  },

  requirements: async ({ from, to }) => {
    const [rows] = await db.query(
      `SELECT r.req_code, r.service_name, r.kind, r.urgency, r.status, r.resolution,
              DATE(r.generated_at) AS generated, r.deadline_date, DATE(r.fulfilled_at) AS fulfilled,
              r.required_count, r.value_gap, r.overdue_at,
              CASE WHEN r.fulfilled_at IS NOT NULL THEN DATEDIFF(r.fulfilled_at, r.generated_at) END AS days_to_fulfil,
              CONCAT(u.first_name, ' ', u.last_name) AS assigned_name
         FROM service_replacement_requirements r LEFT JOIN users u ON u.id = r.assigned_to
        WHERE DATE(r.generated_at) BETWEEN ? AND ? ORDER BY r.generated_at DESC`, [from, to]);
    const fulfilled = rows.filter((r) => r.fulfilled);
    const avg = fulfilled.length ? fulfilled.reduce((a, r) => a + Number(r.days_to_fulfil || 0), 0) / fulfilled.length : 0;
    return {
      title: 'Replacement requirements generated, fulfilled, missed or overdue',
      summary: {
        Generated: rows.length, Fulfilled: fulfilled.length,
        'Overdue / missed': rows.filter((r) => r.overdue_at).length,
        'Average days to fulfil': Math.round(avg * 10) / 10,
      },
      columns: [
        { key: 'req_code', label: 'ID' }, { key: 'service_name', label: 'Service' }, { key: 'kind', label: 'Type' },
        { key: 'urgency', label: 'Urgency' }, { key: 'status', label: 'Status' },
        { key: 'generated', label: 'Generated' }, { key: 'deadline_date', label: 'Deadline' },
        { key: 'fulfilled', label: 'Fulfilled' }, { key: 'days_to_fulfil', label: 'Days to fulfil' },
        { key: 'required_count', label: 'Replacements needed' }, { key: 'value_gap', label: 'Value gap (₹)' },
        { key: 'assigned_name', label: 'Sales Executive' },
      ],
      rows,
    };
  },

  executives: async ({ from, to }) => {
    const [rows] = await db.query(
      `SELECT COALESCE(CONCAT(u.first_name, ' ', u.last_name), 'Unassigned') AS executive,
              COUNT(*) AS assigned,
              SUM(r.status IN ('fulfilled') OR r.resolution = 'replacement') AS fulfilled,
              SUM(r.overdue_at IS NOT NULL) AS overdue,
              SUM(r.status IN ('open','overdue')) AS still_open,
              ROUND(AVG(CASE WHEN r.fulfilled_at IS NOT NULL THEN DATEDIFF(r.fulfilled_at, r.generated_at) END), 1) AS avg_days
         FROM service_replacement_requirements r LEFT JOIN users u ON u.id = r.assigned_to
        WHERE DATE(r.generated_at) BETWEEN ? AND ?
        GROUP BY r.assigned_to, u.first_name, u.last_name ORDER BY fulfilled DESC`, [from, to]);
    return {
      title: 'Sales Executive-wise replacement performance',
      columns: [
        { key: 'executive', label: 'Sales Executive' }, { key: 'assigned', label: 'Requirements' },
        { key: 'fulfilled', label: 'Fulfilled' }, { key: 'overdue', label: 'Overdue / missed' },
        { key: 'still_open', label: 'Still open' }, { key: 'avg_days', label: 'Avg days to fulfil' },
      ],
      rows,
    };
  },

  forecast: async () => {
    const S = await C.getSettings();
    const today = todayIST();
    const [rows] = await db.query(
      `SELECT s.name AS service, COALESCE(l.business_name, l.name) AS client, cp.amount,
              ${C.EFFECTIVE_END_SQL} AS last_active_day,
              CASE WHEN cp.end_date IS NOT NULL AND cp.end_date = ${C.EFFECTIVE_END_SQL} THEN 'Contract / plan end date' ELSE 'Recorded exit event' END AS source
         FROM client_plans cp
         JOIN services s ON s.id = cp.service_id
         JOIN leads l ON l.id = cp.client_id AND l.deleted = 0
        WHERE cp.status = 'active'
          AND ${C.EFFECTIVE_END_SQL} >= ? AND ${C.EFFECTIVE_END_SQL} <= ?
        ORDER BY last_active_day`, [today, addDaysYMD(today, S.forecast_horizon_days)]);
    return {
      title: `Forecasted service shortfalls: exits in the next ${S.forecast_horizon_days} days`,
      columns: [
        { key: 'service', label: 'Service' }, { key: 'client', label: 'Client' }, { key: 'amount', label: 'Value (₹)' },
        { key: 'last_active_day', label: 'Last active day' }, { key: 'source', label: 'Source' },
      ],
      rows,
    };
  },
};

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

exports.report = async (req, res) => {
  try {
    if (!req.cap.all) return res.status(403).json({ message: 'Access denied' });
    const fn = REPORTS[req.params.type];
    if (!fn) return res.status(404).json({ message: 'Unknown report' });
    const today = todayIST();
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : addDaysYMD(today, -180);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : today;
    const out = await fn({ from, to });

    if (req.query.format === 'csv') {
      const lines = [out.columns.map((c) => csvCell(c.label)).join(',')];
      out.rows.forEach((r) => lines.push(out.columns.map((c) => csvCell(r[c.key])).join(',')));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="service-capacity-${req.params.type}.csv"`);
      return res.send(`\uFEFF${lines.join('\n')}`);
    }
    res.json({ ...out, from, to });
  } catch (err) { fail(res, err, 'report'); }
};
