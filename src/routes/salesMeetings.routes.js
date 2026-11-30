const express = require('express');
const router  = express.Router();
const { param } = require('express-validator');
const { authenticate } = require('../middleware/auth');
const ctrl = require('../controllers/salesMeetings.controller');

router.use(authenticate);
// Resolves the user's Sales → Meetings access (menu level + on/off switches from
// Settings → Roles & Permissions). Each handler then enforces its own switch.
router.use(ctrl.loadAccess);

const id = param('id').isInt();

// GET  /api/sales-meetings            list (date range, person, lead filter), scoped by access level
router.get('/', ctrl.list);

// GET  /api/sales-meetings/stats      weekly + monthly progress, attendance rate
router.get('/stats', ctrl.stats);

// GET  /api/sales-meetings/queue      "needs attention" list for the current user
router.get('/queue', ctrl.queue);

// GET  /api/sales-meetings/attendees  people who can be the Closer (?scope=any: anyone who can book or attend)
router.get('/attendees', ctrl.attendees);

// GET  /api/sales-meetings/report     Team Meetings report (needs the Team Reports switch)
router.get('/report', ctrl.report);

// POST /api/sales-meetings            book a meeting (needs the Book switch)
router.post('/', ctrl.create);

// GET  /api/sales-meetings/:id        single meeting with prep, report and timeline
router.get('/:id', id, ctrl.getOne);

// PUT  /api/sales-meetings/:id        edit details / reassign the Closer (needs the Edit switch)
router.put('/:id', id, ctrl.update);

// PATCH /api/sales-meetings/:id/pre-confirm   client confirmed time and place
router.patch('/:id/pre-confirm', id, ctrl.preConfirm);

// ── Closer lifecycle ─────────────────────────────────────────────────────────
router.post('/:id/accept',        id, ctrl.accept);        // 1. accept the assignment
router.post('/:id/reject',        id, ctrl.reject);        // 1. reject (reason required)
router.put('/:id/prep',           id, ctrl.savePrep);      // 2. save preparation draft
router.post('/:id/prep/complete', id, ctrl.completePrep);  // 2. mark preparation complete
router.post('/:id/arrive',        id, ctrl.arrive);        // 3. arrived / joined
router.post('/:id/start',         id, ctrl.start);         // 3. meeting started
router.post('/:id/complete',      id, ctrl.complete);      // 3. meeting completed
router.post('/:id/no-show',       id, ctrl.noShow);        // 3. client did not attend
router.post('/:id/report',        id, ctrl.submitReport);  // 4. mandatory completion report
router.post('/:id/post-message',  id, ctrl.postMessage);   // 5. exact post-meeting message
router.post('/:id/reschedule',    id, ctrl.reschedule);    // new linked meeting
router.post('/:id/cancel',        id, ctrl.cancel);

// DELETE /api/sales-meetings/:id      soft delete (needs the Delete switch)
router.delete('/:id', id, ctrl.remove);

module.exports = router;
