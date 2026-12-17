const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const c = require('../controllers/serviceCapacity.controller');

// Every route needs a logged-in user; c.attachAccess works out what that user may see / do.
router.use(authenticate, c.attachAccess);

router.get('/access', c.getAccess);
router.get('/summary', c.getSummary);
router.get('/health', c.getHealth);

// Requirements + workflow
router.get('/requirements', c.listRequirements);
router.get('/requirements/:id', c.getRequirement);
router.patch('/requirements/:id/assign', c.requireAssign, c.assignRequirement);
router.patch('/requirements/:id/stage', c.updateStage);
router.post('/requirements/:id/close', c.closeRequirement);
router.get('/assignees', c.listAssignees);

// Admin configuration
router.get('/targets', c.listTargets);
router.put('/targets/:serviceId', c.requireConfigure, c.saveTarget);
router.get('/targets/:serviceId/history', c.targetHistory);
router.get('/settings', c.requireConfigure, c.getSettings);
router.put('/settings', c.requireConfigure, c.saveSettings);
router.post('/run', c.requireRun, c.runNow);

// Upcoming exits (cancellation request, non-renewal, discontinuation, completion)
router.get('/events', c.listEvents);
router.post('/events', c.createEvent);
router.delete('/events/:id', c.withdrawEvent);

// Notifications for the logged-in user
router.get('/notifications', c.myNotifications);
router.post('/notifications/read', c.markRead);

// Reports (JSON, or ?format=csv to export)
router.get('/reports/:type', c.report);

module.exports = router;
