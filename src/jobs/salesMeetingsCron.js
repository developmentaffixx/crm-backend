const cron = require('node-cron');
const db = require('../config/db');
const H = require('../helpers/salesMeetingAlerts');

/**
 * Sales Calendar automation. Runs every 5 minutes. Each alert is sent once per meeting
 * (tracked in sales_meeting_alerts; the rows are cleared when a meeting is rescheduled or reassigned).
 *
 *  1. Reminders        24 hours / 1 hour / 15 minutes before the start -> Closer and booker
 *  2. Acceptance       not accepted within the acceptance window       -> booker and admins
 *  3. Preparation      not complete 15 minutes before the start        -> Closer and admins
 *  4. Missing report   meeting completed, no report after 1 hour       -> Closer (admins after 24 hours)
 *  5. Missing message  report done, no post-meeting message after 1 hour -> Closer
 */

const REMINDERS = [
  { type: 'rem_15m', minutes: 15,   text: 'starts in 15 minutes' },
  { type: 'rem_1h',  minutes: 60,   text: 'starts in about 1 hour' },
  { type: 'rem_24h', minutes: 1440, text: 'is coming up within 24 hours' },
];

async function runSalesMeetingChecks() {
  try {
    const today = H.todayIST();
    const admins = await H.escalationIds(); // admins + the sales coordinator(s)

    // ── Upcoming meetings: reminders + preparation ─────────────────────────────
    const [upcoming] = await db.query(
      `SELECT sm.*, l.name AS lead_name, l.business_name AS lead_business
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
        WHERE sm.deleted = 0 AND sm.outcome = 'pending' AND sm.accept_status <> 'rejected'
          AND sm.meeting_date BETWEEN ? AND ?`,
      [today, H.addDaysYMD(today, 2)]
    );

    for (const m of upcoming) {
      const mins = H.minutesUntilStart(m);
      const recipients = [m.attendee_id, m.created_by];
      const label = H.labelOf(m);

      if (mins > 0) {
        // Send only the closest reminder window; mark the wider ones as done so they do not follow late
        const due = REMINDERS.filter(r => mins <= r.minutes);
        if (due.length) {
          const closest = due[0];
          await H.sendAlertOnce(m.id, closest.type, recipients, {
            message: `Meeting with ${label} ${closest.text} (${H.fmtWhen(m)}).`,
          });
          for (const wider of due.slice(1)) await H.claimAlert(m.id, wider.type);
        }
      }

      // Preparation must be ready 15 minutes before the start (assignments made since the lifecycle began)
      if (m.assigned_at && m.accept_status === 'accepted' && !m.prep_completed_at
        && mins <= H.PREP_DEADLINE_MINUTES && mins > -60) {
        await H.sendAlertOnce(m.id, 'prep_incomplete', [m.attendee_id, ...admins], {
          message: `Preparation is not complete for the meeting with ${label} (${H.fmtWhen(m)}).`,
        });
      }
    }

    // ── Not accepted within the window ─────────────────────────────────────────
    const [unaccepted] = await db.query(
      `SELECT sm.*, l.name AS lead_name, l.business_name AS lead_business,
              CONCAT(a.first_name, ' ', a.last_name) AS attendee_name
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
         LEFT JOIN users a ON a.id = sm.attendee_id
        WHERE sm.deleted = 0 AND sm.outcome = 'pending' AND sm.accept_status = 'pending'
          AND sm.assigned_at IS NOT NULL
          AND sm.assigned_at < DATE_SUB(NOW(), INTERVAL ? HOUR)
          AND sm.meeting_date >= ?`,
      [H.ACCEPT_WINDOW_HOURS, today]
    );
    for (const m of unaccepted) {
      await H.sendAlertOnce(m.id, 'accept_escalation', [m.created_by, ...admins], {
        message: `${m.attendee_name || 'The Closer'} has not accepted the meeting with ${H.labelOf(m)} (${H.fmtWhen(m)}) within ${H.ACCEPT_WINDOW_HOURS} hours.`,
      });
    }

    // ── Completed but report missing ───────────────────────────────────────────
    const [noReport] = await db.query(
      `SELECT sm.*, l.name AS lead_name, l.business_name AS lead_business,
              CONCAT(a.first_name, ' ', a.last_name) AS attendee_name,
              TIMESTAMPDIFF(HOUR, sm.completed_at, NOW()) AS hours_since
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
         LEFT JOIN users a ON a.id = sm.attendee_id
        WHERE sm.deleted = 0 AND sm.completed_at IS NOT NULL AND sm.report_submitted_at IS NULL
          AND sm.completed_at < DATE_SUB(NOW(), INTERVAL 1 HOUR)
          AND sm.completed_at > DATE_SUB(NOW(), INTERVAL 14 DAY)`
    );
    for (const m of noReport) {
      await H.sendAlertOnce(m.id, 'report_missing', [m.attendee_id], {
        message: `The report for the meeting with ${H.labelOf(m)} is still pending.`,
      });
      if (Number(m.hours_since) >= 24) {
        await H.sendAlertOnce(m.id, 'report_missing_24h', admins, {
          message: `${m.attendee_name || 'The Closer'} has not submitted the report for ${H.labelOf(m)} (over 24 hours).`,
        });
      }
    }

    // ── Report done but post-meeting message not confirmed ─────────────────────
    const [noMessage] = await db.query(
      `SELECT sm.*, l.name AS lead_name, l.business_name AS lead_business
         FROM sales_meetings sm
         LEFT JOIN leads l ON l.id = sm.lead_id AND l.deleted = 0
        WHERE sm.deleted = 0 AND sm.assigned_at IS NOT NULL
          AND sm.report_submitted_at IS NOT NULL AND sm.post_message_sent_at IS NULL
          AND sm.report_submitted_at < DATE_SUB(NOW(), INTERVAL 1 HOUR)
          AND sm.report_submitted_at > DATE_SUB(NOW(), INTERVAL 14 DAY)`
    );
    for (const m of noMessage) {
      await H.sendAlertOnce(m.id, 'message_missing', [m.attendee_id], {
        message: `Paste the post-meeting message you sent to ${H.labelOf(m)} and confirm it was sent.`,
      });
    }
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') console.error('[sales-meetings cron] error:', err.message);
  }
}

function startSalesMeetingsCron() {
  cron.schedule('*/5 * * * *', runSalesMeetingChecks);
  console.log('[sales-meetings] cron scheduled (every 5 minutes)');
}

module.exports = { startSalesMeetingsCron, runSalesMeetingChecks };
