const express = require('express');
const router  = express.Router();
const { body, param } = require('express-validator');
const multer  = require('multer');
const path    = require('path');
const {
  authenticate, ceoActsAsAdmin, requireAdmin, requireAdminOrTicketApprove,
  canApproveTickets, approveOrTeamHeadGuard, isCeoUser, getHeadUserIds,
} = require('../middleware/auth');
const db = require('../config/db');
const ticketsController = require('../controllers/tickets.controller');

// Owner resolver for a ticket: assignee + reporter. A team head of either may
// approve/reject the ticket.
async function ticketOwnerIds(req) {
  const [rows] = await db.query(
    'SELECT assigned_to, reported_by FROM tickets WHERE id = ? AND deleted = 0',
    [req.params.id]
  );
  if (rows.length === 0) return [];
  return [rows[0].assigned_to, rows[0].reported_by].filter(Boolean);
}
// CEO can action ticket approvals like Admin.
const canApproveTicketsOrCeo = async (user) => (await canApproveTickets(user)) || (await isCeoUser(user));

// A Head's own ticket request (mark-done or deadline extension on a ticket
// assigned to themselves) can only be actioned by Admin / CEO.
async function ticketIsHeadSelfAction(req) {
  const [rows] = await db.query(
    'SELECT assigned_to, marked_done_by, status FROM tickets WHERE id = ? AND deleted = 0',
    [req.params.id]
  );
  if (rows.length === 0) return false;
  const t = rows[0];
  const heads = await getHeadUserIds();
  if (!heads.has(t.assigned_to)) return false;
  if (req.params.extId) {
    const [ex] = await db.query(
      'SELECT requested_by FROM ticket_deadline_extension_requests WHERE id = ? AND ticket_id = ? AND deleted = 0',
      [req.params.extId, req.params.id]
    );
    return ex.length > 0 && ex[0].requested_by === t.assigned_to;
  }
  return t.status === 'pending_done' && t.marked_done_by === t.assigned_to;
}
const ticketApproveGuard = approveOrTeamHeadGuard(canApproveTicketsOrCeo, ticketOwnerIds, ticketIsHeadSelfAction);

// Multer config for ticket attachments
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, path.join(__dirname, '../../uploads')),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `ticket-${Date.now()}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.gif', '.pdf', '.doc', '.docx'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(null, false); // silently skip unsupported files instead of throwing
    }
  },
});

// Wrapper to handle multer errors gracefully
function handleUpload(req, res, next) {
  upload.array('attachments', 5)(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ message: err.message });
    }
    if (err) {
      return res.status(400).json({ message: err.message });
    }
    next();
  });
}

// All ticket routes require authentication
router.use(authenticate, ceoActsAsAdmin); // CEO gets Admin-level access on this module

// GET  /api/tickets/stats   — dashboard stats
router.get('/stats', ticketsController.stats);

// GET  /api/tickets/filter-users — users the viewer may filter by (team-aware)
router.get('/filter-users', ticketsController.filterUsers);

// GET  /api/tickets/filter-options — role-aware projects / teams / users for the Filter popover
router.get('/filter-options', ticketsController.filterOptions);

// GET  /api/tickets/pinned  — get current user's pinned tickets
router.get('/pinned', ticketsController.getPinnedTickets);

// POST /api/tickets/:id/pin  — pin a ticket (max 3 per user)
router.post('/:id/pin', param('id').isInt(), ticketsController.pinTicket);

// DELETE /api/tickets/:id/pin — unpin a ticket
router.delete('/:id/pin', param('id').isInt(), ticketsController.unpinTicket);

// GET  /api/tickets/my-active-timer — get current user's running ticket timer
router.get('/my-active-timer', ticketsController.getMyActiveTimer);

// GET  /api/tickets         — list tickets
router.get('/', ticketsController.list);

// POST /api/tickets         — create ticket
router.post(
  '/',
  handleUpload,
  [body('title').notEmpty().withMessage('Title is required')],
  ticketsController.create
);

// GET  /api/tickets/:id     — get single ticket detail
router.get('/:id', param('id').isInt(), ticketsController.getOne);

// PUT  /api/tickets/:id     — update ticket
router.put(
  '/:id',
  handleUpload,
  param('id').isInt(),
  ticketsController.update
);

// DELETE /api/tickets/:id   — soft-delete ticket
router.delete('/:id', param('id').isInt(), ticketsController.remove);

// ── Comments ──────────────────────────────────────────────────────────────────

// POST /api/tickets/:id/comments
router.post(
  '/:id/comments',
  [
    param('id').isInt(),
    body('comment').notEmpty().withMessage('Comment is required'),
  ],
  ticketsController.addComment
);

// ── Timer (Work mode — start/stop) ────────────────────────────────────────────

// POST /api/tickets/:id/timer/start
router.post('/:id/timer/start', param('id').isInt(), ticketsController.startTimer);

// POST /api/tickets/:id/timer/stop
router.post('/:id/timer/stop', param('id').isInt(), ticketsController.stopTimer);

// GET /api/tickets/:id/timer/status
router.get('/:id/timer/status', param('id').isInt(), ticketsController.getTimerStatus);

// GET /api/tickets/:id/timer/logs
router.get('/:id/timer/logs', param('id').isInt(), ticketsController.getTimerLogs);

// ── Time Logs (legacy manual entry) ──────────────────────────────────────────

// POST /api/tickets/:id/time-logs
router.post(
  '/:id/time-logs',
  [
    param('id').isInt(),
    body('minutes').isInt({ min: 1 }).withMessage('Minutes must be at least 1'),
  ],
  ticketsController.addTimeLog
);

// ── Attachments ───────────────────────────────────────────────────────────────

// DELETE /api/tickets/:id/attachments/:attachmentId
router.delete(
  '/:id/attachments/:attachmentId',
  [param('id').isInt(), param('attachmentId').isInt()],
  ticketsController.removeAttachment
);

// POST /api/tickets/:id/reopen  — admin or ticket approver reopens resolved ticket
router.post('/:id/reopen', param('id').isInt(), requireAdminOrTicketApprove, ticketsController.reopen);

// GET /api/tickets/:id/activity  — full activity log
router.get('/:id/activity', param('id').isInt(), ticketsController.getActivity);

// ── Mark as Done / Approve / Reject ──────────────────────────────────────────

// POST /api/tickets/:id/mark-done  — assigned user or reporter marks ticket done (pending approval)
router.post('/:id/mark-done', param('id').isInt(), ticketsController.markDone);

// POST /api/tickets/:id/approve-done  — admin or ticket approver approves completion
router.post('/:id/approve-done', param('id').isInt(), ticketApproveGuard, ticketsController.approveDone);

// POST /api/tickets/:id/reject-done   — admin or ticket approver rejects completion
router.post('/:id/reject-done', param('id').isInt(), ticketApproveGuard, ticketsController.rejectDone);

// ── Deadline Extension Requests ──────────────────────────────────────────────

// GET /api/tickets/:id/extension-requests — list extension requests for a ticket
router.get('/:id/extension-requests', param('id').isInt(), ticketsController.getExtensionRequests);

// POST /api/tickets/:id/extension-request — create new extension request
router.post(
  '/:id/extension-request',
  [
    param('id').isInt(),
    body('requested_deadline').isDate().withMessage('requested_deadline (YYYY-MM-DD) required'),
    body('reason').notEmpty().withMessage('reason required'),
  ],
  ticketsController.createExtensionRequest
);

// POST /api/tickets/:id/extension-request/:extId/approve  (admin or ticket approver)
router.post(
  '/:id/extension-request/:extId/approve',
  [param('id').isInt(), param('extId').isInt()],
  ticketApproveGuard,
  ticketsController.approveExtensionRequest
);

// POST /api/tickets/:id/extension-request/:extId/reject   (admin or ticket approver)
router.post(
  '/:id/extension-request/:extId/reject',
  [param('id').isInt(), param('extId').isInt()],
  ticketApproveGuard,
  ticketsController.rejectExtensionRequest
);

// DELETE /api/tickets/:id/extension-request/:extId/cancel  (requester cancels own)
router.delete(
  '/:id/extension-request/:extId/cancel',
  [param('id').isInt(), param('extId').isInt()],
  ticketsController.cancelExtensionRequest
);

module.exports = router;
