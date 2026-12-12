const express = require('express');
const router = express.Router();
const { authenticate, requireAdminOrSettingsAccess } = require('../middleware/auth');
const ctrl = require('../controllers/holidays.controller');

router.use(authenticate);

// Anyone can view holidays
router.get('/', ctrl.list);
router.get('/upcoming', ctrl.upcoming);
router.get('/check/:date', ctrl.checkDate);

// Admin only: manage holidays
router.post('/', requireAdminOrSettingsAccess, ctrl.create);
router.put('/:id', requireAdminOrSettingsAccess, ctrl.update);
router.delete('/:id', requireAdminOrSettingsAccess, ctrl.remove);
router.post('/declare-today', requireAdminOrSettingsAccess, ctrl.declareToday);
router.post('/generate-recurring', requireAdminOrSettingsAccess, ctrl.generateRecurring);

module.exports = router;
