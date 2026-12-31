const dotenv = require('dotenv');
dotenv.config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const connectDB = require('./config/db');
const { allowedOrigins, MAX_ADMIN_MEMBERS } = require('./config/security'); // exits if JWT_SECRET is missing

// Route & Controller Imports
const portalRoutes = require('./routes/portalRoutes');
const authRoutes = require('./routes/authRoutes');
const eventRoutes = require('./routes/eventRoutes');
const categoryRoutes = require('./routes/categoryRoutes');
const adminRoutes = require('./routes/adminRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const adminController = require('./controllers/adminController');
const { getPublicResultCards } = require('./controllers/resultCardController');
const { getPublicStandings } = require('./controllers/standingsController');
const leadRoutes = require('./routes/leadRoutes');
const publicRoutes = require('./routes/publicRoutes');
const { protect, adminOnly } = require('./middlewares/authMiddleware');
const { VIDEO_TOO_LARGE_MESSAGE } = require('./config/uploadLimits');
const { findRegistrations } = require('./utils/registrationCache');

// Background R2 maintenance after MongoDB connects. Never blocks or crashes the server:
//  - bucket CORS for direct browser uploads (writes only if PUT is currently blocked)
//  - one-time move of existing videos into event/category/sub-category folders
//    (Mongo-locked across dynos; skipped instantly once it has completed cleanly)
// Set R2_STARTUP_TASKS=off to disable both.
const startR2StartupTasks = () => {
  const r2Configured = ['R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].every((k) =>
    String(process.env[k] || '').trim()
  );
  if (!r2Configured || String(process.env.R2_STARTUP_TASKS || '').toLowerCase() === 'off') return;

  const { ensureR2Cors } = require('./scripts/configure-r2-cors');
  const { runR2FolderMigration } = require('./scripts/migrate-r2-folders');
  const prefixed = (tag, fn) => (msg) => fn(`[${tag}] ${msg}`);

  ensureR2Cors({ apply: 'if-needed', verbose: false, log: prefixed('R2 CORS', console.log) }).catch((err) =>
    console.warn(
      `[R2 CORS] Could not check/apply bucket CORS (${err?.name || 'Error'}: ${err?.message || err}).` +
        (err?.name === 'AccessDenied' || err?.$metadata?.httpStatusCode === 403
          ? ' The R2 token needs Admin Read & Write to change CORS; set it in the Cloudflare dashboard instead.'
          : '')
    )
  );

  runR2FolderMigration({
    log: prefixed('R2 migration', console.log),
    logError: prefixed('R2 migration', console.error),
  }).catch((err) => console.error('[R2 migration] Aborted:', err?.message || err));
};

// Connect Database
connectDB()
  .then(async () => {
    // Load registrations before the first admin request needs them (and before the R2 tasks
    // compete for the same database bandwidth).
    try {
      const started = Date.now();
      const docs = await findRegistrations();
      console.log(`[Registration cache] Loaded ${docs.length} registrations in ${Date.now() - started} ms.`);
    } catch (err) {
      console.warn('[Registration cache] Warm-up failed:', err?.message || err);
    }
  })
  .then(startR2StartupTasks)
  .catch((err) => console.error('[R2 startup tasks] Failed to start:', err?.message || err));

const app = express();

// Heroku terminates TLS at its router: trust exactly one proxy hop so req.ip and
// req.secure are correct (needed for rate limiting).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// 1. Security headers (API only serves JSON, so the strictest defaults are fine)
app.use(helmet());

// 2. CORS: only the official site (and localhost in development) may call the API
app.use(
  cors({
    origin(origin, callback) {
      // Requests without an Origin header (curl, server-to-server, same-origin) are allowed;
      // browsers on other sites are refused.
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  })
);

app.use(express.json({ limit: '1mb' }));

// 3. Rate limiting
const limiter = (windowMinutes, limit, message, extraOptions = {}) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { success: false, message },
    ...extraOptions,
  });

// Sized so up to MAX_ADMIN_MEMBERS (default 10) admins/judges can log in, stream videos,
// and submit scores simultaneously from the same venue/office IP without hitting 429s.
const authLimiter = limiter(
  15,
  Math.max(60, MAX_ADMIN_MEMBERS * 6),
  'Too many login attempts. Please try again in 15 minutes.',
  { skipSuccessfulRequests: true }
);
const adminLoginLimiter = limiter(
  60,
  Math.max(60, MAX_ADMIN_MEMBERS * 6),
  'Too many admin login attempts. Please try again in an hour.',
  { skipSuccessfulRequests: true }
);
const registerLimiter = limiter(60, 10, 'Too many accounts created from this network. Please try again later.');
const leadLimiter = limiter(60, 5, 'Too many messages sent. Please try again later.');
const apiLimiter = limiter(
  15,
  Math.max(3000, MAX_ADMIN_MEMBERS * 300),
  'Too many requests. Please slow down.'
);

app.use('/api/', apiLimiter);
app.use('/api/v1/auth/login', authLimiter);
app.use('/api/v1/auth/admin-login', adminLoginLimiter);
app.use('/api/v1/auth/register', registerLimiter);
app.use('/api/v1/auth/forgot-password', leadLimiter);
app.use('/api/v1/auth/reset-password', authLimiter);
app.use('/api/v1/leads', leadLimiter);

// 4. Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/portal', portalRoutes);
app.use('/api/v1/events', eventRoutes);
app.use('/api/v1/categories', categoryRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/upload', uploadRoutes);
app.use('/api/v1/leads', leadRoutes);
app.use('/api/v1/public', publicRoutes);

// Global Results Aliases
app.get('/api/v1/results', adminController.getPublicResults);
app.get('/api/v1/results/cards', getPublicResultCards);
app.get('/api/v1/results/standings', getPublicStandings);
app.post('/api/v1/results', protect, adminOnly, adminController.assignResult);
app.put('/api/v1/results/:id/toggle-publish', protect, adminOnly, adminController.toggleResultPublish);

// Health check (no information disclosure)
app.get('/api/v1/health', (req, res) => res.json({ success: true }));

// 404 for everything else, as JSON
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Not found.' });
});

// 5. Global error handler: log details server-side, return generic messages to clients
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, message: VIDEO_TOO_LARGE_MESSAGE });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'Invalid JSON body.' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request body too large.' });
  }
  const statusCode = err.statusCode || err.status || (err.name === 'MulterError' ? 400 : 500);
  if (statusCode >= 500) console.error('Unhandled error:', err);
  return res.status(statusCode).json({
    success: false,
    message: statusCode >= 500 ? 'Internal server error.' : err.message || 'Bad request.',
  });
});

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`Backend server running on port ${PORT}`);
});

// Long timeouts for video uploads / YouTube streaming
server.timeout = 600000;
server.keepAliveTimeout = 610000;
server.headersTimeout = 620000;
