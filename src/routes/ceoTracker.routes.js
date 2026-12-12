const express = require('express');
const router = express.Router();
const { authenticate, requireAdminOrSubmenu } = require('../middleware/auth');
const ctrl = require('../controllers/ceoTracker.controller');

router.use(authenticate);

// On/Off switch: Settings → Roles & Permissions → Dashboard → "CEO Tracker"
// (module 'dashboard', submenu 'dashboard_ceo_tracker'). Admins always pass.
// Every query is also scoped to req.user.id, so records stay personal.
router.use(requireAdminOrSubmenu('dashboard', 'dashboard_ceo_tracker'));

router.get('/overview', ctrl.overview);

// Daily to-do
router.get('/tasks/pending', ctrl.pendingTasks);
router.post('/tasks/carry-forward', ctrl.carryForward);
router.post('/tasks', ctrl.createTask);
router.put('/tasks/:id', ctrl.updateTask);
router.patch('/tasks/:id/toggle', ctrl.toggleTask);
router.delete('/tasks/:id', ctrl.deleteTask);

// Mandatory recurring tasks
router.get('/mandatory', ctrl.listMandatory);
router.post('/mandatory', ctrl.createMandatory);
router.put('/mandatory/:id', ctrl.updateMandatory);
router.post('/mandatory/:id/toggle', ctrl.toggleMandatory);
router.post('/mandatory/:id/comment', ctrl.commentMandatory);
router.get('/mandatory/:id/activity', ctrl.mandatoryActivity);

// Meetings & activities
router.get('/meetings', ctrl.listMeetings);
router.post('/meetings', ctrl.createMeeting);
router.put('/meetings/:id', ctrl.updateMeeting);
router.delete('/meetings/:id', ctrl.deleteMeeting);

// Analytics, history, AI
router.get('/analytics', ctrl.analytics);
router.get('/history', ctrl.history);
router.get('/ai-reports', ctrl.listAiReports);
router.get('/ai-reports/:id', ctrl.getAiReport);
router.post('/ai-report', ctrl.generateAiReport);

module.exports = router;
