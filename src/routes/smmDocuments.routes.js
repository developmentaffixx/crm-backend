const express = require('express');
const router = express.Router();
const { param } = require('express-validator');
const { authenticate, requireAdminOrSettingsAccess } = require('../middleware/auth');
const controller = require('../controllers/smmDocuments.controller');

router.use(authenticate);

// GET /api/smm-documents â€” list all (admin settings)
router.get('/', controller.list);

// GET /api/smm-documents/page/:page â€” get visible documents for a specific page
router.get('/page/:page', controller.getByPage);

// GET /api/smm-documents/:id â€” get single document
router.get('/:id', param('id').isInt(), controller.getOne);

// POST /api/smm-documents â€” create (admin only)
router.post('/', requireAdminOrSettingsAccess, controller.create);

// PUT /api/smm-documents/:id â€” update (admin only)
router.put('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.update);

// PATCH /api/smm-documents/:id/toggle-page â€” toggle page visibility (admin only)
router.patch('/:id/toggle-page', requireAdminOrSettingsAccess, param('id').isInt(), controller.togglePageVisibility);

// DELETE /api/smm-documents/:id â€” soft delete (admin only)
router.delete('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.remove);

module.exports = router;
