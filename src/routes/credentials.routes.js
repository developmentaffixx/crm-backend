const express = require('express');
const router  = express.Router();
const { authenticate } = require('../middleware/auth');
const ctrl = require('../controllers/credentials.controller');

router.use(authenticate);

// Any authenticated user: sees only credentials assigned to them (scoped in controller)
router.get('/', ctrl.list);

// Managers (admin / CEO / credential_managers)
router.get('/options', ctrl.requireManager, ctrl.options);
router.get('/summary',  ctrl.requireManager, ctrl.summary);
router.get('/audit',    ctrl.requireManager, ctrl.auditLog);
router.post('/import',    ctrl.requireManager, ctrl.importRows);
router.post('/reconcile', ctrl.requireManager, ctrl.reconcile);

// Admin / CEO only
router.get('/settings',  ctrl.requireTopAdmin, ctrl.getSettings);
router.put('/settings',  ctrl.requireTopAdmin, ctrl.updateSettings);
router.post('/settings/apply-recovery', ctrl.requireTopAdmin, ctrl.applyRecoveryDefaults);
router.get('/managers',  ctrl.requireTopAdmin, ctrl.listManagers);
router.post('/managers', ctrl.requireTopAdmin, ctrl.addManager);
router.delete('/managers/:userId', ctrl.requireTopAdmin, ctrl.removeManager);

router.post('/', ctrl.requireManager, ctrl.create);
router.get('/:id', ctrl.getOne);
router.put('/:id', ctrl.requireManager, ctrl.update);
router.post('/:id/reveal', ctrl.reveal);
router.post('/:id/revoke', ctrl.requireManager, ctrl.revoke);
router.post('/:id/access', ctrl.requireManager, ctrl.grantAccess);
router.delete('/:id/access/:userId', ctrl.requireManager, ctrl.revokeAccess);
router.delete('/:id', ctrl.requireTopAdmin, ctrl.remove);

module.exports = router;
