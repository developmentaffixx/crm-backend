const express = require('express');
const router = express.Router();
const { param } = require('express-validator');
const { authenticate, requireAdminOrSettingsAccess } = require('../middleware/auth');
const controller = require('../controllers/ibrsSettings.controller');

router.use(authenticate);

// GET /api/ibrs-settings â€” list all IBRS configs (optionally ?industry_id=X)
router.get('/', controller.list);

// GET /api/ibrs-settings/project/:projectId â€” get IBRS sections for a specific project
router.get('/project/:projectId', param('projectId').isInt(), controller.getByProject);

// GET /api/ibrs-settings/:id â€” get single IBRS config
router.get('/:id', param('id').isInt(), controller.getOne);

// POST /api/ibrs-settings â€” create (admin only)
router.post('/', requireAdminOrSettingsAccess, controller.create);

// PUT /api/ibrs-settings/:id â€” update (admin only)
router.put('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.update);

// DELETE /api/ibrs-settings/:id â€” soft delete (admin only)
router.delete('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.remove);

module.exports = router;
