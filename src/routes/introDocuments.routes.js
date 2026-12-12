const express = require('express');
const router = express.Router();
const { param } = require('express-validator');
const { authenticate, requireAdminOrSettingsAccess } = require('../middleware/auth');
const controller = require('../controllers/introDocuments.controller');

router.use(authenticate);

// GET /api/intro-documents â€” list all (admin management view)
router.get('/', requireAdminOrSettingsAccess, controller.list);

// GET /api/intro-documents/visible â€” list permission-filtered documents for current user
router.get('/visible', controller.listVisible);

// GET /api/intro-documents/:id â€” get single document
router.get('/:id', param('id').isInt(), controller.getOne);

// PUT /api/intro-documents/reorder â€” persist new display order (admin only)
// NOTE: must be registered before '/:id' routes so it isn't captured as an id
router.put('/reorder', requireAdminOrSettingsAccess, controller.reorder);

// POST /api/intro-documents â€” create (admin only)
router.post('/', requireAdminOrSettingsAccess, controller.create);

// PUT /api/intro-documents/:id â€” update (admin only)
router.put('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.update);

// DELETE /api/intro-documents/:id â€” soft delete (admin only)
router.delete('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.remove);

module.exports = router;
