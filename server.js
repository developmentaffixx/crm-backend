require('dotenv').config();
const express = require('express');
const http    = require('http');
const cors    = require('cors');
const { initSocket } = require('./src/config/socket');

const authRoutes      = require('./src/routes/auth.routes');
const tasksRoutes     = require('./src/routes/tasks.routes');
const approvalsRoutes = require('./src/routes/approvals.routes');
const usersRoutes     = require('./src/routes/users.routes');
const settingsRoutes  = require('./src/routes/settings.routes');
const emailRoutes     = require('./src/routes/email.routes');
const companyRoutes   = require('./src/routes/company.routes');
const leadsRoutes     = require('./src/routes/leads.routes');
const leadSheetsRoutes = require('./src/routes/leadSheets.routes');
const invoicesRoutes  = require('./src/routes/invoices.routes');
const expensesRoutes  = require('./src/routes/expenses.routes');
const capitalRoutes   = require('./src/routes/capital.routes');
const assetsRoutes    = require('./src/routes/assets.routes');

const payrollRoutes   = require('./src/routes/payroll.routes');
const projectsRoutes  = require('./src/routes/projects.routes');
const clientsRoutes   = require('./src/routes/clients.routes');
const calendarRoutes  = require('./src/routes/calendar.routes');
const leavesRoutes   = require('./src/routes/leaves.routes');
const reimbursementsRoutes = require('./src/routes/reimbursements.routes');
const announcementsRoutes = require('./src/routes/announcements.routes');
const attendanceRoutes   = require('./src/routes/attendance.routes');
const dashboardRoutes    = require('./src/routes/dashboard.routes');
const compensationRoutes = require('./src/routes/compensation.routes');
const ticketsRoutes = require('./src/routes/tickets.routes');
const teamsRoutes   = require('./src/routes/teams.routes');
const chatRoutes    = require('./src/routes/chat.routes');
const vendorAgreementsRoutes = require('./src/routes/vendorAgreements.routes');
const pitchDeckIndustriesRoutes = require('./src/routes/pitchDeckIndustries.routes');
const meetingsRoutes = require('./src/routes/meetings.routes');
const reportsRoutes  = require('./src/routes/reports.routes');
const contentWriteRoutes = require('./src/routes/contentWrite.routes');
const contentCalendarRoutes = require('./src/routes/contentCalendar.routes');
const shootsRoutes = require('./src/routes/shoots.routes');
const ibrsSettingsRoutes = require('./src/routes/ibrsSettings.routes');
const clientPlansRoutes  = require('./src/routes/clientPlans.routes');
const workScheduleRoutes = require('./src/routes/workSchedule.routes');
const holidaysRoutes     = require('./src/routes/holidays.routes');
const onboardingRoutes   = require('./src/routes/onboarding.routes');
const interviewSchedulerRoutes = require('./src/routes/interviewScheduler.routes');
const dailyReportsRoutes = require('./src/routes/dailyReports.routes');
const weeklyReviewsRoutes = require('./src/routes/weeklyReviews.routes');
const monthlyEvaluationsRoutes = require('./src/routes/monthlyEvaluations.routes');
const notificationsRoutes = require('./src/routes/notifications.routes');
const recurringExpensesRoutes = require('./src/routes/recurringExpenses.routes');
const proposalPlansRoutes      = require('./src/routes/proposalPlans.routes');
const proposalEngineRoutes     = require('./src/routes/proposalEngine.routes');
const serviceCyclesRoutes      = require('./src/routes/serviceCycles.routes');
const projectServicesRoutes    = require('./src/routes/projectServices.routes');
const withdrawalsRoutes        = require('./src/routes/withdrawals.routes');
const withdrawalReturnsRoutes  = require('./src/routes/withdrawalReturns.routes');
const loansRoutes              = require('./src/routes/loans.routes');
const otherCreditsRoutes       = require('./src/routes/otherCredits.routes');
const salesPlanRoutes          = require('./src/routes/salesPlan.routes');
const plansRoutes              = require('./src/routes/plans.routes');
const dailyJournalRoutes       = require('./src/routes/dailyJournal.routes');
const adsCampaignsRoutes       = require('./src/routes/adsCampaigns.routes');
const monthlyReportRoutes      = require('./src/routes/monthlyReport.routes');
const smmReportsRoutes         = require('./src/routes/smmReports.routes');
const socialOverviewRoutes     = require('./src/routes/socialOverview.routes');
const clientPortalRoutes       = require('./src/routes/clientPortal.routes');
const contentCalendarSlotsRoutes = require('./src/routes/contentCalendarSlots.routes');
const revenueIntroDocumentsRoutes = require('./src/routes/revenueIntroDocuments.routes');
const introDocumentsRoutes   = require('./src/routes/introDocuments.routes');
const softwareLicensesRoutes = require('./src/routes/softwareLicenses.routes');
const inventoriesRoutes      = require('./src/routes/inventories.routes');
const aiLabsRoutes           = require('./src/routes/aiLabs.routes');
const quotationsRoutes       = require('./src/routes/quotations.routes');
const smmDocumentsRoutes     = require('./src/routes/smmDocuments.routes');
const pmDashboardRoutes      = require('./src/routes/pmDashboard.routes');
const hrDashboardRoutes      = require('./src/routes/hrDashboard.routes');
const financeDashboardRoutes = require('./src/routes/financeDashboard.routes');
const ceoDashboardRoutes     = require('./src/routes/ceoDashboard.routes');
const salesDashboardRoutes   = require('./src/routes/salesDashboard.routes');
const serviceCapacityRoutes  = require('./src/routes/serviceCapacity.routes');
const ceoRemindersRoutes     = require('./src/routes/ceoReminders.routes');
const ceoTrackerRoutes       = require('./src/routes/ceoTracker.routes');
const salesMeetingsRoutes    = require('./src/routes/salesMeetings.routes');
const meetingMomsRoutes      = require('./src/routes/meetingMoms.routes');
const meetingRequestsRoutes  = require('./src/routes/meetingRequests.routes');
const credentialsRoutes      = require('./src/routes/credentials.routes');

const app    = express();
const server = http.createServer(app);
const PORT   = process.env.PORT || 5000;

// ── Socket.IO ─────────────────────────────────────────────────────────────────
initSocket(server);

// ── Middleware ────────────────────────────────────────────────────────────────
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
  : ['http://localhost:5173'];

app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}));

// Handle preflight requests explicitly
app.options('*', cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}));
app.use(express.json());

// Attach socket emit helper to all routes
const socketEmitMiddleware = require('./src/middleware/socketEmit');
app.use(socketEmitMiddleware);

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/api/auth',      authRoutes);
app.use('/api/tasks',     tasksRoutes);
app.use('/api/approvals', approvalsRoutes);
app.use('/api/users',     usersRoutes);
app.use('/api/settings/email', emailRoutes);
app.use('/api/settings/company', companyRoutes);
app.use('/api/settings',  settingsRoutes);
app.use('/api/lead-sheets',       leadSheetsRoutes);
app.use('/api/leads',            leadsRoutes);
app.use('/api/invoices',         invoicesRoutes);
app.use('/api/expenses',         expensesRoutes);
app.use('/api/capital',          capitalRoutes);
app.use('/api/assets',           assetsRoutes);

app.use('/api/payroll',          payrollRoutes);
app.use('/api/projects',         projectsRoutes);
app.use('/api/clients',          clientsRoutes);
app.use('/api/calendar',         calendarRoutes);
app.use('/api/leaves',           leavesRoutes);
app.use('/api/reimbursements',   reimbursementsRoutes);
app.use('/api/announcements',    announcementsRoutes);
app.use('/api/attendance',       attendanceRoutes);
app.use('/api/dashboard',        dashboardRoutes);
app.use('/api/compensation',    compensationRoutes);
app.use('/api/tickets',          ticketsRoutes);
app.use('/api/teams',            teamsRoutes);
app.use('/api/chat',             chatRoutes);
app.use('/api/vendor-agreements', vendorAgreementsRoutes);
app.use('/api/pitch-deck-industries', pitchDeckIndustriesRoutes);
app.use('/api/meetings',              meetingsRoutes);
app.use('/api/reports',               reportsRoutes);
app.use('/api/content-write',         contentWriteRoutes);
app.use('/api/content-calendar',      contentCalendarRoutes);
app.use('/api/shoots',                shootsRoutes);
app.use('/api/ibrs-settings',         ibrsSettingsRoutes);
app.use('/api/client-plans',          clientPlansRoutes);
app.use('/api/work-schedule',         workScheduleRoutes);
app.use('/api/holidays',              holidaysRoutes);
app.use('/api/onboarding',            onboardingRoutes);
app.use('/api/interview-scheduler',   interviewSchedulerRoutes);
app.use('/api/daily-reports',         dailyReportsRoutes);
app.use('/api/weekly-reviews',        weeklyReviewsRoutes);
app.use('/api/monthly-evaluations',   monthlyEvaluationsRoutes);
app.use('/api/notifications',         notificationsRoutes);
app.use('/api/recurring-expenses',    recurringExpensesRoutes);
app.use('/api/proposal-plans',        proposalPlansRoutes);
app.use('/api/proposal-engine',       proposalEngineRoutes);
app.use('/api/projects',              serviceCyclesRoutes);
app.use('/api/projects',              projectServicesRoutes);
app.use('/api/withdrawals',           withdrawalsRoutes);
app.use('/api/withdrawal-returns',    withdrawalReturnsRoutes);
app.use('/api/loans',                 loansRoutes);
app.use('/api/other-credits',         otherCreditsRoutes);
app.use('/api/sales-plan',            salesPlanRoutes);
app.use('/api/plans',                 plansRoutes);
app.use('/api/daily-journal',         dailyJournalRoutes);
app.use('/api/ads-campaigns',         adsCampaignsRoutes);
app.use('/api/monthly-reports',       monthlyReportRoutes);
app.use('/api/smm-reports',           smmReportsRoutes);
app.use('/api/social-overview',       socialOverviewRoutes);
app.use('/api/client-portal',        clientPortalRoutes);
app.use('/api/content-calendar-slots', contentCalendarSlotsRoutes);
app.use('/api/revenue-intro-documents', revenueIntroDocumentsRoutes);
app.use('/api/intro-documents',         introDocumentsRoutes);
app.use('/api/software-licenses',      softwareLicensesRoutes);
app.use('/api/inventories',            inventoriesRoutes);
app.use('/api/ai-labs',                aiLabsRoutes);
app.use('/api/quotations',             quotationsRoutes);
app.use('/api/smm-documents',          smmDocumentsRoutes);
app.use('/api/pm-dashboard',           pmDashboardRoutes);
app.use('/api/hr-dashboard',           hrDashboardRoutes);
app.use('/api/finance-dashboard',      financeDashboardRoutes);
app.use('/api/ceo-dashboard',          ceoDashboardRoutes);
app.use('/api/sales-dashboard',        salesDashboardRoutes);
app.use('/api/service-capacity',       serviceCapacityRoutes);
app.use('/api/ceo-reminders',          ceoRemindersRoutes);
app.use('/api/ceo-tracker',            ceoTrackerRoutes);
app.use('/api/sales-meetings',         salesMeetingsRoutes);
app.use('/api/meeting-moms',           meetingMomsRoutes);
app.use('/api/meeting-requests',       meetingRequestsRoutes);
app.use('/api/credentials',            credentialsRoutes);

// Rule Book — accessible to all authenticated users (not admin-only)
const { authenticate: authMiddleware } = require('./src/middleware/auth');
const docTemplatesCtrl = require('./src/controllers/documentTemplates.controller');
app.get('/api/rule-book', authMiddleware, docTemplatesCtrl.getRuleBook);

// Serve uploaded files (logos, favicons)
const path = require('path');
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// ── DB connection check ───────────────────────────────────────────────────────
app.get('/api/health/db', async (_req, res) => {
  try {
    const db = require('./src/config/db');
    await db.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected' });
  } catch (err) {
    res.status(500).json({ status: 'error', db: err.message });
  }
});

// ── 404 handler ───────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ message: 'Route not found' }));

// ── Global error handler ──────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  if (process.env.NODE_ENV !== 'production') {
    res.status(500).json({ message: err.message, stack: err.stack });
  } else {
    res.status(500).json({ message: 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`✅  CRM Task API running on http://localhost:${PORT}`);
  console.log(`🔌  Socket.IO ready for real-time connections`);

  // ── Ensure Team Management tables exist (auto-migrate on startup) ──────────
  require('./src/config/ensureTeamTables')();

  // ── Ensure CEO Reminder tables exist (auto-migrate on startup) ─────────────
  require('./src/config/ensureReminderTables')();

  // ── Ensure CEO Tracker tables exist (Founder's Dashboard → CEO Tracker) ────
  require('./src/config/ensureCeoTrackerTables')();

  // ── Ensure Sales Meetings table exists (Revenue → Meetings) ────────────────
  require('./src/config/ensureSalesMeetingsTable')();
  require('./src/config/ensureLeadTables')();
  require('./src/config/ensureMeetingMomTables')();
  require('./src/config/ensureMeetingRequestsTable')();
  require('./src/config/ensureCredentialsTables')();
  require('./src/config/ensureExtensionColumns')();
  require('./src/config/ensureOnboardingBColumns')();
  require('./src/config/ensureLeaveCoordinator')();
  require('./src/config/ensureRoleExecutive')();
  require('./src/config/ensureServiceCapacity')();   // Service Capacity Monitoring tables
  require('./src/controllers/projectAllocation.controller').ensureSchema();

  // ── One-time: Ensure bank_account_name column exists in company_settings ───
  const db = require('./src/config/db');
  db.query("ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS bank_account_name VARCHAR(255) NOT NULL DEFAULT 'SCALEFORGE PRIVATE LIMITED' AFTER social_facebook")
    .then(() => db.query("UPDATE company_settings SET bank_account_name = 'SCALEFORGE PRIVATE LIMITED' WHERE id = 1 AND (bank_account_name = '' OR bank_account_name IS NULL)"))
    .catch(err => console.error('⚠️  company_settings bank_account_name check error (non-fatal):', err.message));

  // ── One-time: Sync lead_stage with status for existing data ─────────────────
  db.query("UPDATE leads SET status = 'Won', lead_stage = 'Won', lead_score = 5, temperature = 'hot' WHERE client_code IS NOT NULL AND client_code != '' AND (status != 'Won' OR lead_stage != 'Won')")
    .then(() => db.query("UPDATE leads SET lead_stage = 'New' WHERE lead_stage = 'Cold'"))
    .then(() => db.query("UPDATE leads SET lead_stage = 'Meeting' WHERE lead_stage = 'Meeting Scheduled'"))
    .then(() => db.query("UPDATE leads SET lead_stage = 'Proposal' WHERE lead_stage = 'Proposal Sent'"))
    .then(() => db.query("UPDATE leads SET status = lead_stage WHERE status != lead_stage AND lead_stage IS NOT NULL AND client_code IS NULL"))
    .then(() => console.log('✅  Lead stages synced'))
    .catch(err => console.error('⚠️  Lead stage sync error (non-fatal):', err.message));
  // ── One-time: Ensure can_complete column and reschedule_history table exist ──
  db.query("ALTER TABLE role_permissions ADD COLUMN IF NOT EXISTS can_complete TINYINT(1) NOT NULL DEFAULT 0")
    .catch(err => console.error('⚠️  role_permissions can_complete check error (non-fatal):', err.message));
  db.query("ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS can_complete TINYINT(1) NOT NULL DEFAULT 0")
    .catch(err => console.error('⚠️  user_permissions can_complete check error (non-fatal):', err.message));
  // ── One-time: Ensure is_visible column exists in daily_targets_settings ──────
  db.query("ALTER TABLE daily_targets_settings ADD COLUMN IF NOT EXISTS is_visible TINYINT(1) NOT NULL DEFAULT 1")
    .catch(err => console.error('⚠️  daily_targets_settings is_visible check error (non-fatal):', err.message));
  db.query(`CREATE TABLE IF NOT EXISTS content_calendar_reschedule_history (
    id INT AUTO_INCREMENT PRIMARY KEY,
    item_type ENUM('post', 'shoot', 'ad') NOT NULL,
    item_id INT NOT NULL,
    old_date VARCHAR(50) DEFAULT NULL,
    new_date VARCHAR(50) DEFAULT NULL,
    reason TEXT NOT NULL,
    rescheduled_by INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_item (item_type, item_id)
  )`).catch(err => console.error('⚠️  content_calendar_reschedule_history table check error (non-fatal):', err.message));

  // ── Start Performance Review Cron ──────────────────────────────────────────
  const { startPerformanceCron } = require('./src/jobs/performanceCron');
  startPerformanceCron();

  // ── Start Recurring Expenses Cron ───────────────────────────────────────────
  const { startRecurringExpensesCron } = require('./src/jobs/recurringExpensesCron');
  startRecurringExpensesCron();

  // ── Start Auto Clock-Out Cron (7:00 PM IST daily) ───────────────────────────
  // DISABLED: Auto clock-out caused mid-day issues on server restarts.
  // Timers are now stopped automatically when the user manually clocks out.
  // const { startAutoClockOutCron } = require('./src/jobs/autoClockOutCron');
  // startAutoClockOutCron();

  // ── Start Cycle Activation Cron (06:00 IST daily) ───────────────────────────
  const { startCycleActivationCron } = require('./src/jobs/cycleActivationCron');
  startCycleActivationCron();

  // ── Start CEO Reminders Cron (every 5 min: due-soon + overdue alerts) ──────
  const { startCeoRemindersCron } = require('./src/jobs/ceoRemindersCron');
  startCeoRemindersCron();

// ── Start Lead Sheets Cron (every minute: import rows from each user's live Google Sheet) ──
const { startLeadSheetsCron } = require('./src/jobs/leadSheetsCron');
startLeadSheetsCron();

  // ── Start Sales Meetings Cron (every 5 min: reminders, acceptance escalation, missing prep/report) ──
  const { startSalesMeetingsCron } = require('./src/jobs/salesMeetingsCron');
  startSalesMeetingsCron();

  // ── Service Capacity Monitoring (every 15 min: shortfall detection, requirements, alerts) ──
  const { startServiceCapacityCron } = require('./src/jobs/serviceCapacityCron');
  startServiceCapacityCron();

  // ── Ads two-stage approval: schema + approved → active on start date ───────
  require('./src/helpers/adsWorkflow').ensureAdsWorkflowSchema()
    .catch(err => console.error('⚠️  Ads workflow schema error (non-fatal):', err.message));
  // ── Shoots two-stage approval: schema (draft status, footage, close request) ─
  require('./src/helpers/shootsWorkflow').ensureShootsWorkflowSchema()
    .catch(err => console.error('⚠️  Shoots workflow schema error (non-fatal):', err.message));
  // ── Contents (posts): SMM → PC/PM → Mark as Done workflow schema ────────────
  require('./src/helpers/contentWorkflow').ensureContentWorkflowSchema()
    .catch(err => console.error('⚠️  Contents workflow schema error (non-fatal):', err.message));
  // ── Daily Update: per Project ▸ Service entries ─────────────────────────────
  require('./src/helpers/dailyUpdate').ensureDailyJournalSchema()
    .catch(err => console.error('⚠️  Daily Update schema error (non-fatal):', err.message));
  // ── SMM client monthly reports (data entry → analysis → approval → PPTX) ────
  require('./src/helpers/smmReportSchema').ensureSmmReportSchema()
    .catch(err => console.error('⚠️  SMM report schema error (non-fatal):', err.message));
  const { startAdsActivationCron } = require('./src/jobs/adsActivationCron');
  startAdsActivationCron();
});
