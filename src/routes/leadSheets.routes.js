const express = require('express');
const router = express.Router();
const { param } = require('express-validator');
const { authenticate, requireAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/leadSheets.controller');

router.use(authenticate, requireAdmin);

router.get('/', ctrl.list);
router.put('/:userId', param('userId').isInt(), ctrl.save);
router.put('/:userId/enabled', param('userId').isInt(), ctrl.setEnabled);
router.post('/:userId/sync-now', param('userId').isInt(), ctrl.syncNow);
router.delete('/:userId', param('userId').isInt(), ctrl.remove);

module.exports = router;
