require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');
const winston = require('winston');
const path = require('path');
const fs = require('fs');

// Ensure logs and uploads dirs exist
['logs', 'uploads'].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const authRoutes       = require('./modules/auth/auth.routes');
const employeeRoutes   = require('./modules/employees/employee.routes');
const attendanceRoutes = require('./modules/attendance/attendance.routes');
const payrollRoutes    = require('./modules/payroll/payroll.routes');
const payrollSettingsRoutes = require('./modules/payroll/payroll-settings.routes');
const salaryStructureRoutes = require('./modules/payroll/salary-structure.routes');
const advanceRoutes = require('./modules/payroll/advance.routes');
const payrollAutomationRoutes = require('./modules/payroll/payroll-automation.routes');
const ptMasterRoutes = require('./modules/payroll/pt-master.routes');
const taxDeclarationRoutes = require('./modules/payroll/tax-declaration.routes');
const recruitmentRoutes= require('./modules/recruitment/recruitment.routes');
const goalsRoutes      = require('./modules/performance/goals.routes');
const performanceRoutes= require('./modules/performance/performance.routes');
const documentRoutes   = require('./modules/documents/document.routes');
const activityRoutes   = require('./modules/activity/activity.routes');
const dashboardRoutes  = require('./modules/dashboard/dashboard.routes');
const attendanceRequestRoutes = require('./modules/attendance/attendance-request.routes');
const holidayRoutes    = require('./modules/attendance/holiday.routes');
const etimeAgentRoutes = require('./modules/attendance/etime-agent.routes');
const notificationRoutes = require('./modules/notifications/notification.routes');

const { authenticateToken } = require('./middleware/auth.middleware');
const { requirePayrollEnabled, requireSalaryStructureEnabled } = require('./middleware/module-flags.middleware');
const { isAxiosError, formatAxiosError, summarize } = require('./utils/axiosError');
const { initJobs }          = require('./jobs');
const { initSocket }        = require('./services/notification.service');
const zkPushService         = require('./services/zk-push.service');

const app    = express();
const server = http.createServer(app);

// ── Trust proxy ───────────────────────────────────────────────────
// Production runs behind Nginx (one reverse proxy hop). Trust exactly ONE hop so
// req.ip / express-rate-limit read the real client IP from X-Forwarded-For.
// We use the hop COUNT (1), not `true` — `true` trusts every hop and lets a
// client spoof X-Forwarded-For, which express-rate-limit rejects as permissive.
// Override with TRUST_PROXY_HOPS if more proxies are chained (e.g. Cloudflare→Nginx = 2).
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1));

// ── Logger ────────────────────────────────────────────────────────
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.colorize(),
    winston.format.timestamp({ format: 'HH:mm:ss' }),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} ${level}: ${message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'logs/error.log',    level: 'error', format: winston.format.json() }),
    new winston.transports.File({ filename: 'logs/combined.log',                format: winston.format.json() }),
  ],
});
global.logger = logger;

// ── CORS ──────────────────────────────────────────────────────────
const corsOptions = {
  origin: (origin, cb) => {
    const allowed = process.env.FRONTEND_URL || 'http://localhost:3000';
    if (!origin || origin === allowed || process.env.NODE_ENV === 'development') cb(null, true);
    else cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
};

// ── Socket.io ─────────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true },
});
initSocket(io);

// ── Middleware ────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Static uploads ────────────────────────────────────────────────
const { imageUploadsStatic } = require('./middleware/uploads.middleware');
const UPLOADS_DIR = path.resolve(process.env.UPLOAD_DIR || './uploads');
app.use('/uploads', express.static(UPLOADS_DIR));
// Profile photos are ALSO served (images only) under /api/uploads so they load in
// production, where the SPA proxies only /api to this backend. Registered BEFORE the
// /api rate limiter so avatar loads never count against it. See uploads.middleware.js.
app.use('/api/uploads', imageUploadsStatic(UPLOADS_DIR));

// ── Rate limiting ─────────────────────────────────────────────────
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, max: 50,  message: { error: 'Too many auth requests' } }));
app.use('/api',      rateLimit({ windowMs: 15 * 60 * 1000, max: 500, message: { error: 'Too many requests' } }));

// ── Health check ──────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// ── RBAC security audit (best-effort res 'finish' logger; never blocks) ──
// Mounted BEFORE the route handlers so it wraps every /api request; it only records
// RBAC-guarded mutations / denied attempts (see audit-log.service.shouldAudit).
app.use('/api', require('./middleware/audit.middleware').auditSensitiveActions);

// ── API Routes ────────────────────────────────────────────────────
app.use('/api/auth',        authRoutes);
app.use('/api/employees',   authenticateToken, employeeRoutes);
// Office Sync Agent — authenticated by ETIME_AGENT_KEY (NOT a login JWT), so it is
// mounted WITHOUT authenticateToken. Still rate-limited by the /api limiter above.
app.use('/api/etime',       etimeAgentRoutes);
app.use('/api/attendance',  authenticateToken, attendanceRoutes);
// Payroll-family modules honour the Company Settings ON/OFF switches. Salary
// Structure has its own switch so it can stay available while payroll is off.
app.use('/api/payroll/tax-declarations', authenticateToken, requirePayrollEnabled, taxDeclarationRoutes);
// Settings stay reachable even when payroll is off — an admin must be able to
// inspect/configure payroll policy while the module is disabled.
app.use('/api/payroll/settings', authenticateToken, payrollSettingsRoutes);
app.use('/api/payroll/salary-structures', authenticateToken, requireSalaryStructureEnabled, salaryStructureRoutes);
app.use('/api/payroll/advances', authenticateToken, requirePayrollEnabled, advanceRoutes);
app.use('/api/payroll/automation', authenticateToken, requirePayrollEnabled, payrollAutomationRoutes);
app.use('/api/payroll/pt-slabs', authenticateToken, requirePayrollEnabled, ptMasterRoutes);
app.use('/api/payroll',     authenticateToken, requirePayrollEnabled, payrollRoutes);
app.use('/api/recruitment', authenticateToken, recruitmentRoutes);
app.use('/api/performance/goals', authenticateToken, goalsRoutes);
app.use('/api/performance', authenticateToken, performanceRoutes);
app.use('/api/documents',   authenticateToken, documentRoutes);
app.use('/api/activity',    authenticateToken, activityRoutes);
app.use('/api/dashboard',   authenticateToken, dashboardRoutes);
app.use('/api/notifications', authenticateToken, notificationRoutes);
app.use('/api/attendance-requests', authenticateToken, attendanceRequestRoutes);
app.use('/api/holidays',    authenticateToken, holidayRoutes);
app.use('/api/leave-opening', authenticateToken, require('./modules/attendance/leave-opening.routes'));
app.use('/api/shift-history', authenticateToken, require('./modules/attendance/shift-history.routes'));
app.use('/api/company',     authenticateToken, require('./modules/company/company.routes'));
app.use('/api/import-export', authenticateToken, require('./modules/shared/import-export.routes'));
app.use('/api/celebrations', authenticateToken, require('./modules/celebrations/celebrations.routes'));
app.use('/api/requests',    authenticateToken, require('./modules/shared/requests.routes'));
app.use('/api/audit',       authenticateToken, require('./modules/audit/audit.routes'));
app.use('/api/roles',       authenticateToken, require('./modules/roles/roles.routes'));
app.use('/api/email-preferences', authenticateToken, require('./modules/settings/email-preferences.routes'));

// ── 404 ───────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `Route ${req.method} ${req.url} not found` }));

// ── Global error handler ──────────────────────────────────────────
app.use((err, req, res, next) => {
  const route = `${req.method} ${req.url}`;
  if (isAxiosError(err)) {
    // Surface the underlying upstream (e.g. D365 / Graph) failure detail.
    logger.error(`Upstream request failed on ${route} → ${summarize(err)}`);
    logger.error(`Upstream error detail: ${JSON.stringify(formatAxiosError(err, { route }))}`);
  } else {
    logger.error(`${err.message} — ${route}\n${err.stack || ''}`);
  }
  // Response contract unchanged (diagnostics only).
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;

// Boot-time env check — surface missing critical vars up front instead of failing
// lazily at first request. Warns always; in production a missing var is fatal.
(() => {
  const required = ['JWT_SECRET', 'D365_BASE_URL', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) {
    logger.error(`[env] Missing required environment variables: ${missing.join(', ')} — see .env.example`);
    if (process.env.NODE_ENV === 'production') { logger.error('[env] Refusing to start in production without these.'); process.exit(1); }
    logger.warn('[env] Continuing (non-production); these features will fail until set.');
  }
  if (process.env.NODE_ENV === 'production' && !process.env.GRAPH_SENDER) {
    logger.warn('[env] GRAPH_SENDER is not set — outbound email will silently no-op.');
  }
})();

server.listen(PORT, () => {
  logger.info(`✅ HR System backend running → http://localhost:${PORT}`);
  logger.info(`   Health check → http://localhost:${PORT}/health`);
  initJobs();

  // RBAC Phase K: load Super-Admin role-permission overrides into the in-memory cache.
  // Fail-safe — on any error, authorization falls back to the code-defined defaults.
  require('./services/permission-overrides.service').load()
    .catch(err => logger.warn(`[perm-overrides] initial load skipped: ${err.message}`));

  // Best-effort: create the Missing Punch / Holiday tables if they don't exist yet
  // (idempotent). Skipped when they exist or the app lacks customization rights.
  if (process.env.AUTO_PROVISION !== 'false') {
    require('./services/provision-attendance-request')
      .ensureAttendanceRequestTable(logger)
      .catch(err => logger.warn(`[provision] attendance-request setup skipped: ${err.message}`));
    require('./services/provision-email-preferences')
      .ensureEmailPreferencesTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] email-preferences setup skipped: ${err.message}`));
    require('./services/provision-holiday')
      .ensureHolidayTable(logger)
      .catch(err => logger.warn(`[provision] holiday setup skipped: ${err.message}`));
    require('./services/provision-goal')
      // retry in the background if Dataverse is mid-customization (locked): every
      // 30s for up to 10 min. Non-blocking — the server keeps serving meanwhile.
      .ensureGoalTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] goal setup skipped: ${err.message}`));
    require('./services/provision-company')
      .ensureCompanyTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] company setup skipped: ${err.message}`));
    require('./services/provision-employee-columns')
      .ensureEmployeeColumns(logger)
      .catch(err => logger.warn(`[provision] employee identity/bank columns skipped: ${err.message}`));
    require('./services/provision-payroll-columns')
      .ensurePayrollColumns(logger)
      .catch(err => logger.warn(`[provision] payroll columns skipped: ${err.message}`));
    require('./services/provision-payroll-settings')
      .ensurePayrollSettingsTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] payroll settings table skipped: ${err.message}`));
    require('./services/provision-salary-structure')
      .ensureSalaryStructureTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] salary structure table skipped: ${err.message}`));
    require('./services/provision-leave-ledger')
      .ensureLeaveLedgerTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] leave ledger table skipped: ${err.message}`));
    require('./services/provision-leave-columns')
      .ensureLeaveColumns(logger, { retry: true })
      .catch(err => logger.warn(`[provision] leave columns skipped: ${err.message}`));
    require('./services/provision-comp-off')
      .ensureCompOffTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] comp-off table skipped: ${err.message}`));
    require('./services/provision-shift-history')
      .ensureShiftHistoryTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] shift-history table skipped: ${err.message}`));
    require('./services/provision-leave-opening')
      .ensureLeaveOpeningTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] leave-opening tables skipped: ${err.message}`));
    require('./services/provision-attendance-audit')
      .ensureAttendanceAuditTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] attendance-audit table skipped: ${err.message}`));
    require('./services/provision-late-login')
      .ensureLateLoginTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] late-login table skipped: ${err.message}`));
    require('./services/provision-advance')
      .ensureAdvanceTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] advance salary table skipped: ${err.message}`));
    require('./services/provision-payroll-job')
      .ensurePayrollJobTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] payroll job table skipped: ${err.message}`));
    require('./services/provision-pt-slabs')
      .ensurePtSlabTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] PT master table skipped: ${err.message}`));
    require('./services/provision-profile-audit')
      .ensureProfileAuditTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] profile-audit table skipped: ${err.message}`));
    require('./services/provision-settings-audit')
      .ensureSettingsAuditTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] settings-audit table skipped: ${err.message}`));
    require('./services/provision-audit-log')
      .ensureAuditLogTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] audit-log table skipped: ${err.message}`));
    require('./services/provision-document-columns')
      .ensureDocumentColumns(logger)
      .catch(err => logger.warn(`[provision] document columns skipped: ${err.message}`));
    require('./services/provision-celebrations')
      .ensureCelebrationTables(logger, { retry: true })
      .catch(err => logger.warn(`[provision] celebration tables skipped: ${err.message}`));
    require('./services/provision-request-lifecycle')
      .ensureRequestLifecycleTables(logger, { retry: true })
      .catch(err => logger.warn(`[provision] request-lifecycle tables skipped: ${err.message}`));
    require('./services/provision-historical-attendance')
      .ensureHistoricalAttendanceTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] historical-attendance table skipped: ${err.message}`));
    require('./services/provision-notification-log')
      .ensureNotificationLogTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] notification-log table skipped: ${err.message}`));

    // hr_notifications — persistent in-app notification feed (the bell backing store).
    // Additive; distinct from hr_notificationlogs (the EMAIL audit ledger) above.
    require('./services/provision-notifications')
      .ensureNotificationsTable(logger, { retry: true })
      .catch(err => logger.warn(`[provision] notifications table skipped: ${err.message}`));
  }

  // Load the HR holiday calendar into attendance.config so holidays are excluded
  // from Working Days / Absent everywhere — ALWAYS (independent of provisioning),
  // and refresh periodically so new holidays apply without a restart (and across
  // pm2 instances). A holiday is a non-working day: never Absent, never Leave.
  const holidaySvc = require('./services/holiday.service');
  const loadHolidays = () => holidaySvc.refresh(true).catch(err => logger.warn(`[holiday] calendar load failed: ${err.message}`));
  setTimeout(loadHolidays, 2000);                        // after any table provisioning above
  setInterval(loadHolidays, 10 * 60 * 1000).unref();     // every 10 min

  // Wire company.policy (attendance thresholds + effective date) to the admin-configured
  // Company/Payroll Settings so the daily/monthly engine reads DB values, not env only.
  // Warm the resolved-settings snapshot first, then activate the DB provider.
  const wirePolicy = async () => {
    try {
      const ps = require('./services/payroll-settings.service');
      const policy = require('./services/company.policy');
      await ps.getResolved();                 // warm peekResolved()
      policy.setProvider(policy.dbProvider);
      policy.reload();
      logger.info('[policy] attendance rules wired to Company Settings');
    } catch (e) { logger.warn(`[policy] settings wiring skipped: ${e.message}`); }
  };
  setTimeout(wirePolicy, 2500);

  // Start ZKTeco push listener
  zkPushService.start((punch) => {
    // Broadcast real-time punch to frontend via Socket.io
    io.emit('attendance:punch', punch);
    logger.info(`Real-time punch: ${punch.employeeName} ${punch.type} at ${punch.time}`);
  });
});

module.exports = { app, io };
