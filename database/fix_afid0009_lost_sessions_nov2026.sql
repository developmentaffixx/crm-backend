-- Repair AFID0009 (user_id = 10) task logs destroyed by the "stop time before start" bug (Nov 2026).
-- Each bad log has duration = 1 and ended_at < started_at. The stop time is set to the day's
-- clock-out time (UPPER BOUND: this also counts any lunch/break taken after the timer started).
-- Replace new_end with the real stop time (UTC) if the user can provide it.
--
-- Run the WHOLE script in ONE execution (the temp table only lives for that run).
-- The first result set is a preview and must show 6 rows (Nov 6, 17, 21, 23, 25, 26);
-- the last result set is the per-day hours after the repair.
-- Times are UTC (IST - 5:30).

DROP TEMPORARY TABLE IF EXISTS fix_map;
CREATE TEMPORARY TABLE fix_map (day DATE PRIMARY KEY, new_end DATETIME NOT NULL);
INSERT INTO fix_map (day, new_end) VALUES
  ('2026-11-06', '2026-11-06 13:30:00'),
  ('2026-11-17', '2026-11-17 13:16:00'),
  ('2026-11-21', '2026-11-21 09:15:00'),
  ('2026-11-23', '2026-11-23 12:50:00'),
  ('2026-11-25', '2026-11-25 13:30:00'),
  ('2026-11-26', '2026-11-26 15:00:00');

-- PREVIEW (expect 6 rows, one per day)
SELECT l.id, l.task_id, l.started_at, l.ended_at AS old_end, f.new_end,
       l.duration AS old_seconds, TIMESTAMPDIFF(SECOND, l.started_at, f.new_end) AS new_seconds
FROM task_time_logs l
JOIN fix_map f ON DATE(l.started_at) = f.day
WHERE l.user_id = 10 AND l.duration = 1 AND l.ended_at < l.started_at
ORDER BY l.started_at;

-- No explicit transaction: phpMyAdmin opens a new connection for each run, so an open
-- transaction would be rolled back automatically. These updates only touch rows that still
-- match (duration = 1 AND ended_at < started_at), so running the script twice is harmless.

-- tasks.time_spent first (it relies on duration still being 1)
UPDATE tasks t
JOIN task_time_logs l ON l.task_id = t.id
JOIN fix_map f ON DATE(l.started_at) = f.day
SET t.time_spent = t.time_spent + (TIMESTAMPDIFF(SECOND, l.started_at, f.new_end) - l.duration)
WHERE l.user_id = 10 AND l.duration = 1 AND l.ended_at < l.started_at;

UPDATE task_time_logs l
JOIN fix_map f ON DATE(l.started_at) = f.day
SET l.ended_at = f.new_end,
    l.duration = TIMESTAMPDIFF(SECOND, l.started_at, f.new_end),
    l.note = CONCAT(COALESCE(l.note, ''), ' [repaired: stop time set to clock-out]')
WHERE l.user_id = 10 AND l.duration = 1 AND l.ended_at < l.started_at;

-- VERIFY: per-day hours should now be about 8h on the weekdays
SELECT DATE(started_at) AS day, ROUND(SUM(duration)/3600, 2) AS hours
FROM task_time_logs
WHERE user_id = 10 AND started_at BETWEEN '2026-11-01' AND '2026-11-30 23:59:59' AND ended_at IS NOT NULL AND duration > 0
GROUP BY DATE(started_at) ORDER BY day;

