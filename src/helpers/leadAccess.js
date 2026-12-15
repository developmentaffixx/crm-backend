const db = require('../config/db');
const { getSubmenuAccess, getUserModulePermission } = require('../middleware/auth');
const { emitEvent } = require('../config/socket');

/**
 * Sales → Leads rules shared by the leads controller and the Google Sheet import:
 *  - who may see a lead (own / all / the Closer of a meeting on the lead)
 *  - who may assign leads, and the assignment history
 *  - the "5 research points before a lead is handed on" rule
 *  - the Setter work queues (Unassigned, Fresh, Due today, Overdue, Waiting)
 *  - duplicate detection for manual lead creation
 */

const RESEARCH_POINTS_REQUIRED = 5;

// Follow-up outcomes that mean "we reached out, nothing back yet"
const WAITING_OUTCOMES = ['No Response', 'Shared Details'];

const OPEN_STAGE_SQL = "COALESCE(l.lead_stage, 'New') NOT IN ('Won', 'Lost')";

/** The latest follow-up of each lead, joined as `lf` */
const LATEST_FOLLOW_UP_JOIN = `
  LEFT JOIN lead_follow_ups lf ON lf.id = (
    SELECT f2.id FROM lead_follow_ups f2
     WHERE f2.lead_id = l.id
     ORDER BY f2.created_at DESC, f2.id DESC LIMIT 1)`;

/** Today's date in IST (follow-up dates are stored as IST wall-clock time). */
const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const toIntOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};

// ─────────────────────────────────────────────────────────────────────────────
// PERMISSIONS
// ─────────────────────────────────────────────────────────────────────────────

/** Admins, or users with the "Leads: Assign / reassign" switch on (Settings → Roles → Sales). */
async function canAssignLeads(user) {
  if (!user) return false;
  if (user.is_admin) return true;
  const level = await getSubmenuAccess(user.id, 'revenue', 'lead_assign');
  return level >= 1;
}

/**
 * Full Sales access: an admin, or a user with every Sales switch on (View = All, Create, Edit, Delete).
 * These people can also convert leads to clients, create leads for others, set a creation date,
 * skip the research-points rule and see the newest leads.
 */
async function isSalesManager(user) {
  if (!user) return false;
  if (user.is_admin) return true;
  const perms = await getUserModulePermission(user.id, 'revenue');
  return (perms.can_view || 0) >= 2 && (perms.can_create || 0) >= 1
    && (perms.can_edit || 0) >= 1 && (perms.can_delete || 0) >= 1;
}

/**
 * SQL fragment limiting leads to what the user may see.
 *  - admins and "All" level: everything
 *  - everyone else: leads assigned to or created by them, plus leads that have a
 *    meeting where they are the Closer (so the Closer can open the lead they are meeting)
 */
async function leadScope(user) {
  if (user.is_admin) return { sql: '', params: [] };
  const perms = await getUserModulePermission(user.id, 'revenue');
  if ((perms.can_view || 0) >= 2) return { sql: '', params: [] };
  return {
    sql: ` AND (l.assigned_to = ? OR l.created_by = ?
              OR EXISTS (SELECT 1 FROM sales_meetings sm
                          WHERE sm.lead_id = l.id AND sm.deleted = 0
                            AND sm.attendee_id = ? AND sm.accept_status <> 'rejected'))`,
    params: [user.id, user.id, user.id],
  };
}

/** Can this user open this one lead? (same rules as leadScope) */
async function canViewLead(user, lead) {
  if (user.is_admin) return true;
  if (lead.assigned_to === user.id || lead.created_by === user.id) return true;
  const perms = await getUserModulePermission(user.id, 'revenue');
  if ((perms.can_view || 0) >= 2) return true;
  try {
    const [rows] = await db.query(
      `SELECT 1 FROM sales_meetings
        WHERE lead_id = ? AND attendee_id = ? AND deleted = 0 AND accept_status <> 'rejected' LIMIT 1`,
      [lead.id, user.id]
    );
    return rows.length > 0;
  } catch (e) {
    if (e.code === 'ER_NO_SUCH_TABLE') return false;
    throw e;
  }
}

/**
 * Can this user edit this lead? Admin, the creator, the assigned person, or anyone whose
 * Sales "Edit" switch is on and who can see the lead (Settings → Roles → Sales).
 */
async function canEditLead(user, lead) {
  if (user.is_admin) return true;
  if (Number(lead.created_by) === Number(user.id) || Number(lead.assigned_to) === Number(user.id)) return true;
  const perms = await getUserModulePermission(user.id, 'revenue');
  if ((perms.can_edit || 0) < 1) return false;
  return canViewLead(user, lead);
}

/**
 * Can this user delete this lead? Admin, the creator, or anyone whose Sales "Delete" switch
 * is on and who can see the lead.
 */
async function canDeleteLead(user, lead) {
  if (user.is_admin) return true;
  if (Number(lead.created_by) === Number(user.id)) return true;
  const perms = await getUserModulePermission(user.id, 'revenue');
  if ((perms.can_delete || 0) < 1) return false;
  return canViewLead(user, lead);
}

/**
 * Route middleware for /api/leads/:id/... routes that read or write data of one lead
 * (follow-ups, SWOT, qualification, summary). Same rule as opening the lead: 404 when it
 * does not exist, 403 when the user may not see it.
 */
async function requireLeadAccess(req, res, next) {
  try {
    const [rows] = await db.query(
      'SELECT id, assigned_to, created_by FROM leads WHERE id = ? AND deleted = 0',
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Lead not found' });
    if (!(await canViewLead(req.user, rows[0]))) return res.status(403).json({ message: 'Access denied' });
    return next();
  } catch (err) {
    console.error('requireLeadAccess error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RESEARCH POINTS
// ─────────────────────────────────────────────────────────────────────────────

let gateCache = { value: null, at: 0 };

/** Leads created before this moment are not held to the research-points rule. */
async function getResearchGateFrom() {
  if (gateCache.value && Date.now() - gateCache.at < 60_000) return gateCache.value;
  let value = '9999-12-31 00:00:00'; // no rule when it has not been set up
  try {
    const [rows] = await db.query("SELECT setting_value FROM sales_settings WHERE setting_key = 'research_points_from'");
    if (rows[0]?.setting_value) value = rows[0].setting_value;
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
  gateCache = { value, at: Date.now() };
  return value;
}

const isResearchRequired = (lead, gate) => !!lead.created_at && String(lead.created_at) >= gate;

/** Map of lead id -> number of research points (the Talk/SWOT points are separate and do not count). */
async function researchCounts(leadIds) {
  const map = new Map();
  if (!leadIds.length) return map;
  try {
    const [rows] = await db.query(
      'SELECT lead_id, COUNT(*) AS c FROM lead_research_points WHERE lead_id IN (?) GROUP BY lead_id',
      [leadIds]
    );
    rows.forEach((r) => map.set(r.lead_id, Number(r.c)));
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
  return map;
}

// ─────────────────────────────────────────────────────────────────────────────
// ASSIGNMENT
// ─────────────────────────────────────────────────────────────────────────────

async function userName(userId) {
  if (!userId) return null;
  const [rows] = await db.query("SELECT CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id = ?", [userId]);
  return rows[0]?.name || null;
}

/** Write assignment history rows. rows: [{ lead_id, from, to }]. Pass a connection to run inside a transaction. */
async function logAssignments(rows, changedBy, reason, conn = db) {
  if (!rows.length) return;
  await conn.query(
    'INSERT INTO lead_assignment_history (lead_id, from_user_id, to_user_id, changed_by, reason) VALUES ?',
    [rows.map((r) => [r.lead_id, r.from ?? null, r.to ?? null, changedBy || null, reason || null])]
  );
}

/**
 * Assign (or unassign when toUserId is null) leads, with history and the research-points rule.
 * The caller has already checked that the actor may assign leads.
 * Returns { assigned: [{id, lead_id, name}], skipped: [{id, lead_id, name, reason}] }.
 */
async function assignLeads({ leadIds, toUserId, actor, reason }) {
  const result = { assigned: [], skipped: [] };
  if (!leadIds.length) return result;

  const gate = await getResearchGateFrom();
  const counts = await researchCounts(leadIds);
  const skipResearchRule = await isSalesManager(actor);

  // The owner change and its history row are saved together, on rows locked while we decide
  const conn = await db.getConnection();
  let toAssign = [];
  try {
    await conn.beginTransaction();

    const [leads] = await conn.query(
      'SELECT id, lead_id, name, assigned_to, created_at FROM leads WHERE id IN (?) AND deleted = 0 FOR UPDATE',
      [leadIds]
    );

    for (const l of leads) {
      const info = { id: l.id, lead_id: l.lead_id, name: l.name };
      if ((l.assigned_to ?? null) === (toUserId ?? null)) {
        result.skipped.push({ ...info, reason: toUserId ? 'Already assigned to this person' : 'Already unassigned' });
        continue;
      }
      if (toUserId && !skipResearchRule && isResearchRequired(l, gate)) {
        const have = counts.get(l.id) || 0;
        if (have < RESEARCH_POINTS_REQUIRED) {
          result.skipped.push({ ...info, reason: `Needs ${RESEARCH_POINTS_REQUIRED} research points first (has ${have})` });
          continue;
        }
      }
      toAssign.push(l);
    }

    if (toAssign.length) {
      await conn.query(
        'UPDATE leads SET assigned_to = ?, updated_at = NOW() WHERE id IN (?) AND deleted = 0',
        [toUserId ?? null, toAssign.map((l) => l.id)]
      );
      await logAssignments(
        toAssign.map((l) => ({ lead_id: l.id, from: l.assigned_to, to: toUserId })),
        actor.id,
        reason,
        conn
      );
    }
    await conn.commit();
  } catch (err) {
    try { await conn.rollback(); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }

  if (toAssign.length) {
    result.assigned = toAssign.map((l) => ({ id: l.id, lead_id: l.lead_id, name: l.name }));

    // Tell the new owner, and refresh open Leads screens
    const byName = await userName(actor.id);
    if (toUserId && toUserId !== actor.id) {
      emitEvent('leads:assigned', { count: toAssign.length, by_name: byName, lead_ids: toAssign.map((l) => l.id) }, `user:${toUserId}`);
    }
    emitEvent('leads:updated', {});
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUEUES (Setter work lists)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SQL condition per queue. Needs the `l` alias and the LATEST_FOLLOW_UP_JOIN (`lf`).
 *   unassigned : "To assign" - open lead nobody owns, or a brand-new lead still with its creator
 *   fresh      : still at "New" and nobody has contacted it (the note added when the lead was created is not a contact)
 *   due_today  : latest follow-up is scheduled for today
 *   overdue    : latest follow-up was scheduled before today
 *   waiting    : we reached out, no reply yet, next follow-up still ahead
 */
function queueConditions(today) {
  return {
    // Nobody owns it, or it is brand new and still with the person who created it (not handed on yet)
    unassigned: {
      sql: `(${OPEN_STAGE_SQL} AND (l.assigned_to IS NULL OR (
               l.assigned_to = l.created_by AND COALESCE(l.lead_stage, 'New') = 'New' AND NOT EXISTS (
                 SELECT 1 FROM lead_follow_ups fu
                  WHERE fu.lead_id = l.id AND COALESCE(fu.type, '') <> 'Initial Follow-up'))))`,
      params: [],
    },
    fresh: {
      sql: `(COALESCE(l.lead_stage, 'New') = 'New' AND NOT EXISTS (
               SELECT 1 FROM lead_follow_ups ff
                WHERE ff.lead_id = l.id AND COALESCE(ff.type, '') <> 'Initial Follow-up'))`,
      params: [],
    },
    due_today: {
      sql: `(${OPEN_STAGE_SQL} AND lf.follow_up_date IS NOT NULL AND DATE(lf.follow_up_date) = ?)`,
      params: [today],
    },
    overdue: {
      sql: `(${OPEN_STAGE_SQL} AND lf.follow_up_date IS NOT NULL AND DATE(lf.follow_up_date) < ?)`,
      params: [today],
    },
    waiting: {
      sql: `(${OPEN_STAGE_SQL} AND lf.outcome IN (${WAITING_OUTCOMES.map(() => '?').join(', ')})
             AND lf.follow_up_date IS NOT NULL AND DATE(lf.follow_up_date) > ?)`,
      params: [...WAITING_OUTCOMES, today],
    },
  };
}

const QUEUE_KEYS = ['unassigned', 'fresh', 'due_today', 'overdue', 'waiting'];

// ─────────────────────────────────────────────────────────────────────────────
// DUPLICATES
// ─────────────────────────────────────────────────────────────────────────────

const normName = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const digitsOf = (s) => String(s || '').replace(/\D/g, '');

/**
 * Existing leads with the same phone number (last 10 digits) or the same business name.
 * Returns no contact details, only enough to recognise the lead.
 */
async function findDuplicateLeads({ phone, business_name }) {
  const digits = digitsOf(phone);
  const biz = normName(business_name);
  const conds = [];
  const params = [];

  if (digits.length >= 10) {
    conds.push("RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', ''), 10) = ?");
    params.push(digits.slice(-10));
  } else if (digits.length >= 6) {
    conds.push("REGEXP_REPLACE(l.phone, '[^0-9]', '') = ?");
    params.push(digits);
  }
  if (biz) {
    conds.push('LOWER(TRIM(l.business_name)) = ?');
    params.push(biz);
  }
  if (!conds.length) return [];

  const [rows] = await db.query(
    `SELECT l.id, l.lead_id, l.name, l.business_name, l.phone, l.lead_stage,
            CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name
       FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
      WHERE l.deleted = 0 AND (${conds.join(' OR ')})
      ORDER BY l.id DESC LIMIT 5`,
    params
  );

  return rows.map((r) => {
    const matched = [];
    if (digits.length >= 6 && digitsOf(r.phone).slice(-10) === digits.slice(-10)) matched.push('phone number');
    if (biz && normName(r.business_name) === biz) matched.push('business name');
    return {
      id: r.id,
      lead_id: r.lead_id,
      name: r.name,
      business_name: r.business_name,
      lead_stage: r.lead_stage,
      assigned_to_name: r.assigned_to_name,
      matched_on: matched.join(' and '),
    };
  });
}

module.exports = {
  RESEARCH_POINTS_REQUIRED,
  LATEST_FOLLOW_UP_JOIN,
  QUEUE_KEYS,
  todayIST,
  toIntOrNull,
  canAssignLeads,
  leadScope,
  isSalesManager,
  canViewLead,
  canEditLead,
  canDeleteLead,
  requireLeadAccess,
  getResearchGateFrom,
  isResearchRequired,
  researchCounts,
  userName,
  logAssignments,
  assignLeads,
  queueConditions,
  findDuplicateLeads,
};
