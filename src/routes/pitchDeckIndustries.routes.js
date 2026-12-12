const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const { param } = require('express-validator');
const { authenticate, requireAdminOrSettingsAccess } = require('../middleware/auth');
const controller = require('../controllers/pitchDeckIndustries.controller');

// Multer for image uploads (max 5MB, images only)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only PNG, JPG, WEBP files are allowed'));
  },
});

// All routes require authentication
router.use(authenticate);

// GET  /api/pitch-deck-industries â€” list all active industries
router.get('/', controller.list);

// GET  /api/pitch-deck-industries/:id â€” get single industry
router.get('/:id', param('id').isInt(), controller.getOne);

// POST /api/pitch-deck-industries â€” create industry
router.post('/', requireAdminOrSettingsAccess, controller.create);

// PUT  /api/pitch-deck-industries/:id â€” update industry
router.put('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.update);

// POST /api/pitch-deck-industries/:id/upload/:slot â€” upload image for a slide slot
router.post('/:id/upload/:slot', requireAdminOrSettingsAccess, upload.single('image'), controller.uploadImage);

// DELETE /api/pitch-deck-industries/:id â€” soft delete (deactivate)
router.delete('/:id', requireAdminOrSettingsAccess, param('id').isInt(), controller.remove);

module.exports = router;
