const express = require('express');
const router  = express.Router();
const { body, param } = require('express-validator');
const {
  authenticate, ceoActsAsAdmin, requireAdmin, requireAdminOrTaskApprove,
  canApproveTasks, approveOrTeamHeadGuard, getHeadUserIds,
} = require('../middleware/auth');
const db = require('../config/db');
const tasksController = require('../controllers/tasks.controller');

// All task routes require authentication
router.use(authenticate, ceoActsAsAdmin); // CEO gets Admin-level access on this module

// Owner resolver for a task: assignee + creator. A team head of either may
// approve/reject the task.
async function taskOwnerIds(req) {
  const [rows] = await db.query(
    'SELECT assigned_to, created_by FROM tasks WHERE id = ? AND deleted = 0',
    [req.params.id]
  );
  if (rows.length === 0) return [];
  return [rows[0].assigned_to, rows[0].created_by].filter(Boolean);
}
// A Head's own pending task (self-created or self-completed) can only be
// actioned by Admin / CEO.
async function taskIsHeadSelfAction(req) {
  const [rows] = await db.query(
    'SELECT assigned_to, created_by, is_active FROM tasks WHERE id = ? AND deleted = 0',
    [req.params.id]
  );
  if (rows.length === 0) return false;
  const t = rows[0];
  const heads = await getHeadUserIds();
  if (!heads.has(t.assigned_to)) return false;
  if (t.is_active === 0) return t.created_by === t.assigned_to;
  if (t.is_active === 2) return true;
  return false;
}
const taskApproveGuard = approveOrTeamHeadGuard(canApproveTasks, taskOwnerIds, taskIsHeadSelfAction);

// GET  /api/tasks          — list tasks (filtered by role, paginated, searchable, sortable)
router.get('/', tasksController.list);

// GET  /api/tasks/filter-users   — users the viewer may filter by (team-aware)
router.get('/filter-users', tasksController.filterUsers);

// GET  /api/tasks/filter-options — role-aware projects / teams / users for the Filter popover
router.get('/filter-options', tasksController.filterOptions);

// GET  /api/tasks/pinned          — get current user's pinned tasks
router.get('/pinned', tasksController.getPinnedTasks);

// POST /api/tasks/:id/pin         — pin a task (max 3 per user)
router.post('/:id/pin', param('id').isInt(), tasksController.pinTask);

// DELETE /api/tasks/:id/pin       — unpin a task
router.delete('/:id/pin', param('id').isInt(), tasksController.unpinTask);

// GET  /api/tasks/my-active-timer — get current user's running timer (if any)
router.get('/my-active-timer', async (req, res) => {
  try {
    const db = require('../config/db');
    const [rows] = await db.query(
      `SELECT tat.task_id, tat.started_at, t.title AS task_title
       FROM task_active_timers tat
       JOIN tasks t ON t.id = tat.task_id
       WHERE tat.user_id = ?
       LIMIT 1`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ active: false });
    }

    // Check if AFS is currently active (timer should show as paused)
    const [activeAfs] = await db.query(
      'SELECT id FROM afs_logs WHERE user_id = ? AND end_time IS NULL LIMIT 1',
      [req.user.id]
    );
    const paused = activeAfs.length > 0;

    res.json({ active: true, paused, task_id: rows[0].task_id, task_title: rows[0].task_title, started_at: rows[0].started_at });
  } catch (err) {
    console.error('my-active-timer error:', err);
    res.json({ active: false });
  }
});

// POST /api/tasks          — create task (team member)
router.post(
  '/',
  [body('title').notEmpty().withMessage('Title is required')],
  tasksController.create
);

// GET  /api/tasks/:id      — get single task detail
router.get('/:id', param('id').isInt(), tasksController.getOne);

// PUT  /api/tasks/:id      — update task fields
router.put('/:id', param('id').isInt(), tasksController.update);

// POST /api/tasks/:id/mark-done  — primary assignee marks task done (is_active 1→2)
router.post('/:id/mark-done', param('id').isInt(), tasksController.markDone);

// POST /api/tasks/:id/approve    — admin or task approver approves (0→1 or 2→3)
router.post('/:id/approve', param('id').isInt(), taskApproveGuard, tasksController.approve);

// POST /api/tasks/:id/reject     — admin or task approver rejects (0→4 or 2→1)
router.post('/:id/reject', param('id').isInt(), taskApproveGuard, tasksController.reject);

// POST /api/tasks/:id/resubmit   — creator resubmits rejected task (4→0)
router.post('/:id/resubmit', param('id').isInt(), tasksController.resubmit);

// POST /api/tasks/:id/reopen     — admin or task approver reopens a fully closed task (3→1)
router.post('/:id/reopen', param('id').isInt(), requireAdminOrTaskApprove, tasksController.reopen);


// GET  /api/tasks/:id/activity   — get activity log for a task
router.get('/:id/activity', param('id').isInt(), tasksController.getActivity);

// DELETE /api/tasks/:id          — creator or admin soft-deletes a task
router.delete('/:id', param('id').isInt(), authenticate, ceoActsAsAdmin, tasksController.remove);

// ── Task Comments (Text + Audio) ──────────────────────────────────────────────
const taskCommentsController = require('../controllers/taskComments.controller');

// GET  /api/tasks/:id/comments         — list comments for a task
router.get('/:id/comments', param('id').isInt(), taskCommentsController.getComments);

// POST /api/tasks/:id/comments         — add a text comment
router.post('/:id/comments', param('id').isInt(), taskCommentsController.addTextComment);

// POST /api/tasks/:id/comments/audio   — add an audio comment
router.post(
  '/:id/comments/audio',
  param('id').isInt(),
  taskCommentsController.uploadMiddleware,
  taskCommentsController.addAudioComment
);

// DELETE /api/tasks/:id/comments/:commentId  — delete a comment
router.delete(
  '/:id/comments/:commentId',
  [param('id').isInt(), param('commentId').isInt()],
  taskCommentsController.deleteComment
);

// ── Time Tracking ─────────────────────────────────────────────────────────────
const timeLogsController = require('../controllers/timeLogs.controller');
const { body: bodyV } = require('express-validator');

// POST /api/tasks/:id/timer/start  — start live timer (assignee or admin)
router.post('/:id/timer/start', param('id').isInt(), timeLogsController.startTimer);

// POST /api/tasks/:id/timer/stop   — stop live timer, save log entry
router.post('/:id/timer/stop',  param('id').isInt(), timeLogsController.stopTimer);

// GET  /api/tasks/:id/timer/status — get current user's timer status + who's working
router.get('/:id/timer/status', param('id').isInt(), timeLogsController.getTimerStatus);

// GET  /api/tasks/:id/time-logs         — list all log entries
router.get('/:id/time-logs', param('id').isInt(), timeLogsController.getLogs);

// GET  /api/tasks/:id/time-logs/export  — CSV download
router.get('/:id/time-logs/export', param('id').isInt(), timeLogsController.exportLogs);

// POST /api/tasks/:id/time-logs         — manual entry (admin or task approver)
router.post(
  '/:id/time-logs',
  param('id').isInt(),
  requireAdminOrTaskApprove,
  [
    bodyV('started_at').notEmpty().withMessage('started_at required'),
    bodyV('ended_at').notEmpty().withMessage('ended_at required'),
  ],
  timeLogsController.createLog
);

// PUT  /api/tasks/:taskId/time-logs/:logId  — edit entry (admin or task approver)
router.put(
  '/:id/time-logs/:logId',
  [param('id').isInt(), param('logId').isInt()],
  requireAdminOrTaskApprove,
  timeLogsController.updateLog
);

// DELETE /api/tasks/:taskId/time-logs/:logId  — delete entry (admin or task approver)
router.delete(
  '/:id/time-logs/:logId',
  [param('id').isInt(), param('logId').isInt()],
  requireAdminOrTaskApprove,
  timeLogsController.deleteLog
);

module.exports = router;
