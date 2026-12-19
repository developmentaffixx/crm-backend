const db = require('../config/db');
const { getExpectedHoursForDate, getExpectedHoursForRange } = require('./workSchedule.controller');
const { getUserModulePermission } = require('../middleware/auth');

const dailyUpdate = require('../helpers/dailyUpdate');

/**
 * Daily Update services still pending today (IST) for a user.
 * Rule: users with Daily Update access = Own must submit one update for
 * each active Project ▸ Service they are a member of. Admins and users with no
 * service membership have nothing pending. Never throws (returns []).
 */
async function pendingDailyUpdates(userId) {
  try {
    const status = await dailyUpdate.userStatus(userId, dailyUpdate.todayIST());
    return status.pending;
  } catch (err) {
    console.error('Error checking pending Daily Updates:', err);
    return [];
  }
}

exports.clockIn = async (req, res) => {
  try {
    const userId = req.user.id;
    const { plans, late_reason } = req.body;

    // ── Block clock-in if user has unresolved past-day attendance or orphaned timers ──
    const [unclosedAttendance] = await db.query(
      `SELECT id, date, clock_in FROM attendance 
       WHERE user_id = ? AND clock_out IS NULL AND date < CURDATE()`,
      [userId]
    );
    const [orphanedTaskTimers] = await db.query(
      `SELECT tat.id, tat.task_id, tat.started_at, t.title
       FROM task_active_timers tat
       JOIN tasks t ON t.id = tat.task_id
       WHERE tat.user_id = ? AND DATE(tat.started_at) < CURDATE()`,
      [userId]
    );
    const [orphanedTicketTimers] = await db.query(
      `SELECT tt.id, tt.ticket_id, tt.started_at, tk.title
       FROM ticket_active_timers tt
       JOIN tickets tk ON tk.id = tt.ticket_id
       WHERE tt.user_id = ? AND DATE(tt.started_at) < CURDATE()`,
      [userId]
    );
    const [orphanedMeetingTimers] = await db.query(
      `SELECT mat.id, mat.meeting_id, mat.started_at, m.title
       FROM meeting_active_timers mat
       JOIN meetings m ON m.id = mat.meeting_id
       WHERE mat.user_id = ? AND DATE(mat.started_at) < CURDATE()`,
      [userId]
    );
    const [orphanedShootTimers] = await db.query(
      `SELECT sat.id, sat.shoot_id, sat.started_at, s.shoot_id_code AS title, s.project_campaign_name
       FROM shoot_active_timers sat
       JOIN shoots s ON s.id = sat.shoot_id
       WHERE sat.user_id = ? AND DATE(sat.started_at) < CURDATE()`,
      [userId]
    );

    if (unclosedAttendance.length > 0 || orphanedTaskTimers.length > 0 || orphanedTicketTimers.length > 0 || orphanedMeetingTimers.length > 0 || orphanedShootTimers.length > 0) {
      return res.status(400).json({
        message: 'You have unresolved past-day attendance or timers. Please resolve them before clocking in.',
        pending: true,
        unclosed_attendance: unclosedAttendance,
        orphaned_task_timers: orphanedTaskTimers,
        orphaned_ticket_timers: orphanedTicketTimers,
        orphaned_meeting_timers: orphanedMeetingTimers,
        orphaned_shoot_timers: orphanedShootTimers,
      });
    }
    // ──────────────────────────────────────────────────────────────────────────

    const [existing] = await db.query(
      'SELECT id FROM attendance WHERE user_id = ? AND date = CURDATE()',
      [userId]
    );
    if (existing.length) {
      return res.status(400).json({ message: 'Already clocked in today' });
    }

    const [settings] = await db.query('SELECT * FROM attendance_settings WHERE id = 1');
    const { shift_start_time, grace_period_minutes } = settings[0];

    // Use IST (UTC+5:30) for clock-in status comparison
    // MySQL CURTIME() returns UTC which causes wrong status — use Node.js time instead
    const nowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const nowHours = nowIST.getUTCHours();
    const nowMinutes = nowIST.getUTCMinutes();

    // Convert shift_start_time to hours and minutes
    const shiftParts = shift_start_time.split(':');
    const shiftHours = parseInt(shiftParts[0]);
    const shiftMinutes = parseInt(shiftParts[1]);

    // On Time: up to 09:00:59 (hour < 9, or hour == 9 and minute == 0)
    // Grace: 09:01:00 to 09:10:59 (hour == 9, minutes 1 to grace_period_minutes)
    // Late: 09:11:00 onwards
    const nowTotalMinutes = nowHours * 60 + nowMinutes;
    const shiftTotalMinutes = shiftHours * 60 + shiftMinutes;
    const graceEndMinutes = shiftTotalMinutes + grace_period_minutes; // 9*60 + 0 + 10 = 550

    // ── First Day Joining detection ───────────────────────────────────────────
    // Trigger if:
    //   (a) User has zero prior attendance records, OR
    //   (b) User has is_rejoining = 1 set by admin (returning employee)
    // The user may optionally provide "first day joining" as late_reason,
    // but it's NOT required — the system auto-detects first-day users.

    const [priorAttendance] = await db.query(
      'SELECT COUNT(*) AS cnt FROM attendance WHERE user_id = ?',
      [userId]
    );
    const [userFlags] = await db.query(
      'SELECT is_rejoining FROM users WHERE id = ?',
      [userId]
    );
    const hasNoHistory = priorAttendance[0].cnt === 0;
    const isRejoining = userFlags[0]?.is_rejoining === 1;
    // Auto-detect first day: if user has no history OR is rejoining, treat as FDJ
    // regardless of whether they typed the exact phrase
    const isFirstDayJoining = (hasNoHistory || isRejoining);
    // ─────────────────────────────────────────────────────────────────────────

    let clock_in_status;
    let effective_clock_in = null;

    if (nowTotalMinutes <= shiftTotalMinutes) {
      // e.g. 09:00:xx or earlier → on_time
      clock_in_status = 'on_time';
    } else if (nowTotalMinutes <= graceEndMinutes) {
      // e.g. 09:01:xx to 09:10:xx → grace
      clock_in_status = 'grace';
    } else {
      // e.g. 09:11:xx onwards → late
      if (isFirstDayJoining) {
        // ── FDJ treatment: mark on_time, backdate effective clock-in to shift start ──
        clock_in_status = 'on_time';
        // Build effective_clock_in = today's date + shift start time (IST → UTC)
        const todayIST = nowIST.toISOString().split('T')[0]; // YYYY-MM-DD in IST
        // shift_start_time is in IST (e.g. "09:00"), convert to UTC by subtracting 5h30m
        const shiftStartIST = new Date(`${todayIST}T${shift_start_time}:00+05:30`);
        effective_clock_in = shiftStartIST; // store as UTC datetime
      } else {
        clock_in_status = 'late';
        if (!late_reason) {
          return res.status(400).json({ message: 'Late reason is required when clocking in late' });
        }
      }
    }

    // Auto-set late_reason for first-day joiners if they didn't provide one
    const finalLateReason = isFirstDayJoining && !late_reason ? 'First Day Joining' : (late_reason || null);

    const [result] = await db.query(
      `INSERT INTO attendance (user_id, date, clock_in, effective_clock_in, clock_in_status, late_reason)
       VALUES (?, CURDATE(), NOW(), ?, ?, ?)`,
      [userId, effective_clock_in || null, clock_in_status, finalLateReason]
    );

    // ── Auto-clear is_rejoining flag after first FDJ clock-in ─────────────────
    if (isFirstDayJoining && isRejoining) {
      await db.query('UPDATE users SET is_rejoining = 0 WHERE id = ?', [userId]);
    }
    const attendanceId = result.insertId;

    const insertedPlans = [];
    if (plans && plans.length) {
      for (let i = 0; i < plans.length; i++) {
        const [planResult] = await db.query(
          `INSERT INTO daily_plans (attendance_id, user_id, date, point_text, sort_order, is_additional, status)
           VALUES (?, ?, CURDATE(), ?, ?, 0, 'to_do')`,
          [attendanceId, userId, plans[i], i + 1]
        );
        insertedPlans.push({
          id: planResult.insertId,
          point_text: plans[i],
          sort_order: i + 1,
          is_additional: 0,
          status: 'to_do'
        });
      }
    }

    const [attendance] = await db.query('SELECT * FROM attendance WHERE id = ?', [attendanceId]);

    res.emitSocket('attendance:clockin', { attendance: attendance[0], plans: insertedPlans });
    return res.status(201).json({ attendance: attendance[0], plans: insertedPlans });
  } catch (err) {
    console.error('Clock in error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.clockOut = async (req, res) => {
  try {
    const userId = req.user.id;
    const { plans, additional } = req.body;

    const [records] = await db.query(
      'SELECT * FROM attendance WHERE user_id = ? AND date = CURDATE() AND clock_out IS NULL',
      [userId]
    );
    if (!records.length) {
      return res.status(400).json({ message: 'No active clock-in found for today' });
    }

    const attendance = records[0];
    const attendanceId = attendance.id;
    const now = new Date();

    // ── Enforce no active timers running (tasks, tickets, meetings, AFS) ────────
    const [activeTaskTimers] = await db.query(
      'SELECT id FROM task_active_timers WHERE user_id = ?',
      [userId]
    );
    const [activeTicketTimers] = await db.query(
      'SELECT id FROM ticket_active_timers WHERE user_id = ?',
      [userId]
    );
    const [activeMeetingTimers] = await db.query(
      'SELECT id FROM meeting_active_timers WHERE user_id = ?',
      [userId]
    );
    const [activeShootTimers] = await db.query(
      'SELECT id FROM shoot_active_timers WHERE user_id = ?',
      [userId]
    );
    const [activeAfs] = await db.query(
      'SELECT id FROM afs_logs WHERE user_id = ? AND end_time IS NULL',
      [userId]
    );

    if (activeTaskTimers.length > 0 || activeTicketTimers.length > 0 || activeMeetingTimers.length > 0 || activeShootTimers.length > 0 || activeAfs.length > 0) {
      return res.status(400).json({
        message: 'Cannot clock out while tasks, tickets, meetings, shoots, or AFS sessions are running. Please stop them first.'
      });
    }

    // ── Enforce no un-extended overdue tasks or tickets for primary assignee ───
    const [overdueTasks] = await db.query(
      `SELECT t.id FROM tasks t
       WHERE t.assigned_to = ?
         AND t.deleted = 0
         AND t.deadline IS NOT NULL
         AND t.deadline <= CURDATE()
         AND t.is_active NOT IN (2, 3, 4)
         AND NOT EXISTS (
           SELECT 1 FROM task_deadline_extension_requests er
           WHERE er.task_id = t.id AND er.status = 'pending' AND er.deleted = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM task_forward_requests fr
           WHERE fr.task_id = t.id AND fr.status = 'pending' AND fr.deleted = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM task_close_requests cr
           WHERE cr.task_id = t.id AND cr.status = 'pending' AND cr.deleted = 0
         )
         AND NOT (
           EXISTS (SELECT 1 FROM cycle_tasks ct WHERE ct.task_id = t.id)
           AND NOT EXISTS (
             SELECT 1 FROM cycle_tasks ct2
             JOIN service_cycles sc ON sc.id = ct2.cycle_id
             WHERE ct2.task_id = t.id AND sc.status NOT IN ('completed', 'skipped')
           )
         )
       LIMIT 1`,
      [userId]
    );

    const [overdueTickets] = await db.query(
      `SELECT tk.id FROM tickets tk
       WHERE tk.assigned_to = ?
         AND tk.due_date IS NOT NULL
         AND tk.due_date <= CURDATE()
         AND tk.status NOT IN ('resolved', 'closed', 'pending_done')
         AND tk.deleted = 0
         AND NOT EXISTS (
           SELECT 1 FROM ticket_deadline_extension_requests ter
           WHERE ter.ticket_id = tk.id AND ter.status = 'pending' AND ter.deleted = 0
         )
       LIMIT 1`,
      [userId]
    );

    if (overdueTasks.length > 0 || overdueTickets.length > 0) {
      return res.status(400).json({
        message: 'Cannot clock out with overdue tasks or tickets. Please request an extension first.'
      });
    }

    // ── Enforce Daily Update: one per assigned Project ▸ Service (when user has access) ──
    const pendingUpdates = await pendingDailyUpdates(userId);
    if (pendingUpdates.length) {
      return res.status(400).json({
        message: `Cannot clock out: Daily Update pending for ${pendingUpdates.map(dailyUpdate.serviceLabel).join(', ')}.`,
        missing_daily_journal: true,
        pending_daily_updates: pendingUpdates,
      });
    }


    // ── Calculate served time and clock out ────────────────────────────────────
    // Use effective_clock_in if set (First Day Joining case) so deficit is correct
    const [servedResult] = await db.query(
      `SELECT TIMESTAMPDIFF(SECOND, COALESCE(effective_clock_in, clock_in), NOW()) AS total_served
       FROM attendance WHERE id = ?`,
      [attendanceId]
    );
    const total_served_seconds = servedResult[0].total_served;

    const [afsResult] = await db.query(
      'SELECT COALESCE(SUM(duration_seconds), 0) AS total_afs FROM afs_logs WHERE attendance_id = ?',
      [attendanceId]
    );
    const total_afs_seconds = afsResult[0].total_afs;

    await db.query(
      'UPDATE attendance SET clock_out = NOW(), total_served_seconds = ?, total_afs_seconds = ? WHERE id = ?',
      [total_served_seconds, total_afs_seconds, attendanceId]
    );

    if (plans && plans.length) {
      for (const plan of plans) {
        await db.query(
          'UPDATE daily_plans SET status = ? WHERE id = ? AND user_id = ?',
          [plan.status, plan.id, userId]
        );
      }
    }

    if (additional && additional.length) {
      const [existingPlans] = await db.query(
        'SELECT MAX(sort_order) AS max_order FROM daily_plans WHERE attendance_id = ?',
        [attendanceId]
      );
      let sortOrder = (existingPlans[0].max_order || 0) + 1;
      for (const item of additional) {
        await db.query(
          `INSERT INTO daily_plans (attendance_id, user_id, date, point_text, sort_order, is_additional, status)
           VALUES (?, ?, CURDATE(), ?, ?, 1, ?)`,
          [attendanceId, userId, item.point_text, sortOrder++, item.status || 'completed']
        );
      }
    }

    const [updated] = await db.query('SELECT * FROM attendance WHERE id = ?', [attendanceId]);
    const [updatedPlans] = await db.query(
      'SELECT * FROM daily_plans WHERE attendance_id = ? ORDER BY sort_order',
      [attendanceId]
    );

    res.emitSocket('attendance:clockout', { attendance: updated[0], plans: updatedPlans });
    return res.json({ attendance: updated[0], plans: updatedPlans });
  } catch (err) {
    console.error('Clock out error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

function formatDurationHM(seconds) {
  const totalMins = Math.round((seconds || 0) / 60);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function toLocalDateStr(d) {
  const dateObj = (d instanceof Date) ? d : new Date(d);
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Core Helper: Calculate user's rolling productivity target and deficit status.
 * - Monday - Friday: 8 hours
 * - Saturday: 5 hours (or schedule setting)
 * - Sunday, Company Holidays, Approved Leaves: 0 hours
 * - Shortfall carries forward to the NEXT WORKING DAY (skipping Sundays/Holidays/Leaves).
 * - Refreshes to 0 on the 1st of every month.
 * - At month-end, flags that remaining deficit is deducted from salary on new month start.
 */
async function calculateProductivityTargetStatus(userId, inputDate = null) {
  let today = inputDate;
  let curDateObj;
  if (!today) {
    const [todayRow] = await db.query('SELECT CURDATE() AS curdate');
    curDateObj = todayRow[0]?.curdate ? new Date(todayRow[0].curdate) : new Date();
    today = toLocalDateStr(curDateObj);
  } else {
    curDateObj = new Date(today);
  }

  const curYear = curDateObj.getFullYear();
  const curMonth = curDateObj.getMonth(); // 0-indexed

  // Month start: 1st day of the current month
  const monthStart = `${curYear}-${String(curMonth + 1).padStart(2, '0')}-01`;

  // Yesterday date
  const yesterdayObj = new Date(curDateObj);
  yesterdayObj.setDate(yesterdayObj.getDate() - 1);
  const yesterday = toLocalDateStr(yesterdayObj);

  const isFirstDayOfMonth = (today === monthStart);

  // 1. Calculate previous net deficit / surplus up to yesterday (within current month only)
  let prevExpectedSeconds = 0;
  let prevCompletedSeconds = 0;
  let prevDeficitSeconds = 0;
  let prevSurplusSeconds = 0;

  if (!isFirstDayOfMonth && yesterday >= monthStart) {
    const { totalExpected: prevExpectedHours } = await getExpectedHoursForRange(monthStart, yesterday, userId);
    prevExpectedSeconds = Math.round((prevExpectedHours || 0) * 3600);

    const [prevTask] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, yesterday]
    );
    const [prevTicket] = await db.query(
      `SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs
       WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?`,
      [userId, monthStart, yesterday]
    );
    const [prevMeeting] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total FROM meeting_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, yesterday]
    );
    const [prevShoot] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total FROM shoot_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, yesterday]
    );

    const prevTaskSec = parseInt(prevTask[0].total) || 0;
    const prevTicketSec = (parseInt(prevTicket[0].total) || 0) * 60;
    const prevMeetingSec = parseInt(prevMeeting[0].total) || 0;
    const prevShootSec = parseInt(prevShoot[0].total) || 0;
    prevCompletedSeconds = prevTaskSec + prevTicketSec + prevMeetingSec + prevShootSec;

    if (prevCompletedSeconds < prevExpectedSeconds) {
      prevDeficitSeconds = prevExpectedSeconds - prevCompletedSeconds;
    } else {
      prevSurplusSeconds = prevCompletedSeconds - prevExpectedSeconds;
    }
  }

  // 2. Today's Base Target & Type
  const { totalExpected: todayBaseHours, dailyBreakdown: todayBd } = await getExpectedHoursForRange(today, today, userId);
  const todayBaseSeconds = Math.round((todayBaseHours || 0) * 3600);
  const todayType = todayBd[0]?.type || 'working';
  const isTodayWorkingDay = todayBaseSeconds > 0;

  // 3. Today's Effective Target (Base + Deficit, or minus Surplus)
  let todayEffectiveTargetSeconds = 0;
  if (isTodayWorkingDay) {
    if (prevDeficitSeconds > 0) {
      todayEffectiveTargetSeconds = todayBaseSeconds + prevDeficitSeconds;
    } else if (prevSurplusSeconds > 0) {
      todayEffectiveTargetSeconds = Math.max(0, todayBaseSeconds - prevSurplusSeconds);
    } else {
      todayEffectiveTargetSeconds = todayBaseSeconds;
    }
  } else {
    // Sunday, Holiday, or Approved Leave -> Base is 0h
    todayEffectiveTargetSeconds = 0;
  }

  // 4. Today's Productive Work (completed logs + live timers)
  const [taskToday] = await db.query(
    'SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs WHERE user_id = ? AND DATE(started_at) = ? AND ended_at IS NOT NULL AND duration > 0',
    [userId, today]
  );
  const [activeTask] = await db.query(
    'SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed FROM task_active_timers WHERE user_id = ? AND DATE(started_at) = ? ORDER BY started_at DESC LIMIT 1',
    [userId, today]
  );
  const taskTodaySec = (parseInt(taskToday[0].total) || 0) + (parseInt(activeTask[0]?.elapsed) || 0);

  const [ticketToday] = await db.query(
    'SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs WHERE user_id = ? AND DATE(created_at) = ?',
    [userId, today]
  );
  const ticketTodaySec = (parseInt(ticketToday[0].total) || 0) * 60;

  const [meetingToday] = await db.query(
    'SELECT COALESCE(SUM(duration), 0) AS total FROM meeting_time_logs WHERE user_id = ? AND DATE(started_at) = ? AND ended_at IS NOT NULL AND duration > 0',
    [userId, today]
  );
  const [activeMeeting] = await db.query(
    'SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed FROM meeting_active_timers WHERE user_id = ? AND DATE(started_at) = ? ORDER BY started_at DESC LIMIT 1',
    [userId, today]
  );
  const meetingTodaySec = (parseInt(meetingToday[0].total) || 0) + (parseInt(activeMeeting[0]?.elapsed) || 0);

  const [shootToday] = await db.query(
    'SELECT COALESCE(SUM(duration), 0) AS total FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) = ? AND ended_at IS NOT NULL AND duration > 0',
    [userId, today]
  );
  const [activeShoot] = await db.query(
    'SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed FROM shoot_active_timers WHERE user_id = ? AND DATE(started_at) = ? ORDER BY started_at DESC LIMIT 1',
    [userId, today]
  );
  const shootTodaySec = (parseInt(shootToday[0].total) || 0) + (parseInt(activeShoot[0]?.elapsed) || 0);

  const todayProductiveSeconds = taskTodaySec + ticketTodaySec + meetingTodaySec + shootTodaySec;

  // 5. Shortfall / Surplus calculation
  const todayShortfallSeconds = Math.max(0, todayEffectiveTargetSeconds - todayProductiveSeconds);
  const todaySurplusSeconds = Math.max(0, todayProductiveSeconds - todayEffectiveTargetSeconds);
  const isTargetAchieved = isTodayWorkingDay ? (todayShortfallSeconds === 0) : true;

  // 6. Next Working Day Detection (search next 14 days)
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const lastDayOfMonthObj = new Date(curYear, curMonth + 1, 0);
  const lastDayOfMonthStr = toLocalDateStr(lastDayOfMonthObj);

  let nextWorkingDay = null;
  const skippedDays = [];

  for (let i = 1; i <= 14; i++) {
    const checkDate = new Date(curDateObj);
    checkDate.setDate(checkDate.getDate() + i);
    const checkDateStr = toLocalDateStr(checkDate);
    const checkDayName = dayNames[checkDate.getDay()];

    const { totalExpected: checkHours, dailyBreakdown: checkBd } = await getExpectedHoursForRange(checkDateStr, checkDateStr, userId);

    if ((checkHours || 0) > 0) {
      nextWorkingDay = {
        date: checkDateStr,
        dayName: checkDayName,
        baseHours: checkHours,
        baseSeconds: Math.round(checkHours * 3600),
        isNextMonth: checkDate.getMonth() !== curMonth,
        isTomorrow: (i === 1),
      };
      break;
    } else {
      const type = checkBd[0]?.type || 'off';
      let reason = 'Weekly Off';
      if (type === 'holiday' || type === 'half_day_holiday') reason = 'Company Holiday';
      else if (type === 'on_leave' || type === 'half_leave') reason = 'Approved Leave';
      skippedDays.push({
        date: checkDateStr,
        dayName: checkDayName,
        reason,
        isTomorrow: (i === 1),
      });
    }
  }

  // 7. Month-End Determination
  const isCalendarMonthEnd = (today === lastDayOfMonthStr);
  const isNextWorkingInNextMonth = nextWorkingDay ? nextWorkingDay.isNextMonth : true;
  const isMonthEnd = isCalendarMonthEnd || isNextWorkingInNextMonth;

  let nextWorkingTargetSeconds = 0;
  if (nextWorkingDay && !isMonthEnd) {
    nextWorkingTargetSeconds = nextWorkingDay.baseSeconds + todayShortfallSeconds;
  }

  // 8. Human-friendly Messages
  let clockInMessage = '';
  if (isFirstDayOfMonth) {
    clockInMessage = 'Welcome to the new month! Your monthly balance starts fresh with 0h deficit.';
  } else if (!isTodayWorkingDay) {
    clockInMessage = `Today is ${todayType.replace('_', ' ')}. No mandatory productive hours required.`;
  } else if (prevDeficitSeconds > 0) {
    clockInMessage = `Includes ${formatDurationHM(prevDeficitSeconds)} pending deficit from previous working days.`;
  } else if (prevSurplusSeconds > 0) {
    clockInMessage = `You have ${formatDurationHM(prevSurplusSeconds)} surplus buffer!`;
  } else {
    clockInMessage = 'You are on track! Complete your standard target today.';
  }

  let clockOutMessage = '';
  if (isTargetAchieved) {
    clockOutMessage = `Today's target achieved! Great work today.`;
  } else if (isMonthEnd) {
    clockOutMessage = `Tomorrow is a new month! Your monthly balance will refresh to 0. The remaining ${formatDurationHM(todayShortfallSeconds)} deficit will be deducted from your salary.`;
  } else if (skippedDays.length > 0 && nextWorkingDay) {
    const tomorrowSkip = skippedDays.find((s) => s.isTomorrow);
    const skipDesc = tomorrowSkip ? `Tomorrow (${tomorrowSkip.dayName}) is ${tomorrowSkip.reason}.` : '';
    clockOutMessage = `${skipDesc ? skipDesc + ' ' : ''}Your ${formatDurationHM(todayShortfallSeconds)} shortfall carries forward to ${nextWorkingDay.dayName} (${nextWorkingDay.date}). ${nextWorkingDay.dayName}'s target will be ${formatDurationHM(nextWorkingTargetSeconds)}.`;
  } else if (nextWorkingDay) {
    clockOutMessage = `Your ${formatDurationHM(todayShortfallSeconds)} shortfall carries forward to Tomorrow (${nextWorkingDay.dayName}). Tomorrow's target will be ${formatDurationHM(nextWorkingTargetSeconds)}.`;
  }

  return {
    date: today,
    is_first_day_of_month: isFirstDayOfMonth,
    today_base_seconds: todayBaseSeconds,
    today_base_hours: todayBaseHours,
    today_type: todayType,
    is_today_working_day: isTodayWorkingDay,
    prev_deficit_seconds: prevDeficitSeconds,
    prev_surplus_seconds: prevSurplusSeconds,
    today_effective_target_seconds: todayEffectiveTargetSeconds,
    today_productive_seconds: todayProductiveSeconds,
    today_shortfall_seconds: todayShortfallSeconds,
    today_surplus_seconds: todaySurplusSeconds,
    is_target_achieved: isTargetAchieved,
    is_month_end: isMonthEnd,
    next_working_day: nextWorkingDay ? {
      ...nextWorkingDay,
      target_seconds: nextWorkingTargetSeconds,
    } : null,
    skipped_days: skippedDays,
    clock_in_message: clockInMessage,
    clock_out_message: clockOutMessage,
  };
}

exports.calculateProductivityTargetStatus = calculateProductivityTargetStatus;

exports.getProductivityTargetStatus = async (req, res) => {
  try {
    const userId = req.user.id;
    const { date } = req.query;
    const status = await calculateProductivityTargetStatus(userId, date || null);
    return res.json(status);
  } catch (err) {
    console.error('Get productivity target status error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.getToday = async (req, res) => {
  try {
    const userId = req.user.id;

    const [attendance] = await db.query(
      'SELECT * FROM attendance WHERE user_id = ? AND date = CURDATE()',
      [userId]
    );

    const [plans] = await db.query(
      'SELECT * FROM daily_plans WHERE user_id = ? AND date = CURDATE() ORDER BY sort_order',
      [userId]
    );

    const [activeAfs] = await db.query(
      'SELECT * FROM afs_logs WHERE user_id = ? AND end_time IS NULL ORDER BY start_time DESC LIMIT 1',
      [userId]
    );

    // Completed task timer segments today (from task_time_logs)
    const [taskTimerResult] = await db.query(
      'SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs WHERE user_id = ? AND DATE(started_at) = CURDATE() AND ended_at IS NOT NULL AND duration > 0',
      [userId]
    );
    // Currently running task timer — lives in task_active_timers (no log entry until stopped)
    const [activeTaskTimerResult] = await db.query(
      'SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed FROM task_active_timers WHERE user_id = ? AND DATE(started_at) = CURDATE() ORDER BY started_at DESC LIMIT 1',
      [userId]
    );
    const totalTaskSecondsToday = parseInt(taskTimerResult[0].total) + parseInt(activeTaskTimerResult[0]?.elapsed || 0);

    // Get today's ticket time
    const [ticketTimerResult] = await db.query(
      'SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs WHERE user_id = ? AND DATE(created_at) = CURDATE()',
      [userId]
    );

    // Get today's meeting time — completed timer sessions (from meeting_time_logs)
    const [meetingTimerResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total 
       FROM meeting_time_logs 
       WHERE user_id = ? AND DATE(started_at) = CURDATE() AND ended_at IS NOT NULL AND duration > 0`,
      [userId]
    );

    // Currently running meeting timer — lives in meeting_active_timers (no log entry until stopped)
    const [activeMeetingTimerResult] = await db.query(
      `SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed 
       FROM meeting_active_timers 
       WHERE user_id = ? AND DATE(started_at) = CURDATE() 
       ORDER BY started_at DESC LIMIT 1`,
      [userId]
    );
    const totalMeetingSecondsToday = parseInt(meetingTimerResult[0].total) + parseInt(activeMeetingTimerResult[0]?.elapsed || 0);

    // Completed shoot timer segments today (from shoot_time_logs)
    const [shootTimerResult] = await db.query(
      'SELECT COALESCE(SUM(duration), 0) AS total FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) = CURDATE() AND ended_at IS NOT NULL AND duration > 0',
      [userId]
    );
    // Currently running shoot timer — lives in shoot_active_timers (no log entry until stopped)
    const [activeShootTimerResult] = await db.query(
      'SELECT COALESCE(TIMESTAMPDIFF(SECOND, started_at, NOW()), 0) AS elapsed FROM shoot_active_timers WHERE user_id = ? AND DATE(started_at) = CURDATE() ORDER BY started_at DESC LIMIT 1',
      [userId]
    );
    const totalShootSecondsToday = parseInt(shootTimerResult[0].total) + parseInt(activeShootTimerResult[0]?.elapsed || 0);

    console.log('DEBUG CLOCK WIDGET:', {
      userId,
      taskSeconds: totalTaskSecondsToday,
      ticketMinutes: ticketTimerResult[0].total,
      meetingSeconds: totalMeetingSecondsToday,
      shootSeconds: totalShootSecondsToday,
      totalProductive: totalTaskSecondsToday + (ticketTimerResult[0].total * 60) + totalMeetingSecondsToday + totalShootSecondsToday
    });

    // Get today's schedule info (full/half/holiday)
    const today = new Date().toISOString().split('T')[0];
    const todaySchedule = await getExpectedHoursForDate(today);

    // Check if this user has no attendance records yet (first-ever day) or is_rejoining
    const [priorCount] = await db.query(
      'SELECT COUNT(*) AS cnt FROM attendance WHERE user_id = ?',
      [userId]
    );
    const [userFlagRows] = await db.query(
      'SELECT is_rejoining FROM users WHERE id = ?',
      [userId]
    );
    const isFirstDay = priorCount[0].cnt === 0 || userFlagRows[0]?.is_rejoining === 1;

    // Rolling daily productivity target status (with deficit carryover & month-end checks)
    const productivityStatus = await calculateProductivityTargetStatus(userId, today);

    return res.json({
      attendance: attendance[0] || null,
      plans,
      active_afs: activeAfs[0] || null,
      total_task_seconds: parseInt(totalTaskSecondsToday) || 0,
      total_ticket_seconds: (parseInt(ticketTimerResult[0].total) || 0) * 60,
      total_meeting_seconds: totalMeetingSecondsToday,
      total_shoot_seconds: parseInt(totalShootSecondsToday) || 0,
      today_schedule: todaySchedule,
      is_first_day: isFirstDay,
      productivity_status: productivityStatus,
    });
  } catch (err) {
    console.error('Get today error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.getMyWeek = async (req, res) => {
  try {
    const userId = req.user.id;

    const [weekRange] = await db.query(
      `SELECT DATE_SUB(CURDATE(), INTERVAL WEEKDAY(CURDATE()) DAY) AS week_start,
              DATE_ADD(DATE_SUB(CURDATE(), INTERVAL WEEKDAY(CURDATE()) DAY), INTERVAL 6 DAY) AS week_end`
    );
    const { week_start, week_end } = weekRange[0];

    // Only calculate up to today (not future days)
    const today = new Date();
    const endDateObj = new Date(Math.min(today, new Date(week_end)));
    const endDate = endDateObj.toISOString().split('T')[0];

    // Use the new schedule-aware calculation
    const { totalExpected, dailyBreakdown } = await getExpectedHoursForRange(week_start, endDate, userId);

    console.log('DEBUG WEEKLY TRACKER:', { week_start, endDate, totalExpected, days: dailyBreakdown.length, breakdown: dailyBreakdown });

    const [records] = await db.query(
      'SELECT * FROM attendance WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date',
      [userId, week_start, week_end]
    );

    // Calculate completed hours (productive time = task + ticket + meeting)
    const [taskTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs 
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
      [userId, week_start, endDate]
    );
    const [ticketTimeResult] = await db.query(
      `SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs 
       WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?`,
      [userId, week_start, endDate]
    );
    const [meetingTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total 
       FROM meeting_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0`,
      [userId, week_start, endDate]
    );
    const [shootTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total 
       FROM shoot_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0`,
      [userId, week_start, endDate]
    );

    const taskHours = (parseInt(taskTimeResult[0].total) || 0) / 3600;
    const ticketHours = (parseInt(ticketTimeResult[0].total) || 0) / 60;
    const meetingHours = (parseInt(meetingTimeResult[0].total) || 0) / 3600;
    const shootHours = (parseInt(shootTimeResult[0].total) || 0) / 3600;
    const completed = taskHours + ticketHours + meetingHours + shootHours;

    const required = totalExpected * 60; // Convert hours to minutes for frontend
    const completedMinutes = completed * 60;
    const remaining = Math.max(0, required - completedMinutes);
    const deficit = Math.max(0, required - completedMinutes);
    const surplus = completedMinutes > required ? completedMinutes - required : 0;

    const daily_breakdown = records.map(r => ({
      date: r.date,
      clock_in: r.clock_in,
      clock_out: r.clock_out,
      clock_in_status: r.clock_in_status,
      served_hours: (parseInt(r.total_served_seconds) || 0) / 3600
    }));

    return res.json({
      week_start, week_end,
      required: parseFloat(required.toFixed(2)),
      completed: parseFloat(completedMinutes.toFixed(2)),
      remaining: parseFloat(remaining.toFixed(2)),
      deficit: parseFloat(deficit.toFixed(2)),
      surplus: parseFloat(surplus.toFixed(2)),
      daily_breakdown,
      schedule_breakdown: dailyBreakdown
    });
  } catch (err) {
    console.error('Get my week error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.getMyMonth = async (req, res) => {
  try {
    const userId = req.user.id;

    const [records] = await db.query(
      `SELECT clock_in_status, COUNT(*) AS count FROM attendance
       WHERE user_id = ? AND MONTH(date) = MONTH(CURDATE()) AND YEAR(date) = YEAR(CURDATE())
       GROUP BY clock_in_status`,
      [userId]
    );

    const [leaveResult] = await db.query(
      `SELECT COALESCE(SUM(days), 0) AS leave_days FROM leaves
       WHERE user_id = ? AND status = 'approved' AND deleted = 0
       AND MONTH(from_date) = MONTH(CURDATE()) AND YEAR(from_date) = YEAR(CURDATE())`,
      [userId]
    );

    // Use schedule-aware working days calculation
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const startDate = monthStart.toISOString().split('T')[0];
    const endDate = now.toISOString().split('T')[0];

    const { dailyBreakdown } = await getExpectedHoursForRange(startDate, endDate, userId);
    // Count working days = days where expected_hours > 0
    const totalWorkingDays = dailyBreakdown.filter(d => d.expected_hours > 0).length;

    const statusCounts = { on_time: 0, grace: 0, late: 0 };
    for (const row of records) {
      if (statusCounts.hasOwnProperty(row.clock_in_status)) statusCounts[row.clock_in_status] = row.count;
    }

    const presentDays = statusCounts.on_time + statusCounts.grace + statusCounts.late;
    const leaveDays = leaveResult[0].leave_days;
    const absentDays = Math.max(0, totalWorkingDays - presentDays - leaveDays);

    return res.json({
      on_time: statusCounts.on_time,
      grace: statusCounts.grace,
      late: statusCounts.late,
      absent: absentDays,
      leave: leaveDays,
      total_working_days: totalWorkingDays
    });
  } catch (err) {
    console.error('Get my month error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/history?user_id=X&month=YYYY-MM
 * Returns attendance records with daily plans for a given month.
 * Employees can only view their own data. Admins can view any employee.
 */
exports.getHistory = async (req, res) => {
  try {
    const requestingUserId = req.user.id;
    let hasFullAccess = req.user.is_admin;
    if (!hasFullAccess) {
      const perms = await getUserModulePermission(req.user.id, 'attendance');
      if (perms.can_view >= 1 || perms.can_edit >= 1) {
        hasFullAccess = true;
      }
    }
    let { user_id, month, start_date, end_date } = req.query;

    // Users without attendance access can only see their own records
    if (!hasFullAccess || !user_id) {
      user_id = requestingUserId;
    }

    let startDate, endDate;

    // Support date range (start_date & end_date) or fallback to month
    if (start_date && end_date) {
      startDate = start_date;
      endDate = end_date;
    } else {
      // Parse month (YYYY-MM)
      if (!month || !/^\d{4}-\d{2}$/.test(month)) {
        const now = new Date();
        month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      }
      const [year, mon] = month.split('-');
      startDate = `${year}-${mon}-01`;
      const lastDay = new Date(parseInt(year), parseInt(mon), 0).getDate();
      endDate = `${year}-${mon}-${String(lastDay).padStart(2, '0')}`;
    }

    // If admin or user with attendance access requests all employees
    if (hasFullAccess && user_id === 'all') {
      const [users] = await db.query(
        'SELECT id, first_name, last_name, department, avatar_url FROM users WHERE is_active = 1 AND deleted = 0 ORDER BY first_name'
      );

      const [allRecords] = await db.query(
        `SELECT * FROM attendance WHERE date BETWEEN ? AND ? ORDER BY date DESC`,
        [startDate, endDate]
      );

      // Fetch approved leaves for all users in this month
      const [allLeaves] = await db.query(
        `SELECT user_id, leave_type, from_date, to_date, duration, reason
         FROM leaves WHERE status = 'approved' AND deleted = 0
         AND from_date <= ? AND to_date >= ?`,
        [endDate, startDate]
      );

      const [allPlans] = await db.query(
        `SELECT * FROM daily_plans WHERE date BETWEEN ? AND ? ORDER BY sort_order`,
        [startDate, endDate]
      );

      // Productive time queries for all users
      const [taskTimeLogs] = await db.query(
        `SELECT user_id, DATE(started_at) AS log_date, COALESCE(SUM(duration), 0) AS total_seconds
         FROM task_time_logs WHERE DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
         GROUP BY user_id, DATE(started_at)`,
        [startDate, endDate]
      );
      const [ticketTimeLogs] = await db.query(
        `SELECT user_id, DATE(created_at) AS log_date, COALESCE(SUM(minutes), 0) AS total_minutes
         FROM ticket_time_logs WHERE DATE(created_at) BETWEEN ? AND ?
         GROUP BY user_id, DATE(created_at)`,
        [startDate, endDate]
      );
      const [meetingTimeLogs] = await db.query(
        `SELECT COALESCE(mm.user_id, m.created_by) AS user_id, m.meeting_date AS log_date, COALESCE(SUM(TIMESTAMPDIFF(SECOND, m.start_time, m.end_time)), 0) AS total_seconds
         FROM meetings m
         LEFT JOIN meeting_members mm ON mm.meeting_id = m.id
         WHERE m.status = 'completed' AND m.deleted = 0 AND m.meeting_date BETWEEN ? AND ?
         GROUP BY COALESCE(mm.user_id, m.created_by), m.meeting_date`,
        [startDate, endDate]
      );
      const [shootTimeLogs] = await db.query(
        `SELECT user_id, DATE(started_at) AS log_date, COALESCE(SUM(duration), 0) AS total_seconds
         FROM shoot_time_logs WHERE DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
         GROUP BY user_id, DATE(started_at)`,
        [startDate, endDate]
      );

      // Build productive lookup: { 'userId_date': seconds }
      const productiveLookup = {};
      for (const row of taskTimeLogs) {
        const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
        const key = `${row.user_id}_${d}`;
        productiveLookup[key] = (productiveLookup[key] || 0) + (parseInt(row.total_seconds) || 0);
      }
      for (const row of ticketTimeLogs) {
        const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
        const key = `${row.user_id}_${d}`;
        productiveLookup[key] = (productiveLookup[key] || 0) + ((parseInt(row.total_minutes) || 0) * 60);
      }
      for (const row of meetingTimeLogs) {
        const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
        const key = `${row.user_id}_${d}`;
        productiveLookup[key] = (productiveLookup[key] || 0) + (parseInt(row.total_seconds) || 0);
      }
      for (const row of shootTimeLogs) {
        const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
        const key = `${row.user_id}_${d}`;
        productiveLookup[key] = (productiveLookup[key] || 0) + (parseInt(row.total_seconds) || 0);
      }

      // Group plans by attendance_id
      const plansByAttendance = {};
      for (const plan of allPlans) {
        if (!plansByAttendance[plan.attendance_id]) plansByAttendance[plan.attendance_id] = [];
        plansByAttendance[plan.attendance_id].push(plan);
      }

      // Group records by user
      const userMap = {};
      for (const u of users) {
        userMap[u.id] = { id: u.id, name: `${u.first_name} ${u.last_name}`, department: u.department, avatar_url: u.avatar_url || null, records: [] };
      }
      for (const record of allRecords) {
        if (!userMap[record.user_id]) continue;
        const dateStr = record.date instanceof Date ? record.date.toISOString().split('T')[0] : String(record.date).split('T')[0];
        const key = `${record.user_id}_${dateStr}`;
        userMap[record.user_id].records.push({
          ...record,
          plans: plansByAttendance[record.id] || [],
          productive_seconds: productiveLookup[key] || 0
        });
      }

      // Add leave days as virtual records
      for (const leave of allLeaves) {
        if (!userMap[leave.user_id]) continue;
        const leaveStart = new Date(leave.from_date instanceof Date ? leave.from_date : leave.from_date + 'T00:00:00');
        const leaveEnd = new Date(leave.to_date instanceof Date ? leave.to_date : leave.to_date + 'T00:00:00');
        const periodStart = new Date(startDate + 'T00:00:00');
        const periodEnd = new Date(endDate + 'T00:00:00');
        const effectiveStart = leaveStart < periodStart ? periodStart : leaveStart;
        const effectiveEnd = leaveEnd > periodEnd ? periodEnd : leaveEnd;

        for (let d = new Date(effectiveStart); d <= effectiveEnd; d.setDate(d.getDate() + 1)) {
          const dateStr = d.toISOString().split('T')[0];
          // Skip if there's already an attendance record for this date
          const alreadyHasRecord = userMap[leave.user_id].records.some(r => {
            const rDate = r.date instanceof Date ? r.date.toISOString().split('T')[0] : String(r.date).split('T')[0];
            return rDate === dateStr;
          });
          if (!alreadyHasRecord) {
            userMap[leave.user_id].records.push({
              id: `leave_${leave.user_id}_${dateStr}`,
              user_id: leave.user_id,
              date: dateStr,
              clock_in: null,
              clock_out: null,
              clock_in_status: 'leave',
              leave_type: leave.leave_type,
              leave_duration: leave.duration,
              leave_reason: leave.reason,
              late_reason: null,
              total_served_seconds: 0,
              total_afs_seconds: 0,
              plans: [],
              productive_seconds: 0
            });
          }
        }
      }

      // Sort each user's records by date descending
      for (const u of Object.values(userMap)) {
        u.records.sort((a, b) => {
          const dateA = a.date instanceof Date ? a.date.toISOString().split('T')[0] : String(a.date).split('T')[0];
          const dateB = b.date instanceof Date ? b.date.toISOString().split('T')[0] : String(b.date).split('T')[0];
          return dateB.localeCompare(dateA);
        });
      }

      // Only include users who have records
      const allEmployees = Object.values(userMap).filter(u => u.records.length > 0);

      return res.json({ mode: 'all', employees: allEmployees });
    }

    // Fetch attendance records
    const [records] = await db.query(
      `SELECT * FROM attendance WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC`,
      [user_id, startDate, endDate]
    );

    // Fetch all plans for this user and month in one query
    const [allPlans] = await db.query(
      `SELECT * FROM daily_plans WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY sort_order`,
      [user_id, startDate, endDate]
    );

    // Fetch productive time per day (tasks)
    const [taskTimeLogs] = await db.query(
      `SELECT DATE(started_at) AS log_date, COALESCE(SUM(duration), 0) AS total_seconds
       FROM task_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [user_id, startDate, endDate]
    );

    // Fetch productive time per day (tickets — stored in minutes)
    const [ticketTimeLogs] = await db.query(
      `SELECT DATE(created_at) AS log_date, COALESCE(SUM(minutes), 0) AS total_minutes
       FROM ticket_time_logs WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?
       GROUP BY DATE(created_at)`,
      [user_id, startDate, endDate]
    );

    // Fetch productive time per day (meetings — calculate from start/end)
    const [meetingTimeLogs] = await db.query(
      `SELECT m.meeting_date AS log_date, COALESCE(SUM(TIMESTAMPDIFF(SECOND, m.start_time, m.end_time)), 0) AS total_seconds
       FROM meetings m
       LEFT JOIN meeting_members mm ON mm.meeting_id = m.id
       WHERE (m.created_by = ? OR mm.user_id = ?)
       AND m.status = 'completed' AND m.deleted = 0
       AND m.meeting_date BETWEEN ? AND ?
       GROUP BY m.meeting_date`,
      [user_id, user_id, startDate, endDate]
    );

    // Fetch productive time per day (shoots)
    const [shootTimeLogs] = await db.query(
      `SELECT DATE(started_at) AS log_date, COALESCE(SUM(duration), 0) AS total_seconds
       FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [user_id, startDate, endDate]
    );

    // Build lookup maps for productive time by date
    const taskByDate = {};
    for (const row of taskTimeLogs) {
      const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
      taskByDate[d] = parseInt(row.total_seconds) || 0;
    }
    const ticketByDate = {};
    for (const row of ticketTimeLogs) {
      const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
      ticketByDate[d] = (parseInt(row.total_minutes) || 0) * 60; // convert to seconds
    }
    const meetingByDate = {};
    for (const row of meetingTimeLogs) {
      const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
      meetingByDate[d] = parseInt(row.total_seconds) || 0;
    }
    const shootByDate = {};
    for (const row of shootTimeLogs) {
      const d = row.log_date instanceof Date ? row.log_date.toISOString().split('T')[0] : String(row.log_date).split('T')[0];
      shootByDate[d] = parseInt(row.total_seconds) || 0;
    }

    // Group plans by attendance_id
    const plansByAttendance = {};
    for (const plan of allPlans) {
      if (!plansByAttendance[plan.attendance_id]) {
        plansByAttendance[plan.attendance_id] = [];
      }
      plansByAttendance[plan.attendance_id].push(plan);
    }

    // Attach plans and productive time to each record
    const enrichedRecords = records.map(record => {
      const dateStr = record.date instanceof Date ? record.date.toISOString().split('T')[0] : String(record.date).split('T')[0];
      const productiveSeconds = (taskByDate[dateStr] || 0) + (ticketByDate[dateStr] || 0) + (meetingByDate[dateStr] || 0) + (shootByDate[dateStr] || 0);
      return {
        ...record,
        plans: plansByAttendance[record.id] || [],
        productive_seconds: productiveSeconds
      };
    });

    // Fetch approved leaves for this user in this month
    const [userLeaves] = await db.query(
      `SELECT leave_type, from_date, to_date, duration, reason
       FROM leaves WHERE user_id = ? AND status = 'approved' AND deleted = 0
       AND from_date <= ? AND to_date >= ?`,
      [user_id, endDate, startDate]
    );

    // Add leave days as virtual records
    for (const leave of userLeaves) {
      const leaveStart = new Date(leave.from_date instanceof Date ? leave.from_date : leave.from_date + 'T00:00:00');
      const leaveEnd = new Date(leave.to_date instanceof Date ? leave.to_date : leave.to_date + 'T00:00:00');
      const periodStart = new Date(startDate + 'T00:00:00');
      const periodEnd = new Date(endDate + 'T00:00:00');
      const effectiveStart = leaveStart < periodStart ? periodStart : leaveStart;
      const effectiveEnd = leaveEnd > periodEnd ? periodEnd : leaveEnd;

      for (let d = new Date(effectiveStart); d <= effectiveEnd; d.setDate(d.getDate() + 1)) {
        const dateStr = d.toISOString().split('T')[0];
        // Skip if there's already an attendance record for this date
        const alreadyHasRecord = enrichedRecords.some(r => {
          const rDate = r.date instanceof Date ? r.date.toISOString().split('T')[0] : String(r.date).split('T')[0];
          return rDate === dateStr;
        });
        if (!alreadyHasRecord) {
          enrichedRecords.push({
            id: `leave_${user_id}_${dateStr}`,
            user_id: parseInt(user_id),
            date: dateStr,
            clock_in: null,
            clock_out: null,
            clock_in_status: 'leave',
            leave_type: leave.leave_type,
            leave_duration: leave.duration,
            leave_reason: leave.reason,
            late_reason: null,
            total_served_seconds: 0,
            total_afs_seconds: 0,
            plans: [],
            productive_seconds: 0
          });
        }
      }
    }

    // Sort by date descending
    enrichedRecords.sort((a, b) => {
      const dateA = a.date instanceof Date ? a.date.toISOString().split('T')[0] : String(a.date).split('T')[0];
      const dateB = b.date instanceof Date ? b.date.toISOString().split('T')[0] : String(b.date).split('T')[0];
      return dateB.localeCompare(dateA);
    });

    return res.json({ records: enrichedRecords });
  } catch (err) {
    console.error('Get attendance history error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.afsStart = async (req, res) => {
  try {
    const userId = req.user.id;

    const [attendance] = await db.query(
      'SELECT * FROM attendance WHERE user_id = ? AND date = CURDATE() AND clock_out IS NULL',
      [userId]
    );
    if (!attendance.length) {
      return res.status(400).json({ message: 'Must be clocked in to start AFS' });
    }
    const attendanceId = attendance[0].id;

    const [activeAfs] = await db.query(
      'SELECT id FROM afs_logs WHERE user_id = ? AND end_time IS NULL',
      [userId]
    );
    if (activeAfs.length) {
      return res.status(400).json({ message: 'An AFS session is already active' });
    }

    // ── Pause the user's active task timer (freeze, don't save log) ──────
    let pausedTask = null;
    const [activeTimer] = await db.query(
      `SELECT tat.task_id, tat.started_at, t.title
       FROM task_active_timers tat
       JOIN tasks t ON t.id = tat.task_id
       WHERE tat.user_id = ?`,
      [userId]
    );

    if (activeTimer.length > 0) {
      const timer = activeTimer[0];
      pausedTask = { task_id: timer.task_id, task_title: timer.title };
    } else {
      // Fallback: check legacy timer_started_at
      const [runningTasks] = await db.query(
        'SELECT id, title, timer_started_at FROM tasks WHERE assigned_to = ? AND timer_started_at IS NOT NULL AND deleted = 0',
        [userId]
      );
      if (runningTasks.length) {
        pausedTask = { task_id: runningTasks[0].id, task_title: runningTasks[0].title };
      }
    }

    // ── Pause the user's active ticket timer ─────────────────────────────
    let pausedTicket = null;
    const [activeTicketTimer] = await db.query(
      `SELECT tat.ticket_id, tat.started_at, t.title
       FROM ticket_active_timers tat
       JOIN tickets t ON t.id = tat.ticket_id
       WHERE tat.user_id = ?`,
      [userId]
    );

    if (activeTicketTimer.length > 0) {
      const timer = activeTicketTimer[0];
      pausedTicket = { ticket_id: timer.ticket_id, ticket_title: timer.title };
    }

    // ── Pause the user's active meeting timer ────────────────────────────
    let pausedMeeting = null;
    const [activeMeetingTimer] = await db.query(
      `SELECT mat.meeting_id, mat.started_at, m.title
       FROM meeting_active_timers mat
       JOIN meetings m ON m.id = mat.meeting_id
       WHERE mat.user_id = ?`,
      [userId]
    );

    if (activeMeetingTimer.length > 0) {
      const timer = activeMeetingTimer[0];
      pausedMeeting = { meeting_id: timer.meeting_id, meeting_title: timer.title };
    }

    const [result] = await db.query(
      'INSERT INTO afs_logs (user_id, attendance_id, start_time, paused_task_id, paused_ticket_id, paused_meeting_id) VALUES (?, ?, NOW(), ?, ?, ?)',
      [userId, attendanceId, pausedTask?.task_id || null, pausedTicket?.ticket_id || null, pausedMeeting?.meeting_id || null]
    );

    const [afsLog] = await db.query('SELECT * FROM afs_logs WHERE id = ?', [result.insertId]);

    return res.status(201).json({ afs_log: afsLog[0], paused_task: pausedTask, paused_ticket: pausedTicket, paused_meeting: pausedMeeting });
  } catch (err) {
    console.error('AFS start error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.afsEnd = async (req, res) => {
  try {
    const userId = req.user.id;

    const [activeAfs] = await db.query(
      'SELECT * FROM afs_logs WHERE user_id = ? AND end_time IS NULL ORDER BY start_time DESC LIMIT 1',
      [userId]
    );
    if (!activeAfs.length) {
      return res.status(400).json({ message: 'No active AFS session found' });
    }

    const afsLog = activeAfs[0];

    await db.query(
      'UPDATE afs_logs SET end_time = NOW(), duration_seconds = TIMESTAMPDIFF(SECOND, start_time, NOW()) WHERE id = ?',
      [afsLog.id]
    );

    const [updatedAfs] = await db.query('SELECT * FROM afs_logs WHERE id = ?', [afsLog.id]);
    const duration_seconds = updatedAfs[0].duration_seconds;

    await db.query(
      'UPDATE attendance SET total_afs_seconds = total_afs_seconds + ? WHERE id = ?',
      [duration_seconds, afsLog.attendance_id]
    );

    // ── Auto-resume the paused task timer (shift started_at forward by AFS duration) ──
    let resumedTask = null;
    if (afsLog.paused_task_id) {
      // Check the task is still active
      const [taskCheck] = await db.query(
        'SELECT id, title, is_active FROM tasks WHERE id = ? AND deleted = 0 AND is_active = 1',
        [afsLog.paused_task_id]
      );

      if (taskCheck.length > 0) {
        // Check if the user's timer is still in task_active_timers (it should be — we didn't remove it on AFS start)
        const [existingTimer] = await db.query(
          'SELECT * FROM task_active_timers WHERE task_id = ? AND user_id = ?',
          [afsLog.paused_task_id, userId]
        );

        if (existingTimer.length > 0) {
          // Shift started_at forward by AFS duration so elapsed time skips the break
          await db.query(
            'UPDATE task_active_timers SET started_at = DATE_ADD(started_at, INTERVAL ? SECOND) WHERE task_id = ? AND user_id = ?',
            [duration_seconds, afsLog.paused_task_id, userId]
          );
        } else {
          // Timer was removed (shouldn't happen, but handle gracefully) — restart it
          const now = new Date();
          await db.query(
            'INSERT IGNORE INTO task_active_timers (task_id, user_id, started_at) VALUES (?, ?, ?)',
            [afsLog.paused_task_id, userId, now]
          );
          await db.query(
            'UPDATE tasks SET timer_started_at = ? WHERE id = ? AND timer_started_at IS NULL',
            [now, afsLog.paused_task_id]
          );
        }

        resumedTask = { task_id: taskCheck[0].id, task_title: taskCheck[0].title };
      }
    }

    // ── Auto-resume the paused ticket timer (shift started_at forward by AFS duration) ──
    let resumedTicket = null;
    if (afsLog.paused_ticket_id) {
      const [ticketCheck] = await db.query(
        'SELECT id, title, status FROM tickets WHERE id = ? AND deleted = 0 AND status NOT IN ("resolved","closed")',
        [afsLog.paused_ticket_id]
      );

      if (ticketCheck.length > 0) {
        const [existingTimer] = await db.query(
          'SELECT * FROM ticket_active_timers WHERE ticket_id = ? AND user_id = ?',
          [afsLog.paused_ticket_id, userId]
        );

        if (existingTimer.length > 0) {
          // Shift started_at forward by AFS duration so elapsed time skips the break
          await db.query(
            'UPDATE ticket_active_timers SET started_at = DATE_ADD(started_at, INTERVAL ? SECOND) WHERE ticket_id = ? AND user_id = ?',
            [duration_seconds, afsLog.paused_ticket_id, userId]
          );
        } else {
          // Timer was removed — restart it
          const now = new Date();
          await db.query(
            'INSERT IGNORE INTO ticket_active_timers (ticket_id, user_id, started_at) VALUES (?, ?, ?)',
            [afsLog.paused_ticket_id, userId, now]
          );
          await db.query(
            'UPDATE tickets SET timer_started_at = ? WHERE id = ? AND timer_started_at IS NULL',
            [now, afsLog.paused_ticket_id]
          );
        }

        resumedTicket = { ticket_id: ticketCheck[0].id, ticket_title: ticketCheck[0].title };
      }
    }

    // ── Auto-resume the paused meeting timer (shift started_at forward by AFS duration) ──
    let resumedMeeting = null;
    if (afsLog.paused_meeting_id) {
      const [meetingCheck] = await db.query(
        'SELECT id, title, status FROM meetings WHERE id = ? AND deleted = 0 AND status NOT IN ("completed","cancelled")',
        [afsLog.paused_meeting_id]
      );

      if (meetingCheck.length > 0) {
        const [existingTimer] = await db.query(
          'SELECT * FROM meeting_active_timers WHERE meeting_id = ? AND user_id = ?',
          [afsLog.paused_meeting_id, userId]
        );

        if (existingTimer.length > 0) {
          // Shift started_at forward by AFS duration so elapsed time skips the break
          await db.query(
            'UPDATE meeting_active_timers SET started_at = DATE_ADD(started_at, INTERVAL ? SECOND) WHERE meeting_id = ? AND user_id = ?',
            [duration_seconds, afsLog.paused_meeting_id, userId]
          );
        } else {
          // Timer was removed — restart it
          const now = new Date();
          await db.query(
            'INSERT IGNORE INTO meeting_active_timers (meeting_id, user_id, started_at) VALUES (?, ?, ?)',
            [afsLog.paused_meeting_id, userId, now]
          );
          await db.query(
            'UPDATE meetings SET timer_started_at = ? WHERE id = ? AND timer_started_at IS NULL',
            [now, afsLog.paused_meeting_id]
          );
        }

        resumedMeeting = { meeting_id: meetingCheck[0].id, meeting_title: meetingCheck[0].title };
      }
    }

    return res.json({ afs_log: updatedAfs[0], resumed_task: resumedTask, resumed_ticket: resumedTicket, resumed_meeting: resumedMeeting });
  } catch (err) {
    console.error('AFS end error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.adminGetToday = async (req, res) => {
  try {
    const [users] = await db.query(
      `SELECT u.id, u.first_name, u.last_name, u.department, u.designation, u.avatar_url,
              a.id AS attendance_id, a.clock_in, a.clock_out, a.clock_in_status, a.total_served_seconds, a.total_afs_seconds,
              MAX(l.id) AS leave_id, MAX(l.leave_type) AS leave_type,
              MAX(l.duration = 'full_day') AS leave_is_full_day, MAX(l.duration) AS leave_duration,
              MAX(t.id) AS current_task_id, MAX(t.title) AS current_task_title,
              MAX(afs.id) AS active_afs_id, MAX(afs.start_time) AS afs_start_time
       FROM users u
       LEFT JOIN attendance a ON a.user_id = u.id AND a.date = CURDATE()
       LEFT JOIN leaves l ON l.user_id = u.id AND l.status = 'approved' AND l.deleted = 0
         AND CURDATE() BETWEEN l.from_date AND l.to_date
       LEFT JOIN task_active_timers tat ON tat.user_id = u.id
       LEFT JOIN tasks t ON t.id = tat.task_id AND t.deleted = 0
       LEFT JOIN afs_logs afs ON afs.user_id = u.id AND afs.end_time IS NULL
       WHERE u.is_active = 1 AND u.deleted = 0 AND u.is_admin = 0 AND (u.role_id IS NULL OR u.role_id NOT IN (SELECT id FROM roles WHERE is_executive = 1))
       GROUP BY u.id, u.first_name, u.last_name, u.department, u.designation,
                a.id, a.clock_in, a.clock_out, a.clock_in_status, a.total_served_seconds, a.total_afs_seconds
       ORDER BY u.first_name`
    );

    // Fetch productive time (tasks)
    const [taskLogs] = await db.query(
      `SELECT user_id, COALESCE(SUM(duration), 0) AS total_seconds
       FROM task_time_logs WHERE DATE(started_at) = CURDATE() GROUP BY user_id`
    );
    const taskMap = {};
    for (const r of taskLogs) taskMap[r.user_id] = parseInt(r.total_seconds) || 0;

    // Fetch productive time (tickets)
    const [ticketLogs] = await db.query(
      `SELECT user_id, COALESCE(SUM(minutes), 0) AS total_minutes
       FROM ticket_time_logs WHERE DATE(created_at) = CURDATE() GROUP BY user_id`
    );
    const ticketMap = {};
    for (const r of ticketLogs) ticketMap[r.user_id] = (parseInt(r.total_minutes) || 0) * 60;

    // Fetch productive time (meetings) — use actual timer logs, not scheduled times
    const [meetingLogs] = await db.query(
      `SELECT user_id, COALESCE(SUM(duration), 0) AS total_seconds
       FROM meeting_time_logs
       WHERE DATE(started_at) = CURDATE() AND ended_at IS NOT NULL AND duration > 0
       GROUP BY user_id`
    );
    const meetingMap = {};
    for (const r of meetingLogs) meetingMap[r.user_id] = parseInt(r.total_seconds) || 0;

    // Fetch productive time (shoots)
    const [shootLogs] = await db.query(
      `SELECT user_id, COALESCE(SUM(duration), 0) AS total_seconds
       FROM shoot_time_logs WHERE DATE(started_at) = CURDATE() GROUP BY user_id`
    );
    const shootMap = {};
    for (const r of shootLogs) shootMap[r.user_id] = parseInt(r.total_seconds) || 0;

    // Fetch current active meetings (user has punched into a meeting)
    const [activeMeetings] = await db.query(
      `SELECT mat.user_id, mat.meeting_id, m.title
       FROM meeting_active_timers mat
       JOIN meetings m ON m.id = mat.meeting_id AND m.deleted = 0
       WHERE DATE(mat.started_at) = CURDATE()`
    );
    const activeMeetingMap = {};
    for (const r of activeMeetings) {
      if (!activeMeetingMap[r.user_id]) {
        activeMeetingMap[r.user_id] = { id: r.meeting_id, title: r.title };
      }
    }

    // Fetch current active tickets (user has punched into a ticket)
    const [activeTickets] = await db.query(
      `SELECT tat.user_id, tat.ticket_id, t.title
       FROM ticket_active_timers tat
       JOIN tickets t ON t.id = tat.ticket_id
       WHERE tat.user_id IS NOT NULL
       ORDER BY tat.started_at DESC`
    );
    const activeTicketMap = {};
    for (const r of activeTickets) {
      if (!activeTicketMap[r.user_id]) {
        activeTicketMap[r.user_id] = { id: r.ticket_id, title: r.title };
      }
    }

    const team = users.map(u => {
      const rawProductive = (taskMap[u.id] || 0) + (ticketMap[u.id] || 0) + (meetingMap[u.id] || 0) + (shootMap[u.id] || 0);
      const productive_seconds = Math.min(rawProductive, u.total_served_seconds || 0);
      return {
        id: u.id,
        name: u.first_name + ' ' + u.last_name,
        avatar_url: u.avatar_url || null,
        department: u.department,
        designation: u.designation,
        clocked_in: !!u.attendance_id,
        clock_in: u.clock_in,
        clock_out: u.clock_out,
        clock_in_status: u.clock_in_status,
        total_served_seconds: u.total_served_seconds,
        productive_seconds,
        on_leave: !!u.leave_id,
        leave_type: u.leave_type,
        leave_duration: u.leave_id ? (u.leave_is_full_day ? 'full_day' : u.leave_duration) : null,
        current_task: u.current_task_id ? { id: u.current_task_id, title: u.current_task_title } : null,
        current_meeting: activeMeetingMap[u.id] || null,
        current_ticket: activeTicketMap[u.id] || null,
        afs_active: !!u.active_afs_id,
        afs_start_time: u.afs_start_time
      };
    });

    return res.json(team);
  } catch (err) {
    console.error('Admin get today error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.adminWeekReport = async (req, res) => {
  try {
    const [weekRange] = await db.query(
      `SELECT DATE_SUB(CURDATE(), INTERVAL WEEKDAY(CURDATE()) DAY) AS week_start,
              DATE_ADD(DATE_SUB(CURDATE(), INTERVAL WEEKDAY(CURDATE()) DAY), INTERVAL 6 DAY) AS week_end`
    );
    const { week_start, week_end } = weekRange[0];

    const [users] = await db.query(
      'SELECT id, first_name, last_name, department FROM users WHERE is_active = 1 AND deleted = 0 AND is_admin = 0 AND (role_id IS NULL OR role_id NOT IN (SELECT id FROM roles WHERE is_executive = 1))'
    );

    // Only calculate up to today
    const today = new Date();
    const endDateObj = new Date(Math.min(today, new Date(week_end)));
    const endDate = endDateObj.toISOString().split('T')[0];

    const report = [];

    for (const user of users) {
      // Use schedule-aware calculation with leave deduction
      const { totalExpected } = await getExpectedHoursForRange(week_start, endDate, user.id);

      // Calculate productive hours (tasks + tickets + meetings)
      const [taskTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs 
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, week_start, endDate]
      );
      const [ticketTimeResult] = await db.query(
        `SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs 
         WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?`,
        [user.id, week_start, endDate]
      );
      const [meetingTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total 
         FROM meeting_time_logs
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, week_start, endDate]
      );
      const [shootTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total 
         FROM shoot_time_logs
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, week_start, endDate]
      );

      const taskHours = taskTimeResult[0].total / 3600;
      const ticketHours = ticketTimeResult[0].total / 60;
      const meetingHours = meetingTimeResult[0].total / 3600;
      const shootHours = shootTimeResult[0].total / 3600;
      const completed = taskHours + ticketHours + meetingHours + shootHours;

      const deficit = Math.max(0, totalExpected - completed);
      const surplus = completed > totalExpected ? completed - totalExpected : 0;

      report.push({
        user_id: user.id,
        name: user.first_name + ' ' + user.last_name,
        department: user.department,
        required: parseFloat(totalExpected.toFixed(2)),
        completed: parseFloat(completed.toFixed(2)),
        deficit: parseFloat(deficit.toFixed(2)),
        surplus: parseFloat(surplus.toFixed(2)),
        task_hours: parseFloat(taskHours.toFixed(2)),
        ticket_hours: parseFloat(ticketHours.toFixed(2)),
        meeting_hours: parseFloat(meetingHours.toFixed(2)),
        shoot_hours: parseFloat(shootHours.toFixed(2))
      });
    }

    report.sort((a, b) => b.deficit - a.deficit);

    return res.json({ week_start, week_end, report });
  } catch (err) {
    console.error('Admin week report error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.adminGetPlans = async (req, res) => {
  try {
    const { userId, date } = req.params;

    const [attendance] = await db.query(
      'SELECT * FROM attendance WHERE user_id = ? AND date = ?',
      [userId, date]
    );

    const [plans] = await db.query(
      'SELECT * FROM daily_plans WHERE user_id = ? AND date = ? ORDER BY sort_order',
      [userId, date]
    );

    return res.json({ attendance: attendance[0] || null, plans });
  } catch (err) {
    console.error('Admin get plans error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.getSettings = async (req, res) => {
  try {
    const [settings] = await db.query('SELECT * FROM attendance_settings WHERE id = 1');
    return res.json(settings[0] || {});
  } catch (err) {
    console.error('Get settings error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const { shift_start_time, grace_period_minutes, work_hours_per_day, lunch_duration_minutes, required_productive_hours, week_start_day, auto_clock_out_enabled } = req.body;

    const fields = [];
    const params = [];

    if (shift_start_time !== undefined) { fields.push('shift_start_time = ?'); params.push(shift_start_time); }
    if (grace_period_minutes !== undefined) { fields.push('grace_period_minutes = ?'); params.push(grace_period_minutes); }
    if (work_hours_per_day !== undefined) { fields.push('work_hours_per_day = ?'); params.push(work_hours_per_day); }
    if (lunch_duration_minutes !== undefined) { fields.push('lunch_duration_minutes = ?'); params.push(lunch_duration_minutes); }
    if (required_productive_hours !== undefined) { fields.push('required_productive_hours = ?'); params.push(required_productive_hours); }
    if (week_start_day !== undefined) { fields.push('week_start_day = ?'); params.push(week_start_day); }
    if (auto_clock_out_enabled !== undefined) { fields.push('auto_clock_out_enabled = ?'); params.push(auto_clock_out_enabled); }

    if (!fields.length) return res.status(400).json({ message: 'No fields to update' });

    await db.query(`UPDATE attendance_settings SET ${fields.join(', ')} WHERE id = 1`, params);

    const [settings] = await db.query('SELECT * FROM attendance_settings WHERE id = 1');
    return res.json(settings[0]);
  } catch (err) {
    console.error('Update settings error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/check-running-timers
 * Check if user has any running timers (tasks, tickets, meetings, AFS) before clock-out
 */
exports.checkRunningTimers = async (req, res) => {
  try {
    const userId = req.user.id;

    // Check active task timers
    const [taskTimers] = await db.query(
      `SELECT tat.id, tat.task_id, tat.started_at, t.title AS task_title, t.task_id_code
       FROM task_active_timers tat
       JOIN tasks t ON t.id = tat.task_id
       WHERE tat.user_id = ?`,
      [userId]
    );

    // Check active ticket timers
    const [ticketTimers] = await db.query(
      `SELECT tt.id, tt.ticket_id, tt.started_at, tk.title AS ticket_title, tk.ticket_id_code
       FROM ticket_active_timers tt
       JOIN tickets tk ON tk.id = tt.ticket_id
       WHERE tt.user_id = ?`,
      [userId]
    );

    // Check active meeting timers
    const [meetingTimers] = await db.query(
      `SELECT mat.id, mat.meeting_id, mat.started_at, m.title AS meeting_title
       FROM meeting_active_timers mat
       JOIN meetings m ON m.id = mat.meeting_id
       WHERE mat.user_id = ?`,
      [userId]
    );

    // Check active AFS
    const [activeAfs] = await db.query(
      `SELECT id, start_time FROM afs_logs WHERE user_id = ? AND end_time IS NULL`,
      [userId]
    );

    const hasRunningTimers = taskTimers.length > 0 || ticketTimers.length > 0 || meetingTimers.length > 0 || activeAfs.length > 0;
    const hasActiveAfs = activeAfs.length > 0;

    return res.json({
      has_running_timers: hasRunningTimers,
      has_active_afs: hasActiveAfs,
      task_timers: taskTimers,
      ticket_timers: ticketTimers,
      meeting_timers: meetingTimers,
      active_afs: activeAfs[0] || null
    });
  } catch (err) {
    console.error('Check running timers error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/check-overdue-tasks
 * Returns tasks and tickets that are overdue and have no pending extension request.
 * Applies only to the primary assignee.
 * Used to block clock-out until the user submits extension requests.
 */
exports.checkOverdueTasks = async (req, res) => {
  try {
    const userId = req.user.id;

    // Fetch tasks assigned to this user that are overdue (deadline <= TODAY) and not completed/rejected.
    // Exclude tasks that already have a pending extension, forward, or close request.
    // Also exclude tasks that are ONLY linked to completed/skipped cycles.
    const [overdueTasks] = await db.query(
      `SELECT
         t.id,
         t.title,
         t.deadline,
         t.task_id_code,
         CASE
           WHEN EXISTS (
             SELECT 1 FROM task_deadline_extension_requests er
             WHERE er.task_id = t.id AND er.status = 'pending' AND er.deleted = 0
           ) THEN 'extension'
           WHEN EXISTS (
             SELECT 1 FROM task_forward_requests fr
             WHERE fr.task_id = t.id AND fr.status = 'pending' AND fr.deleted = 0
           ) THEN 'forward'
           WHEN EXISTS (
             SELECT 1 FROM task_close_requests cr
             WHERE cr.task_id = t.id AND cr.status = 'pending' AND cr.deleted = 0
           ) THEN 'close'
           ELSE NULL
         END AS pending_request_type
       FROM tasks t
       WHERE t.assigned_to = ?
         AND t.deleted = 0
         AND t.deadline IS NOT NULL
         AND t.deadline <= CURDATE()
         AND t.is_active NOT IN (2, 3, 4)
         AND NOT EXISTS (
           SELECT 1 FROM task_deadline_extension_requests er
           WHERE er.task_id = t.id AND er.status = 'pending' AND er.deleted = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM task_forward_requests fr
           WHERE fr.task_id = t.id AND fr.status = 'pending' AND fr.deleted = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM task_close_requests cr
           WHERE cr.task_id = t.id AND cr.status = 'pending' AND cr.deleted = 0
         )
         AND NOT (
           EXISTS (
             SELECT 1 FROM cycle_tasks ct WHERE ct.task_id = t.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM cycle_tasks ct2
             JOIN service_cycles sc ON sc.id = ct2.cycle_id
             WHERE ct2.task_id = t.id
               AND sc.status NOT IN ('completed', 'skipped')
           )
         )`,
      [userId]
    );

    // Fetch tickets assigned to this user that are overdue (due_date <= TODAY) and not resolved/closed.
    // Exclude tickets that already have a pending extension request.
    const [overdueTickets] = await db.query(
      `SELECT
         tk.id,
         tk.title,
         tk.due_date,
         tk.ticket_id_code,
         CASE
           WHEN EXISTS (
             SELECT 1 FROM ticket_deadline_extension_requests ter
             WHERE ter.ticket_id = tk.id AND ter.status = 'pending' AND ter.deleted = 0
           ) THEN 'extension'
           WHEN tk.status = 'pending_done' THEN 'mark_done'
           ELSE NULL
         END AS pending_request_type
       FROM tickets tk
       WHERE tk.assigned_to = ?
         AND tk.due_date IS NOT NULL
         AND tk.due_date <= CURDATE()
         AND tk.status NOT IN ('resolved', 'closed', 'pending_done')
         AND tk.deleted = 0
         AND NOT EXISTS (
           SELECT 1 FROM ticket_deadline_extension_requests ter
           WHERE ter.ticket_id = tk.id
             AND ter.status = 'pending'
             AND ter.deleted = 0
         )`,
      [userId]
    );

    // Daily Update services still pending today (one per assigned Project ▸ Service)
    const pendingUpdates = await pendingDailyUpdates(userId);
    const missingDailyJournal = pendingUpdates.length > 0;

    return res.json({
      has_overdue: overdueTasks.length > 0 || overdueTickets.length > 0 || missingDailyJournal,
      overdue_tasks: overdueTasks,
      overdue_tickets: overdueTickets,
      missing_daily_journal: missingDailyJournal,
      pending_daily_updates: pendingUpdates,
    });
  } catch (err) {
    console.error('Check overdue tasks error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/attendance/force-clock-out
 * Disabled: Users must manually stop running activities and submit extensions.
 */
exports.forceClockOut = async (req, res) => {
  return res.status(400).json({
    message: 'Cannot force clock out. Please manually stop running activities and submit deadline extension requests.'
  });
};

/**
 * GET /api/attendance/check-auto-clockout
 * Check if yesterday had an auto clock-out (for next-day prompt)
 */
exports.checkAutoClockOut = async (req, res) => {
  try {
    const userId = req.user.id;

    const [records] = await db.query(
      `SELECT id, date, clock_in, clock_out, auto_clock_out, corrected_clock_out
       FROM attendance
       WHERE user_id = ? AND auto_clock_out = 1 AND corrected_clock_out IS NULL
       AND date >= DATE_SUB(CURDATE(), INTERVAL 3 DAY)
       ORDER BY date DESC LIMIT 1`,
      [userId]
    );

    if (records.length === 0) {
      return res.json({ needs_correction: false });
    }

    const record = records[0];
    return res.json({
      needs_correction: true,
      attendance_id: record.id,
      date: record.date,
      clock_in: record.clock_in,
      clock_out: record.clock_out
    });
  } catch (err) {
    console.error('Check auto clock-out error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/attendance/correct-clockout
 * User submits their actual clock-out time after auto clock-out
 */
exports.correctClockOut = async (req, res) => {
  try {
    const userId = req.user.id;
    const { attendance_id, actual_clock_out_time } = req.body;

    if (!attendance_id || !actual_clock_out_time) {
      return res.status(400).json({ message: 'attendance_id and actual_clock_out_time are required' });
    }

    // Verify the record belongs to this user and was auto-clocked-out
    const [records] = await db.query(
      'SELECT * FROM attendance WHERE id = ? AND user_id = ? AND auto_clock_out = 1',
      [attendance_id, userId]
    );

    if (records.length === 0) {
      return res.status(404).json({ message: 'Record not found or not eligible for correction' });
    }

    const record = records[0];

    // Build the corrected clock-out datetime (same date as attendance, user-provided time in IST)
    const attendanceDate = new Date(record.date).toISOString().split('T')[0];
    const correctedDateTime = new Date(`${attendanceDate}T${actual_clock_out_time}:00+05:30`);

    // Validate: corrected time must be after clock-in
    const clockInTime = new Date(record.clock_in.includes('Z') || record.clock_in.includes('+')
      ? record.clock_in
      : record.clock_in.replace(' ', 'T') + 'Z');
    if (correctedDateTime <= clockInTime) {
      return res.status(400).json({ message: 'Corrected time must be after clock-in time' });
    }

    // Corrected time must not be earlier than work already logged that day
    const conflict = await findActivityAfterClockOut(userId, attendanceDate, correctedDateTime);
    if (conflict) {
      return res.status(400).json({ message: `Clock-out ${actual_clock_out_time} is too early: ${conflict}. Enter a later time.` });
    }

    // Recalculate served seconds
    const newServedSeconds = Math.floor((correctedDateTime - clockInTime) / 1000);

    await db.query(
      `UPDATE attendance 
       SET corrected_clock_out = ?, clock_out = ?, total_served_seconds = ?, correction_submitted_at = NOW()
       WHERE id = ?`,
      [correctedDateTime, correctedDateTime, newServedSeconds, attendance_id]
    );

    return res.json({ message: 'Clock-out time corrected successfully', new_served_seconds: newServedSeconds });
  } catch (err) {
    console.error('Correct clock-out error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/pending-resolution
 * Returns unresolved past-day attendance + orphaned timers for the logged-in user
 */
exports.getPendingResolution = async (req, res) => {
  try {
    const userId = req.user.id;
    const pending = await getPendingResolutionData(userId);
    return res.json(pending);
  } catch (err) {
    console.error('Get pending resolution error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/pending-resolution/:userId
 * Admin: Returns unresolved past-day attendance + orphaned timers for any user
 */
exports.adminGetPendingResolution = async (req, res) => {
  try {
    const userId = req.params.userId;
    const pending = await getPendingResolutionData(userId);
    return res.json(pending);
  } catch (err) {
    console.error('Admin get pending resolution error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/attendance/resolve-pending
 * User resolves their own pending past-day issues
 * Body: { attendance_id, clock_out_time, timers: [{ type, timer_id, stop_time }] }
 */
exports.resolvePending = async (req, res) => {
  try {
    const userId = req.user.id;
    const { attendance_id, clock_out_time, timers } = req.body;

    if (!attendance_id || !clock_out_time) {
      return res.status(400).json({ message: 'attendance_id and clock_out_time are required' });
    }

    await resolveUserPending(userId, attendance_id, clock_out_time, timers || []);
    return res.json({ message: 'Pending issues resolved successfully' });
  } catch (err) {
    console.error('Resolve pending error:', err);
    return res.status(400).json({ message: err.message || 'Server error' });
  }
};

/**
 * POST /api/attendance/admin/resolve-pending/:userId
 * Admin resolves pending past-day issues on behalf of a user
 * Body: { attendance_id, clock_out_time, timers: [{ type, timer_id, stop_time }] }
 */
exports.adminResolvePending = async (req, res) => {
  try {
    const userId = req.params.userId;
    const { attendance_id, clock_out_time, timers } = req.body;

    if (!attendance_id || !clock_out_time) {
      return res.status(400).json({ message: 'attendance_id and clock_out_time are required' });
    }

    await resolveUserPending(userId, attendance_id, clock_out_time, timers || []);
    return res.json({ message: 'Pending issues resolved successfully by admin' });
  } catch (err) {
    console.error('Admin resolve pending error:', err);
    return res.status(400).json({ message: err.message || 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/all-pending
 * Admin: Returns all users with unresolved pending issues
 */
exports.adminGetAllPending = async (req, res) => {
  try {
    const [unclosed] = await db.query(
      `SELECT a.id AS attendance_id, a.user_id, a.date, a.clock_in,
              u.first_name, u.last_name, u.department
       FROM attendance a
       JOIN users u ON u.id = a.user_id
       WHERE a.clock_out IS NULL AND a.date < CURDATE() AND u.is_active = 1 AND u.deleted = 0
       ORDER BY a.date DESC`
    );

    const [orphanedTasks] = await db.query(
      `SELECT tat.user_id, COUNT(*) AS count
       FROM task_active_timers tat
       WHERE DATE(tat.started_at) < CURDATE()
       GROUP BY tat.user_id`
    );

    const [orphanedTickets] = await db.query(
      `SELECT tt.user_id, COUNT(*) AS count
       FROM ticket_active_timers tt
       WHERE DATE(tt.started_at) < CURDATE()
       GROUP BY tt.user_id`
    );

    const [orphanedMeetings] = await db.query(
      `SELECT mat.user_id, COUNT(*) AS count
       FROM meeting_active_timers mat
       WHERE DATE(mat.started_at) < CURDATE()
       GROUP BY mat.user_id`
    );

    const [orphanedShoots] = await db.query(
      `SELECT sat.user_id, COUNT(*) AS count
       FROM shoot_active_timers sat
       WHERE DATE(sat.started_at) < CURDATE()
       GROUP BY sat.user_id`
    );

    // Build user map
    const userMap = {};
    for (const record of unclosed) {
      if (!userMap[record.user_id]) {
        userMap[record.user_id] = {
          user_id: record.user_id,
          name: `${record.first_name} ${record.last_name}`,
          department: record.department,
          unclosed_attendance: [],
          orphaned_task_count: 0,
          orphaned_ticket_count: 0,
          orphaned_meeting_count: 0,
          orphaned_shoot_count: 0,
        };
      }
      userMap[record.user_id].unclosed_attendance.push({
        attendance_id: record.attendance_id,
        date: record.date,
        clock_in: record.clock_in,
      });
    }

    for (const row of orphanedTasks) {
      if (!userMap[row.user_id]) {
        userMap[row.user_id] = { user_id: row.user_id, name: '', department: '', unclosed_attendance: [], orphaned_task_count: 0, orphaned_ticket_count: 0, orphaned_meeting_count: 0, orphaned_shoot_count: 0 };
      }
      userMap[row.user_id].orphaned_task_count = row.count;
    }
    for (const row of orphanedTickets) {
      if (!userMap[row.user_id]) {
        userMap[row.user_id] = { user_id: row.user_id, name: '', department: '', unclosed_attendance: [], orphaned_task_count: 0, orphaned_ticket_count: 0, orphaned_meeting_count: 0, orphaned_shoot_count: 0 };
      }
      userMap[row.user_id].orphaned_ticket_count = row.count;
    }
    for (const row of orphanedMeetings) {
      if (!userMap[row.user_id]) {
        userMap[row.user_id] = { user_id: row.user_id, name: '', department: '', unclosed_attendance: [], orphaned_task_count: 0, orphaned_ticket_count: 0, orphaned_meeting_count: 0, orphaned_shoot_count: 0 };
      }
      userMap[row.user_id].orphaned_meeting_count = row.count;
    }
    for (const row of orphanedShoots) {
      if (!userMap[row.user_id]) {
        userMap[row.user_id] = { user_id: row.user_id, name: '', department: '', unclosed_attendance: [], orphaned_task_count: 0, orphaned_ticket_count: 0, orphaned_meeting_count: 0, orphaned_shoot_count: 0 };
      }
      userMap[row.user_id].orphaned_shoot_count = row.count;
    }

    return res.json({ users_with_pending: Object.values(userMap) });
  } catch (err) {
    console.error('Admin get all pending error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── Helper: Get pending resolution data for a user ─────────────────────────
async function getPendingResolutionData(userId) {
  const [unclosedAttendance] = await db.query(
    `SELECT id, date, clock_in FROM attendance 
     WHERE user_id = ? AND clock_out IS NULL AND date < CURDATE()
     ORDER BY date DESC`,
    [userId]
  );

  const [orphanedTaskTimers] = await db.query(
    `SELECT tat.id, tat.task_id, tat.started_at, t.title
     FROM task_active_timers tat
     JOIN tasks t ON t.id = tat.task_id
     WHERE tat.user_id = ? AND DATE(tat.started_at) < CURDATE()`,
    [userId]
  );

  const [orphanedTicketTimers] = await db.query(
    `SELECT tt.id, tt.ticket_id, tt.started_at, tk.title
     FROM ticket_active_timers tt
     JOIN tickets tk ON tk.id = tt.ticket_id
     WHERE tt.user_id = ? AND DATE(tt.started_at) < CURDATE()`,
    [userId]
  );

  const [orphanedMeetingTimers] = await db.query(
    `SELECT mat.id, mat.meeting_id, mat.started_at, m.title
     FROM meeting_active_timers mat
     JOIN meetings m ON m.id = mat.meeting_id
     WHERE mat.user_id = ? AND DATE(mat.started_at) < CURDATE()`,
    [userId]
  );

  const [orphanedShootTimers] = await db.query(
    `SELECT sat.id, sat.shoot_id, sat.started_at, s.shoot_id_code AS title, s.project_campaign_name
     FROM shoot_active_timers sat
     JOIN shoots s ON s.id = sat.shoot_id
     WHERE sat.user_id = ? AND DATE(sat.started_at) < CURDATE()`,
    [userId]
  );

  const hasPending = unclosedAttendance.length > 0 || orphanedTaskTimers.length > 0 || orphanedTicketTimers.length > 0 || orphanedMeetingTimers.length > 0 || orphanedShootTimers.length > 0;

  return {
    has_pending: hasPending,
    unclosed_attendance: unclosedAttendance,
    orphaned_task_timers: orphanedTaskTimers,
    orphaned_ticket_timers: orphanedTicketTimers,
    orphaned_meeting_timers: orphanedMeetingTimers,
    orphaned_shoot_timers: orphanedShootTimers,
  };
}

// ─── Helper: Did the user log any work/AFS ending after a proposed clock-out? ─
// Window is the attendance date in IST (00:00 to 24:00). Used so a typed
// clock-out time can never contradict timers already logged that day.
async function findActivityAfterClockOut(userId, attendanceDate, clockOutDateTime) {
  const dayStart = new Date(`${attendanceDate}T00:00:00+05:30`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

  const checks = [
    { label: 'task', sql: 'SELECT MAX(ended_at) AS t FROM task_time_logs WHERE user_id = ? AND started_at >= ? AND started_at < ? AND ended_at > started_at AND ended_at > ?' },
    { label: 'meeting', sql: 'SELECT MAX(ended_at) AS t FROM meeting_time_logs WHERE user_id = ? AND started_at >= ? AND started_at < ? AND ended_at > started_at AND ended_at > ?' },
    { label: 'shoot', sql: 'SELECT MAX(ended_at) AS t FROM shoot_time_logs WHERE user_id = ? AND started_at >= ? AND started_at < ? AND ended_at > started_at AND ended_at > ?' },
    { label: 'ticket', sql: 'SELECT MAX(ended_at) AS t FROM ticket_time_logs WHERE user_id = ? AND started_at >= ? AND started_at < ? AND ended_at > started_at AND ended_at > ?' },
    { label: 'AFS break', sql: 'SELECT MAX(end_time) AS t FROM afs_logs WHERE user_id = ? AND start_time >= ? AND start_time < ? AND end_time > start_time AND end_time > ?' },
  ];

  for (const c of checks) {
    const [rows] = await db.query(c.sql, [userId, dayStart, dayEnd, clockOutDateTime]);
    if (rows[0] && rows[0].t) {
      const when = new Date(rows[0].t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
      return `${c.label} activity is logged until ${when}`;
    }
  }
  return null;
}

// ─── Helper: Resolve pending for a user ─────────────────────────────────────
async function resolveUserPending(userId, attendanceId, clockOutTime, timers) {
  // Verify the attendance record belongs to this user and is unclosed
  const [records] = await db.query(
    'SELECT * FROM attendance WHERE id = ? AND user_id = ? AND clock_out IS NULL',
    [attendanceId, userId]
  );

  if (records.length === 0) {
    throw new Error('Attendance record not found or already closed');
  }

  const record = records[0];
  const attendanceDate = new Date(record.date).toISOString().split('T')[0];

  // Build the clock-out datetime — user enters time in IST, convert to UTC for storage
  // IST = UTC + 5:30, so subtract 5h 30m to get UTC
  const [clockHours, clockMinutes] = clockOutTime.split(':').map(Number);
  const clockOutDateTime = new Date(`${attendanceDate}T${clockOutTime}:00+05:30`);
  const clockInTime = new Date(record.clock_in.includes('Z') || record.clock_in.includes('+') 
    ? record.clock_in 
    : record.clock_in.replace(' ', 'T') + 'Z');

  if (clockOutDateTime <= clockInTime) {
    throw new Error('Clock-out time must be after clock-in time');
  }

  // Clock-out must not be earlier than work already logged that day
  const conflict = await findActivityAfterClockOut(userId, attendanceDate, clockOutDateTime);
  if (conflict) {
    throw new Error(`Clock-out ${clockOutTime} is too early: ${conflict}. Enter a later clock-out time.`);
  }

  // Validate every timer BEFORE writing anything (all-or-nothing).
  // A stop time at/before the timer's start used to be saved as a 1-second log
  // and the active timer was deleted, silently losing the real work.
  const timerTables = {
    task: 'task_active_timers',
    ticket: 'ticket_active_timers',
    meeting: 'meeting_active_timers',
    shoot: 'shoot_active_timers',
  };
  const fmtIST = (d) => d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });

  for (const timer of timers) {
    if (!timer.type || !timer.timer_id || !timer.stop_time) {
      throw new Error('Each timer requires type, timer_id, and stop_time');
    }
    const table = timerTables[timer.type];
    if (!table) throw new Error(`Unknown timer type: ${timer.type}`);
    if (!/^\d{2}:\d{2}$/.test(timer.stop_time)) {
      throw new Error('Timer stop time must be in HH:MM format');
    }

    const [rows] = await db.query(`SELECT started_at FROM ${table} WHERE id = ? AND user_id = ?`, [timer.timer_id, userId]);
    if (rows.length === 0) continue;

    const startedAt = new Date(rows[0].started_at);
    const stopAt = new Date(`${attendanceDate}T${timer.stop_time}:00+05:30`);

    if (isNaN(stopAt.getTime())) {
      throw new Error('Invalid timer stop time');
    }
    if (stopAt <= startedAt) {
      throw new Error(`A ${timer.type} timer started at ${fmtIST(startedAt)}. Its stop time must be after ${fmtIST(startedAt)}.`);
    }
    if (stopAt > clockOutDateTime) {
      throw new Error(`A ${timer.type} timer stop time (${timer.stop_time}) cannot be after your clock-out time (${clockOutTime}).`);
    }
  }

  // Process each orphaned timer
  for (const timer of timers) {
    const stopDateTime = new Date(`${attendanceDate}T${timer.stop_time}:00+05:30`);

    if (timer.type === 'task') {
      const [taskTimer] = await db.query(
        'SELECT * FROM task_active_timers WHERE id = ? AND user_id = ?',
        [timer.timer_id, userId]
      );
      if (taskTimer.length === 0) continue;

      const t = taskTimer[0];
      const startedAt = new Date(t.started_at);
      const duration = Math.max(1, Math.floor((stopDateTime - startedAt) / 1000));

      await db.query(
        `INSERT INTO task_time_logs (task_id, user_id, started_at, ended_at, duration, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [t.task_id, userId, t.started_at, stopDateTime, duration, 'Manually resolved (forgot to stop)']
      );
      await db.query(
        'UPDATE tasks SET time_spent = time_spent + ?, timer_started_at = NULL WHERE id = ?',
        [duration, t.task_id]
      );
      await db.query('DELETE FROM task_active_timers WHERE id = ?', [t.id]);

    } else if (timer.type === 'ticket') {
      const [ticketTimer] = await db.query(
        'SELECT * FROM ticket_active_timers WHERE id = ? AND user_id = ?',
        [timer.timer_id, userId]
      );
      if (ticketTimer.length === 0) continue;

      const t = ticketTimer[0];
      const startedAt = new Date(t.started_at);
      const duration = Math.max(1, Math.floor((stopDateTime - startedAt) / 1000));
      const minutes = Math.ceil(duration / 60);

      await db.query(
        `INSERT INTO ticket_time_logs (ticket_id, user_id, minutes, description, started_at, ended_at, duration, log_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [t.ticket_id, userId, minutes, 'Manually resolved (forgot to stop)', t.started_at, stopDateTime, duration, attendanceDate, stopDateTime]
      );
      await db.query('DELETE FROM ticket_active_timers WHERE id = ?', [t.id]);

    } else if (timer.type === 'meeting') {
      const [meetingTimer] = await db.query(
        'SELECT * FROM meeting_active_timers WHERE id = ? AND user_id = ?',
        [timer.timer_id, userId]
      );
      if (meetingTimer.length === 0) continue;

      const t = meetingTimer[0];
      const startedAt = new Date(t.started_at);
      const duration = Math.max(1, Math.floor((stopDateTime - startedAt) / 1000));

      await db.query(
        `INSERT INTO meeting_time_logs (meeting_id, user_id, started_at, ended_at, duration, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [t.meeting_id, userId, t.started_at, stopDateTime, duration, 'Manually resolved (forgot to stop)']
      );
      await db.query('DELETE FROM meeting_active_timers WHERE id = ?', [t.id]);

    } else if (timer.type === 'shoot') {
      const [shootTimer] = await db.query(
        'SELECT * FROM shoot_active_timers WHERE id = ? AND user_id = ?',
        [timer.timer_id, userId]
      );
      if (shootTimer.length === 0) continue;

      const t = shootTimer[0];
      const startedAt = new Date(t.started_at);
      const duration = Math.max(1, Math.floor((stopDateTime - startedAt) / 1000));

      await db.query(
        `INSERT INTO shoot_time_logs (shoot_id, user_id, started_at, ended_at, duration, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [t.shoot_id, userId, t.started_at, stopDateTime, duration, 'Manually resolved (forgot to stop)']
      );
      await db.query('DELETE FROM shoot_active_timers WHERE id = ?', [t.id]);
    }
  }

  // End any active AFS sessions from that day
  const [activeAfs] = await db.query(
    'SELECT id, start_time FROM afs_logs WHERE user_id = ? AND end_time IS NULL AND DATE(start_time) = ?',
    [userId, attendanceDate]
  );
  for (const afs of activeAfs) {
    const afsDuration = Math.floor((clockOutDateTime - new Date(afs.start_time)) / 1000);
    await db.query(
      'UPDATE afs_logs SET end_time = ?, duration_seconds = ? WHERE id = ?',
      [clockOutDateTime, afsDuration, afs.id]
    );
    await db.query(
      'UPDATE attendance SET total_afs_seconds = total_afs_seconds + ? WHERE id = ?',
      [afsDuration, attendanceId]
    );
  }

  // Calculate total served seconds and close attendance
  const totalServedSeconds = Math.floor((clockOutDateTime - clockInTime) / 1000);

  await db.query(
    `UPDATE attendance 
     SET clock_out = ?, corrected_clock_out = ?, total_served_seconds = ?, correction_submitted_at = NOW()
     WHERE id = ?`,
    [clockOutDateTime, clockOutDateTime, totalServedSeconds, attendanceId]
  );
}

/**
 * GET /api/attendance/my-month-balance
 * Get current user's monthly running balance (deficit/surplus within the month)
 * Resets every month — no carry-forward
 */
exports.getMyMonthBalance = async (req, res) => {
  try {
    const userId = req.user.id;

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
    const today = now.toISOString().split('T')[0];

    // Get expected hours for the month up to today
    const { totalExpected, dailyBreakdown } = await getExpectedHoursForRange(monthStart, today, userId);

    // Calculate productive hours (tasks + tickets + meetings) for the month
    const [taskTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs 
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, today]
    );
    const [ticketTimeResult] = await db.query(
      `SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs 
       WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?`,
      [userId, monthStart, today]
    );
    const [meetingTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total 
       FROM meeting_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, today]
    );
    const [shootTimeResult] = await db.query(
      `SELECT COALESCE(SUM(duration), 0) AS total 
       FROM shoot_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0`,
      [userId, monthStart, today]
    );

    const taskHours = (parseInt(taskTimeResult[0].total) || 0) / 3600;
    const ticketHours = (parseInt(ticketTimeResult[0].total) || 0) / 60;
    const meetingHours = (parseInt(meetingTimeResult[0].total) || 0) / 3600;
    const shootHours = (parseInt(shootTimeResult[0].total) || 0) / 3600;
    const completedHours = taskHours + ticketHours + meetingHours + shootHours;

    // Balance = completed - required (positive = surplus, negative = deficit)
    const balanceHours = completedHours - totalExpected;
    const deficit = balanceHours < 0 ? Math.abs(balanceHours) : 0;
    const surplus = balanceHours > 0 ? balanceHours : 0;

    // Calculate total required for full month (for progress context)
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];
    const { totalExpected: fullMonthExpected } = await getExpectedHoursForRange(monthStart, monthEnd, userId);

    // Daily balance breakdown (for chart/detail view)
    const [dailyTasks] = await db.query(
      `SELECT DATE(started_at) AS date, COALESCE(SUM(duration), 0) AS total 
       FROM task_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [userId, monthStart, today]
    );
    const [dailyTickets] = await db.query(
      `SELECT DATE(created_at) AS date, COALESCE(SUM(minutes), 0) AS total 
       FROM ticket_time_logs WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?
       GROUP BY DATE(created_at)`,
      [userId, monthStart, today]
    );
    const [dailyMeetings] = await db.query(
      `SELECT DATE(started_at) AS date, COALESCE(SUM(duration), 0) AS total
       FROM meeting_time_logs
       WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [userId, monthStart, today]
    );
    const [dailyShoots] = await db.query(
      `SELECT DATE(started_at) AS date, COALESCE(SUM(duration), 0) AS total 
       FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [userId, monthStart, today]
    );

    // Build daily map
    const taskMap = {};
    dailyTasks.forEach(r => { taskMap[new Date(r.date).toISOString().split('T')[0]] = (parseInt(r.total) || 0) / 3600; });
    const ticketMap = {};
    dailyTickets.forEach(r => { ticketMap[new Date(r.date).toISOString().split('T')[0]] = (parseInt(r.total) || 0) / 60; });
    const meetingMap = {};
    dailyMeetings.forEach(r => { meetingMap[new Date(r.date).toISOString().split('T')[0]] = (parseInt(r.total) || 0) / 3600; });
    const shootMap = {};
    dailyShoots.forEach(r => { shootMap[new Date(r.date).toISOString().split('T')[0]] = (parseInt(r.total) || 0) / 3600; });

    let runningBalance = 0;
    const daily_balance = dailyBreakdown.map(day => {
      const dayCompleted = (taskMap[day.date] || 0) + (ticketMap[day.date] || 0) + (meetingMap[day.date] || 0) + (shootMap[day.date] || 0);
      const dayDiff = dayCompleted - day.expected_hours;
      runningBalance += dayDiff;
      return {
        date: day.date,
        expected: parseFloat(day.expected_hours.toFixed(2)),
        completed: parseFloat(dayCompleted.toFixed(2)),
        daily_diff: parseFloat(dayDiff.toFixed(2)),
        running_balance: parseFloat(runningBalance.toFixed(2)),
        type: day.type
      };
    });

    // Get month name for display
    const monthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    return res.json({
      month: monthName,
      month_start: monthStart,
      required_hours_so_far: parseFloat(totalExpected.toFixed(2)),
      completed_hours: parseFloat(completedHours.toFixed(2)),
      balance_hours: parseFloat(balanceHours.toFixed(2)),
      deficit: parseFloat(deficit.toFixed(2)),
      surplus: parseFloat(surplus.toFixed(2)),
      full_month_required: parseFloat(fullMonthExpected.toFixed(2)),
      task_hours: parseFloat(taskHours.toFixed(2)),
      ticket_hours: parseFloat(ticketHours.toFixed(2)),
      meeting_hours: parseFloat(meetingHours.toFixed(2)),
      shoot_hours: parseFloat(shootHours.toFixed(2)),
      daily_balance,
      status: surplus > 0 ? 'surplus' : deficit > 0 ? 'deficit' : 'on_track'
    });
  } catch (err) {
    console.error('Get my month balance error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/month-balance-report
 * Admin: Get all employees' monthly balance for the current month
 */
exports.adminMonthBalanceReport = async (req, res) => {
  try {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
    const today = now.toISOString().split('T')[0];

    const [users] = await db.query(
      'SELECT id, first_name, last_name, department, designation FROM users WHERE is_active = 1 AND deleted = 0'
    );

    const report = [];

    for (const user of users) {
      const { totalExpected } = await getExpectedHoursForRange(monthStart, today, user.id);

      const [taskTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total FROM task_time_logs 
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ? AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, monthStart, today]
      );
      const [ticketTimeResult] = await db.query(
        `SELECT COALESCE(SUM(minutes), 0) AS total FROM ticket_time_logs 
         WHERE user_id = ? AND DATE(created_at) BETWEEN ? AND ?`,
        [user.id, monthStart, today]
      );
      const [meetingTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total 
         FROM meeting_time_logs
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, monthStart, today]
      );
      const [shootTimeResult] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total 
         FROM shoot_time_logs
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, monthStart, today]
      );

      const taskHours = (parseInt(taskTimeResult[0].total) || 0) / 3600;
      const ticketHours = (parseInt(ticketTimeResult[0].total) || 0) / 60;
      const meetingHours = (parseInt(meetingTimeResult[0].total) || 0) / 3600;
      const shootHours = (parseInt(shootTimeResult[0].total) || 0) / 3600;
      const completedHours = taskHours + ticketHours + meetingHours + shootHours;

      const balanceHours = completedHours - totalExpected;

      report.push({
        user_id: user.id,
        name: user.first_name + ' ' + user.last_name,
        department: user.department,
        designation: user.designation,
        required: parseFloat(totalExpected.toFixed(2)),
        completed: parseFloat(completedHours.toFixed(2)),
        balance: parseFloat(balanceHours.toFixed(2)),
        status: balanceHours > 0 ? 'surplus' : balanceHours < -0.5 ? 'deficit' : 'on_track'
      });
    }

    // Sort: deficit first (most negative), then on_track, then surplus
    report.sort((a, b) => a.balance - b.balance);

    const monthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    return res.json({ month: monthName, month_start: monthStart, report });
  } catch (err) {
    console.error('Admin month balance report error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/timesheet/team?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
 * Admin: Returns timesheet summary for ALL employees for a given period.
 */
exports.adminTimesheetTeam = async (req, res) => {
  try {
    const { start_date, end_date } = req.query;

    // Default to current week
    const now = new Date();
    const dayOfWeek = now.getDay();
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(now);
    monday.setDate(now.getDate() + mondayOffset);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    const startStr = start_date || monday.toISOString().split('T')[0];
    const endStr = end_date || sunday.toISOString().split('T')[0];

    // Get all active non-admin users
    const [users] = await db.query(
      'SELECT id, first_name, last_name, department, designation FROM users WHERE is_active = 1 AND deleted = 0 AND is_admin = 0 AND (role_id IS NULL OR role_id NOT IN (SELECT id FROM roles WHERE is_executive = 1))'
    );

    const results = [];

    for (const user of users) {
      // Attendance
      const [attendance] = await db.query(
        `SELECT COUNT(*) AS days_present, 
                COALESCE(SUM(total_served_seconds), 0) AS total_served_seconds,
                COALESCE(SUM(total_afs_seconds), 0) AS total_afs_seconds
         FROM attendance WHERE user_id = ? AND date BETWEEN ? AND ?`,
        [user.id, startStr, endStr]
      );

      // Task time
      const [taskTime] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total_seconds
         FROM task_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, startStr, endStr]
      );

      // Ticket time
      const [ticketTime] = await db.query(
        `SELECT COALESCE(SUM(minutes), 0) AS total_minutes
         FROM ticket_time_logs WHERE user_id = ? AND log_date BETWEEN ? AND ?`,
        [user.id, startStr, endStr]
      );

      // Meeting time
      const [meetingTime] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total_seconds
         FROM meeting_time_logs
         WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, startStr, endStr]
      );

      // Shoot time
      const [shootTime] = await db.query(
        `SELECT COALESCE(SUM(duration), 0) AS total_seconds
         FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
         AND ended_at IS NOT NULL AND duration > 0`,
        [user.id, startStr, endStr]
      );

      const totalServed = Number(attendance[0].total_served_seconds) || 0;
      const totalAfs = Number(attendance[0].total_afs_seconds) || 0;
      const totalTaskSeconds = Number(taskTime[0].total_seconds) || 0;
      const totalTicketSeconds = (Number(ticketTime[0].total_minutes) || 0) * 60;
      const totalMeetingSeconds = Number(meetingTime[0].total_seconds) || 0;
      const totalShootSeconds = Number(shootTime[0].total_seconds) || 0;
      const rawProductiveSeconds = totalTaskSeconds + totalTicketSeconds + totalMeetingSeconds + totalShootSeconds;
      const productiveSeconds = Math.min(rawProductiveSeconds, totalServed);
      const productivityPercent = totalServed > 0 ? Math.round((productiveSeconds / totalServed) * 100) : 0;

      // Idle calc (same as individual timesheet)
      const unaccountedSeconds = Math.max(0, totalServed - productiveSeconds - totalAfs);
      const daysPresent = Number(attendance[0].days_present) || 0;
      // Deduct lunch per day
      const lunchSeconds = 60 * 60; // default 1hr
      const totalLunchDeduction = Math.min(lunchSeconds * daysPresent, unaccountedSeconds);
      const idleSeconds = Math.max(0, unaccountedSeconds - totalLunchDeduction);

      results.push({
        user_id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        department: user.department,
        designation: user.designation,
        days_present: daysPresent,
        total_served_seconds: totalServed,
        productive_seconds: productiveSeconds,
        idle_seconds: idleSeconds,
        total_afs_seconds: totalAfs,
        total_task_seconds: totalTaskSeconds,
        total_ticket_seconds: totalTicketSeconds,
        total_meeting_seconds: totalMeetingSeconds,
        total_shoot_seconds: totalShootSeconds,
        productivity_percent: productivityPercent,
      });
    }

    // Sort by productivity descending
    results.sort((a, b) => b.productivity_percent - a.productivity_percent);

    return res.json({ period: { start: startStr, end: endStr }, employees: results });
  } catch (err) {
    console.error('Admin timesheet team error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/timesheet?user_id=X&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
 * Admin: Returns timesheet data for any employee for a given period.
 */
exports.adminTimesheet = async (req, res) => {
  try {
    const { user_id, start_date, end_date } = req.query;

    if (!user_id) return res.status(400).json({ message: 'user_id is required' });

    // Default to current week
    const now = new Date();
    const dayOfWeek = now.getDay();
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(now);
    monday.setDate(now.getDate() + mondayOffset);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    const startStr = start_date || monday.toISOString().split('T')[0];
    const endStr = end_date || sunday.toISOString().split('T')[0];

    // Attendance records
    const [attendance] = await db.query(
      `SELECT date, clock_in, clock_out, clock_in_status, total_served_seconds, total_afs_seconds
       FROM attendance WHERE user_id = ? AND date BETWEEN ? AND ?
       ORDER BY date ASC`,
      [user_id, startStr, endStr]
    );

    // Fetch approved leaves for this user in this period
    const [userLeaves] = await db.query(
      `SELECT leave_type, from_date, to_date, duration, reason
       FROM leaves WHERE user_id = ? AND status = 'approved' AND deleted = 0
       AND from_date <= ? AND to_date >= ?`,
      [user_id, endStr, startStr]
    );

    // Build leave records for days without attendance
    const leaveRecords = [];
    for (const leave of userLeaves) {
      const leaveStart = new Date(leave.from_date instanceof Date ? leave.from_date : leave.from_date + 'T00:00:00');
      const leaveEnd = new Date(leave.to_date instanceof Date ? leave.to_date : leave.to_date + 'T00:00:00');
      const periodStart = new Date(startStr + 'T00:00:00');
      const periodEnd = new Date(endStr + 'T00:00:00');
      const effectiveStart = leaveStart < periodStart ? periodStart : leaveStart;
      const effectiveEnd = leaveEnd > periodEnd ? periodEnd : leaveEnd;

      for (let d = new Date(effectiveStart); d <= effectiveEnd; d.setDate(d.getDate() + 1)) {
        const dateStr = d.toISOString().split('T')[0];
        const alreadyHasRecord = attendance.some(a => {
          const aDate = a.date instanceof Date ? a.date.toISOString().split('T')[0] : String(a.date).split('T')[0];
          return aDate === dateStr;
        });
        if (!alreadyHasRecord) {
          leaveRecords.push({
            date: dateStr,
            clock_in: null,
            clock_out: null,
            clock_in_status: 'leave',
            leave_type: leave.leave_type,
            leave_duration: leave.duration,
            leave_reason: leave.reason,
            total_served_seconds: 0,
            total_afs_seconds: 0
          });
        }
      }
    }

    // Task time logs
    const [taskTime] = await db.query(
      `SELECT DATE(started_at) AS log_date, SUM(duration) AS total_seconds
       FROM task_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [user_id, startStr, endStr]
    );

    // Ticket time logs
    const [ticketTime] = await db.query(
      `SELECT log_date, SUM(minutes) AS total_minutes
       FROM ticket_time_logs WHERE user_id = ? AND log_date BETWEEN ? AND ?
       GROUP BY log_date`,
      [user_id, startStr, endStr]
    );

    // Meeting time — use actual timer logs (meeting_time_logs), not scheduled meeting times
    const [meetingTime] = await db.query(
      `SELECT DATE(ml.started_at) AS log_date, SUM(ml.duration) AS total_seconds
       FROM meeting_time_logs ml
       WHERE ml.user_id = ? AND DATE(ml.started_at) BETWEEN ? AND ?
       AND ml.ended_at IS NOT NULL AND ml.duration > 0
       GROUP BY DATE(ml.started_at)`,
      [user_id, startStr, endStr]
    );

    // Shoot time logs
    const [shootTime] = await db.query(
      `SELECT DATE(started_at) AS log_date, SUM(duration) AS total_seconds
       FROM shoot_time_logs WHERE user_id = ? AND DATE(started_at) BETWEEN ? AND ?
       AND ended_at IS NOT NULL AND duration > 0
       GROUP BY DATE(started_at)`,
      [user_id, startStr, endStr]
    );

    // Get lunch duration from settings
    const [settings] = await db.query('SELECT lunch_duration_minutes FROM attendance_settings WHERE id = 1');
    const lunchSeconds = (settings[0]?.lunch_duration_minutes || 60) * 60;

    // Summary
    const totalServed = attendance.reduce((sum, a) => sum + (Number(a.total_served_seconds) || 0), 0);
    const totalAfs = attendance.reduce((sum, a) => sum + (Number(a.total_afs_seconds) || 0), 0);
    const totalTaskSeconds = taskTime.reduce((sum, t) => sum + (Number(t.total_seconds) || 0), 0);
    const totalTicketMinutes = ticketTime.reduce((sum, t) => sum + (Number(t.total_minutes) || 0), 0);
    const totalMeetingSeconds = meetingTime.reduce((sum, m) => sum + (Number(m.total_seconds) || 0), 0);
    const totalShootSeconds = shootTime.reduce((sum, s) => sum + (Number(s.total_seconds) || 0), 0);
    const rawProductiveSeconds = totalTaskSeconds + (totalTicketMinutes * 60) + totalMeetingSeconds + totalShootSeconds;
    // Cap productive to never exceed served (handles overlapping timers / simultaneous tracking)
    const productiveSeconds = Math.min(rawProductiveSeconds, totalServed);
    // Deduct lunch per day present from unaccounted time
    const unaccountedSeconds = Math.max(0, totalServed - productiveSeconds - totalAfs);
    const totalLunchDeduction = Math.min(lunchSeconds * attendance.length, unaccountedSeconds);
    const idleSeconds = Math.max(0, unaccountedSeconds - totalLunchDeduction);

    return res.json({
      period: { start: startStr, end: endStr },
      attendance,
      leaveRecords,
      taskTime,
      ticketTime,
      meetingTime,
      shootTime,
      summary: {
        total_served_seconds: totalServed,
        total_afs_seconds: totalAfs,
        productive_seconds: productiveSeconds,
        idle_seconds: idleSeconds,
        total_task_seconds: totalTaskSeconds,
        total_ticket_minutes: totalTicketMinutes,
        total_meeting_seconds: totalMeetingSeconds,
        total_shoot_seconds: totalShootSeconds,
        days_present: attendance.length,
        leave_days: leaveRecords.length,
      },
    });
  } catch (err) {
    console.error('Admin timesheet error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/attendance/admin/timesheet/day?user_id=X&date=YYYY-MM-DD
 * Admin: Returns detailed breakdown of a specific day for any employee.
 */
exports.adminTimesheetDay = async (req, res) => {
  try {
    const { user_id, date } = req.query;

    if (!user_id) return res.status(400).json({ message: 'user_id is required' });
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ message: 'Valid date (YYYY-MM-DD) is required' });
    }

    // Task time logs with task title
    const [taskLogs] = await db.query(
      `SELECT tl.id, tl.task_id, t.title AS task_title, tl.started_at, tl.ended_at, tl.duration, tl.note
       FROM task_time_logs tl
       JOIN tasks t ON t.id = tl.task_id
       WHERE tl.user_id = ? AND DATE(tl.started_at) = ?
       ORDER BY tl.started_at ASC`,
      [user_id, date]
    );

    // Ticket time logs with ticket title
    const [ticketLogs] = await db.query(
      `SELECT tl.id, tl.ticket_id, tk.title AS ticket_title, tl.started_at, tl.ended_at, tl.duration, tl.description AS note
       FROM ticket_time_logs tl
       JOIN tickets tk ON tk.id = tl.ticket_id
       WHERE tl.user_id = ? AND DATE(tl.started_at) = ?
       ORDER BY tl.started_at ASC`,
      [user_id, date]
    );

    // Meeting time logs with meeting title
    const [meetingLogs] = await db.query(
      `SELECT ml.id, ml.meeting_id, m.title AS meeting_title, ml.started_at, ml.ended_at, ml.duration, ml.note
       FROM meeting_time_logs ml
       JOIN meetings m ON m.id = ml.meeting_id
       WHERE ml.user_id = ? AND DATE(ml.started_at) = ?
       ORDER BY ml.started_at ASC`,
      [user_id, date]
    );

    // Shoot time logs with shoot title
    const [shootLogs] = await db.query(
      `SELECT sl.id, sl.shoot_id, s.shoot_id_code AS shoot_title, s.project_campaign_name, sl.started_at, sl.ended_at, sl.duration, sl.note
       FROM shoot_time_logs sl
       JOIN shoots s ON s.id = sl.shoot_id
       WHERE sl.user_id = ? AND DATE(sl.started_at) = ?
       ORDER BY sl.started_at ASC`,
      [user_id, date]
    );

    // AFS logs
    const [afsLogs] = await db.query(
      `SELECT id, start_time, end_time, duration_seconds
       FROM afs_logs
       WHERE user_id = ? AND DATE(start_time) = ?
       ORDER BY start_time ASC`,
      [user_id, date]
    );

    // Attendance for that day
    const [attendance] = await db.query(
      `SELECT clock_in, clock_out, clock_in_status, total_served_seconds, total_afs_seconds
       FROM attendance WHERE user_id = ? AND date = ?`,
      [user_id, date]
    );

    const totalTaskSeconds = taskLogs.reduce((sum, l) => sum + (Number(l.duration) || 0), 0);
    const totalTicketSeconds = ticketLogs.reduce((sum, l) => sum + (Number(l.duration) || 0), 0);
    const totalMeetingSeconds = meetingLogs.reduce((sum, l) => sum + (Number(l.duration) || 0), 0);
    const totalShootSeconds = shootLogs.reduce((sum, l) => sum + (Number(l.duration) || 0), 0);
    const totalAfsSeconds = afsLogs.reduce((sum, l) => sum + (Number(l.duration_seconds) || 0), 0);
    const rawProductiveSeconds = totalTaskSeconds + totalTicketSeconds + totalMeetingSeconds + totalShootSeconds;
    const totalServedSeconds = Number(attendance[0]?.total_served_seconds) || 0;
    // Cap productive to never exceed served (handles overlapping timers)
    const productiveSeconds = Math.min(rawProductiveSeconds, totalServedSeconds);
    // Deduct lunch from unaccounted time
    const [settings] = await db.query('SELECT lunch_duration_minutes FROM attendance_settings WHERE id = 1');
    const lunchSeconds = (settings[0]?.lunch_duration_minutes || 60) * 60;
    const unaccountedSeconds = Math.max(0, totalServedSeconds - productiveSeconds - totalAfsSeconds);
    const lunchDeduction = Math.min(lunchSeconds, unaccountedSeconds);
    const idleSeconds = Math.max(0, unaccountedSeconds - lunchDeduction);

    return res.json({
      date,
      attendance: attendance[0] || null,
      tasks: taskLogs,
      tickets: ticketLogs,
      meetings: meetingLogs,
      shoots: shootLogs,
      afs: afsLogs,
      summary: {
        total_task_seconds: totalTaskSeconds,
        total_ticket_seconds: totalTicketSeconds,
        total_meeting_seconds: totalMeetingSeconds,
        total_shoot_seconds: totalShootSeconds,
        total_afs_seconds: totalAfsSeconds,
        productive_seconds: productiveSeconds,
        idle_seconds: idleSeconds,
      },
    });
  } catch (err) {
    console.error('Admin timesheet day error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
