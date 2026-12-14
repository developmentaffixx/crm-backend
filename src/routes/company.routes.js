const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const { authenticate, requireAdminOrSettingsAccess, requireAdminOrSettingsOrOnboarding } = require('../middleware/auth');
const ctrl = require('../controllers/company.controller');
const sampleQuotationCtrl = require('../controllers/sampleQuotationGenerator.controller');

// Multer â€” store in memory, max 2MB (images only)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/svg+xml', 'image/x-icon', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only PNG, JPG, SVG, ICO, WEBP files are allowed'));
  },
});

// Multer â€” for document uploads (PDF, DOCX, DOC), max 10MB
const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
    ];
    const ext = file.originalname.toLowerCase();
    if (allowed.includes(file.mimetype) || ext.endsWith('.pdf') || ext.endsWith('.docx') || ext.endsWith('.doc')) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, DOCX, or DOC files are allowed'));
    }
  },
});

// GET is fully public â€” no auth needed (logo/favicon shown on login page)
router.get('/', ctrl.getCompanySettings);

// All other routes require authentication + admin
router.put('/', authenticate, requireAdminOrSettingsAccess, ctrl.updateCompanySettings);

// Upload images
router.post('/upload-logo',        authenticate, requireAdminOrSettingsAccess, upload.single('logo'),        ctrl.uploadLogo);
router.post('/upload-favicon',     authenticate, requireAdminOrSettingsAccess, upload.single('favicon'),     ctrl.uploadFavicon);
router.post('/upload-upi-qr',      authenticate, requireAdminOrSettingsAccess, upload.single('upi_qr'),     ctrl.uploadUpiQr);
router.post('/upload-letterhead',  authenticate, requireAdminOrSettingsAccess, upload.single('letterhead'),  ctrl.uploadLetterhead);
router.post('/upload-quotation-letterhead', authenticate, requireAdminOrSettingsOrOnboarding, upload.single('letterhead'), ctrl.uploadQuotationLetterhead);

// Remove images
router.delete('/remove-logo',        authenticate, requireAdminOrSettingsAccess, ctrl.removeLogo);
router.delete('/remove-favicon',     authenticate, requireAdminOrSettingsAccess, ctrl.removeFavicon);
router.delete('/remove-upi-qr',      authenticate, requireAdminOrSettingsAccess, ctrl.removeUpiQr);
router.delete('/remove-letterhead',  authenticate, requireAdminOrSettingsAccess, ctrl.removeLetterhead);
router.delete('/remove-quotation-letterhead', authenticate, requireAdminOrSettingsOrOnboarding, ctrl.removeQuotationLetterhead);

// Sample Quotation Generator â€” upload PDF/DOCX/DOC, get back a PDF with quotation letterhead
router.post(
  '/generate-sample-quotation',
  authenticate,
  requireAdminOrSettingsOrOnboarding,
  docUpload.single('document'),
  sampleQuotationCtrl.generateSampleQuotation,
);

// Status check â€” reports which packages are available on the server
router.get('/sample-quotation-status', authenticate, requireAdminOrSettingsOrOnboarding, sampleQuotationCtrl.statusCheck);

module.exports = router;
