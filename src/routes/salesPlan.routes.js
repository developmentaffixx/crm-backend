const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const salesPlanController = require('../controllers/salesPlan.controller');

// All routes require authentication
router.use(authenticate);

// GET /api/sales-plan — all authenticated users can view
router.get('/', salesPlanController.getAll);

// PUT /api/sales-plan/:section — admin or Sales Edit + View All can update
router.put('/:section', salesPlanController.requirePlanManager, salesPlanController.updateSection);

// PATCH /api/sales-plan/:section/visibility — admin only toggle visibility for users
router.patch('/:section/visibility', salesPlanController.requirePlanManager, salesPlanController.toggleVisibility);

module.exports = router;
