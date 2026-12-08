const express = require('express');
const router  = express.Router();
const { body, param } = require('express-validator');
const { authenticate, getUserModulePermission } = require('../middleware/auth');
const { requireLeadAccess } = require('../helpers/leadAccess');
const leadsController = require('../controllers/leads.controller');
const leadSummaryController = require('../controllers/leadSummary.controller');
const leadSwotController = require('../controllers/leadSwot.controller');
const leadSwotNotesController = require('../controllers/leadSwotNotes.controller');
const leadResearchController = require('../controllers/leadResearch.controller');
const leadQualificationController = require('../controllers/leadQualification.controller');
const leadQualificationScoreController = require('../controllers/leadQualificationScore.controller');
const googleSheetSyncController = require('../controllers/googleSheetSync.controller');

// Admins and anyone who can create leads (same rule as the New Lead / More buttons on the Leads page)
async function requireLeadCreate(req, res, next) {
  try {
    if (req.user.is_admin) return next();
    const perms = await getUserModulePermission(req.user.id, 'revenue');
    if (Number(perms.can_create) >= 1) return next();
    return res.status(403).json({ message: 'You do not have permission to create leads' });
  } catch (err) {
    console.error('requireLeadCreate error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
}

// All lead routes require authentication
router.use(authenticate);

// GET  /api/leads/reminders/upcoming — follow-up reminders (must be before /:id)
router.get('/reminders/upcoming', leadsController.getFollowUpReminders);

// GET  /api/leads/queues — counts for the Setter work queues (must be before /:id)
router.get('/queues', leadsController.queues);

// GET  /api/leads/hourly — leads created per hour, per person (coordinator / admin; must be before /:id)
router.get('/hourly', leadsController.hourly);

// GET  /api/leads/recent — newest leads, admin only (must be before /:id)
router.get('/recent', leadsController.recent);

// GET  /api/leads/assignable-users — people a lead can be assigned to (must be before /:id)
router.get('/assignable-users', leadsController.assignableUsers);

// GET  /api/leads/dropdown — lightweight list for dropdowns (id, name, business_name)
router.get('/dropdown', leadsController.dropdown);

// GET  /api/leads/filter-options — distinct values for filter dropdowns
router.get('/filter-options', leadsController.getFilterOptions);

// PATCH /api/leads/:id/assign — assign / unassign one lead (coordinator or admin)
router.patch('/:id/assign', param('id').isInt(), leadsController.assign);

// PATCH /api/leads/bulk-reassign — bulk reassign leads to a user (coordinator or admin)
router.patch('/bulk-reassign', leadsController.bulkReassign);

// GET  /api/leads          — list leads (filtered by role, paginated, sortable)
router.get('/', leadsController.list);

// POST /api/leads          — create lead
router.post(
  '/',
  [body('name').notEmpty().withMessage('Name is required')],
  leadsController.create
);

// GET  /api/leads/sync-google-sheet/info — get Google service account email for sharing
router.get('/sync-google-sheet/info', requireLeadCreate, googleSheetSyncController.getSyncInfo);

// POST /api/leads/sync-google-sheet — import leads from Google Sheet (must be before /:id)
router.post('/sync-google-sheet', requireLeadCreate, googleSheetSyncController.syncFromGoogleSheet);

// GET  /api/leads/:id      — get single lead detail
router.get('/:id', param('id').isInt(), leadsController.getOne);

// PUT  /api/leads/:id      — update lead
router.put('/:id', param('id').isInt(), leadsController.update);

// PATCH /api/leads/:id/status — quick status change
router.patch(
  '/:id/status',
  [param('id').isInt(), body('status').notEmpty().withMessage('Status is required')],
  leadsController.updateStatus
);

// DELETE /api/leads/:id    — soft-delete lead
router.delete('/:id', param('id').isInt(), leadsController.remove);

// POST /api/leads/:id/convert — convert lead to client (admin only)
router.post('/:id/convert', param('id').isInt(), leadsController.convert);

// ── Follow-ups ────────────────────────────────────────────────────────────────

// GET  /api/leads/follow-ups/custom-options — get custom types/outcomes (must be before /:id/follow-ups)
router.get('/follow-ups/custom-options', leadsController.getFollowUpCustomOptions);

// GET  /api/leads/:id/follow-ups   — list follow-ups
router.get('/:id/follow-ups', param('id').isInt(), requireLeadAccess, leadsController.getFollowUps);

// POST /api/leads/:id/follow-ups   — add follow-up
router.post(
  '/:id/follow-ups',
  [
    param('id').isInt(),
    body('note').notEmpty().withMessage('Note is required'),
  ],
  requireLeadAccess, leadsController.addFollowUp
);

// PUT  /api/leads/:id/follow-ups/:followUpId — update follow-up
router.put(
  '/:id/follow-ups/:followUpId',
  [param('id').isInt(), param('followUpId').isInt()],
  requireLeadAccess, leadsController.updateFollowUp
);

// POST /api/leads/:id/summary — generate AI summary + next action
router.post('/:id/summary', param('id').isInt(), requireLeadAccess, leadSummaryController.generateSummary);

// PUT  /api/leads/:id/high-potential — star / un-star a lead
router.put('/:id/high-potential', param('id').isInt(), leadsController.setHighPotential);

// ── Research points (separate from Talk) ──────────────────────────────────────
router.get('/:id/research-points', param('id').isInt(), leadResearchController.list);
router.post('/:id/research-points', param('id').isInt(), leadResearchController.add);
router.put('/:id/research-points/:pointId', [param('id').isInt(), param('pointId').isInt()], leadResearchController.update);
router.delete('/:id/research-points/:pointId', [param('id').isInt(), param('pointId').isInt()], leadResearchController.remove);

// ── SWOT (Talk) ───────────────────────────────────────────────────────────────

// ── SWOT Notes (single paragraph) — must be before /:id/swot/:pointId ─────────
// GET  /api/leads/:id/swot/notes — get notes paragraph
router.get('/:id/swot/notes', param('id').isInt(), requireLeadAccess, leadSwotNotesController.getNotes);

// PUT  /api/leads/:id/swot/notes — save/update notes paragraph
router.put('/:id/swot/notes', [param('id').isInt()], requireLeadAccess, leadSwotNotesController.saveNotes);

// GET  /api/leads/:id/swot — get all SWOT points
router.get('/:id/swot', param('id').isInt(), requireLeadAccess, leadSwotController.getSwot);

// POST /api/leads/:id/swot — add a SWOT point
router.post(
  '/:id/swot',
  [
    param('id').isInt(),
    body('category').isIn(['strength', 'weakness', 'opportunity']).withMessage('Invalid category'),
    body('point').notEmpty().withMessage('Point is required'),
  ],
  requireLeadAccess, leadSwotController.addSwotPoint
);

// PUT  /api/leads/:id/swot/:pointId — update a SWOT point
router.put(
  '/:id/swot/:pointId',
  [param('id').isInt(), param('pointId').isInt(), body('point').notEmpty()],
  requireLeadAccess, leadSwotController.updateSwotPoint
);

// DELETE /api/leads/:id/swot/:pointId — delete a SWOT point
router.delete(
  '/:id/swot/:pointId',
  [param('id').isInt(), param('pointId').isInt()],
  requireLeadAccess, leadSwotController.deleteSwotPoint
);

// ── Lead Qualification Checklist ───────────────────────────────────────────────

// GET  /api/leads/:id/qualification — get qualification checklist
router.get('/:id/qualification', param('id').isInt(), requireLeadAccess, leadQualificationController.getQualification);

// PUT  /api/leads/:id/qualification — save/update qualification checklist
router.put('/:id/qualification', [param('id').isInt()], requireLeadAccess, leadQualificationController.saveQualification);

// ── Lead Qualification Score (New scoring system) ──────────────────────────────

// GET  /api/leads/:id/qualification-score — get qualification score
router.get('/:id/qualification-score', param('id').isInt(), requireLeadAccess, leadQualificationScoreController.getScore);

// PUT  /api/leads/:id/qualification-score — save/update qualification score
router.put('/:id/qualification-score', [param('id').isInt()], requireLeadAccess, leadQualificationScoreController.saveScore);

module.exports = router;
