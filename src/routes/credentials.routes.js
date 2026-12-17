const express = require('express');
const router  = express.Router();
const { authenticate } = require('../middleware/auth');
const ctrl = require('../controllers/credentials.controller');

// Access is controlled from Settings > Roles & Permissions > Credentials (OFF by default).
// View: 0 none / 1 own assigned / 2 all. Create, Edit, Delete are separate toggles.
router.use(authenticate);
router.use(ctrl.requireView);

router.get('/', ctrl.list);
router.get('/options', ctrl.requireOptions, ctrl.options);

router.get('/summary',  ctrl.requireViewAll, ctrl.summary);
router.get('/audit',    ctrl.requireViewAll, ctrl.auditLog);
router.post('/import',    ctrl.requireCreate, ctrl.importRows);
router.post('/reconcile', ctrl.requireCreate, ctrl.reconcile);

// Admin / CEO only
router.get('/settings',  ctrl.requireTopAdmin, ctrl.getSettings);
router.put('/settings',  ctrl.requireTopAdmin, ctrl.updateSettings);
router.post('/settings/apply-recovery', ctrl.requireTopAdmin, ctrl.applyRecoveryDefaults);

router.post('/', ctrl.requireCreate, ctrl.create);
router.get('/:id', ctrl.getOne);
router.put('/:id', ctrl.requireEdit, ctrl.update);
router.post('/:id/reveal', ctrl.reveal);
router.post('/:id/revoke', ctrl.requireEdit, ctrl.revoke);
router.post('/:id/access', ctrl.requireEdit, ctrl.grantAccess);
router.delete('/:id/access/:userId', ctrl.requireEdit, ctrl.revokeAccess);
router.delete('/:id', ctrl.requireDelete, ctrl.remove);

module.exports = router;
