require('dotenv').config();
// Runtime HR access is always tenant-bound; legacy compatibility is test-only.
process.env.TENANCY_ENFORCED = 'true';
process.env.PRODUCT_ACCESS_ENFORCED = 'true';
process.env.AUTH_SESSIONS_ENFORCED = 'true';
process.env.BILLING_ENFORCED = 'true';
const path = require('path');
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const Sequelize = require('sequelize');
const Umzug = require('umzug');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const swaggerUi = require('swagger-ui-express');
const swaggerSpecs = require('./config/swagger');
const PORT = process.env.PORT || 5000;

const sequelize = require('./config/database');
const authRoutes = require('./routes/authRoutes');
const hr = require('./modules/hr');
const { migrateRoleStorage } = require('./utils/roleMigration');
const { migrateChatStorage } = require('./utils/chatMigration');

const migrationRunner = new Umzug({
  migrations: {
    path: path.join(__dirname, 'migrations'),
    pattern: /^\d+.*\.js$/,
    params: [sequelize.getQueryInterface(), Sequelize],
  },
  storage: 'sequelize',
  storageOptions: {
    sequelize,
    tableName: 'SequelizeMeta',
    schema: sequelize.schema || sequelize.options.schema || 'public',
  },
  logging: false,
});


const passport = require('passport');
// const session = require('express-session');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH"]
  }
});

const allowedOrigins = [
  process.env.FRONTEND_URL,
  process.env.FRONTEND_PROD_URL,
  process.env.BACKEND_URL,
  process.env.BACKEND_PROD_URL,
  process.env.RENDER_EXTERNAL_URL, // Render injects this in production
].filter(Boolean);

const corsOptions = {
  // Allow same-origin, Postman (no origin), and any explicitly whitelisted origins
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const allowed = allowedOrigins.some((allowedOrigin) => origin.startsWith(allowedOrigin));
    return allowed
      ? callback(null, true)
      : callback(new Error(`Origin ${origin} not allowed by CORS`));
  },
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
};

// Security middleware
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        "script-src": ["'self'", "https://cdn.jsdelivr.net"],
        "style-src": ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
      },
    },
  }),
);

app.use(cors(corsOptions));
app.use(compression());
// Client IPs (rate limits) and https come from the hosting proxy's X-Forwarded-* headers; see utils/trustProxy.
app.set('trust proxy', require('./utils/trustProxy').trustProxy());

// Rate limiting
const limiter = rateLimit({
  windowMs: 2 * 60 * 1000, // 2 minutes
  max: 1000, // limit each IP to 100 requests per windowMs
  message: 'Too many requests from this IP, please try again later.'
});
app.use('/api/', limiter);

// Body parsing middleware
app.use('/api/billing/webhooks', require('./routes/billingWebhook'));
app.use('/api/payroll-webhooks', require('./routes/payrollWebhook'));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// Logging middleware
// if (process.env.NODE_ENV === 'development') {
//   app.use(morgan('dev'));
// }

app.use(passport.initialize());

// Swagger documentation
const swaggerCdn = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.34.1';

app.use(
  '/api-docs',
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpecs, {
    explorer: true,
    customCss: '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'Stechad Platform API Documentation',
    customCssUrl: `${swaggerCdn}/swagger-ui.css`,
    customJs: [
      `${swaggerCdn}/swagger-ui-bundle.js`,
      `${swaggerCdn}/swagger-ui-standalone-preset.js`,
    ],
  })
);

// Serverless exports do not run startServer. Verify the migration before their
// first request too; failed verification stays closed and may be retried.
let serverlessReadiness;
if (process.env.VERCEL) app.use(async (req, res, next) => {
  try {
    serverlessReadiness ||= require('./services/tenancyReadiness').assertApplicationReady(sequelize).then(() => installAuditing(require('./models'))).catch((error) => { serverlessReadiness = undefined; throw error; });
    await serverlessReadiness;
    next();
  } catch (error) {
    console.error('Application storage readiness failed:', error.message);
    res.status(503).json({ success: false, message: 'Application storage is not ready' });
  }
});
const { auditContext, installAuditing } = require("./utils/audit");
app.use("/api", auditContext);
// Routes
app.use('/api/public', require('./routes/publicRoutes'));
app.use('/api/auth', authRoutes);
app.use('/api/platform', require('./routes/platformRoutes'));
app.use('/api', require('./routes/productRoutes'));
app.use('/api', require('./routes/billingRoutes'));
app.use('/api/organizations', require('./routes/organizationRoutes'));
app.use('/api/account', require('./routes/accountRoutes'));
hr.mountRoutes(app);
// Link previews for chat and social bots, outside /api because the frontend host redirects /talent/* here.
app.use('/talent', require('./routes/talentPreviewRoutes'));

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'Server is running' });
});

// Health check endpoint
app.get('/', (req, res) => {
  res.status(200).json({ status: 'OK', message: 'Welcome to Stechad Base' });
});

app.get("/api-docs.json", (req, res) => {
  res.json(swaggerSpecs);
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ 
    success: false, 
    message: 'Something went wrong!',
    error: process.env.NODE_ENV === 'development' ? err.message : err.message
  });
});

// 404 handler
app.use('*', (req, res) => {
  console.log("Route not found");
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Share the same authenticated event delivery with REST chat endpoints.
hr.initializeRealtime(app, io);

// Database initialization
const initializeDatabase = async () => {
  await sequelize.authenticate();
  console.log('Database connected successfully');

  await migrateRoleStorage();
  console.log('Role storage migrated');

  await migrateChatStorage();

  await migrationRunner.up();
  console.log('Migration completed');
  // Names only, never key values: production refuses test payment keys.
  const refusedPaymentProviders = require('./services/billing/providers').refusedTestKeys();
  if (refusedPaymentProviders.length) console.warn(`Payment providers disabled: test keys are not allowed in production (${refusedPaymentProviders.join(', ')})`);
  installAuditing(require('./models'));

  await migrateChatStorage();
  await migrateRoleStorage();
  console.log('Role storage verified');

  await require('./services/tenancyReadiness').assertApplicationReady(sequelize);
};

// Traditional server startup
const startServer = async () => {
  try {
    await initializeDatabase();

    hr.startSchedulers();
    require('./services/billing/renewals').startScheduler();
    require('./services/demoRequests').startScheduler();
    require('./services/dataExport').startScheduler();
    require('./services/organizationPurge').startScheduler();
    require('./services/accountPurge').startScheduler();
    require('./services/ai').startScheduler();
    require('./services/payroll/payments').startScheduler();
    require('./services/payroll/fees').startScheduler();
    require('./services/payroll/reminders').startScheduler();

    server.listen(PORT, () => {
      console.log(`Running in ${process.env.NODE_ENV} mode`);
      console.log(`Server running on port ${PORT}`);
      console.log(`API docs at http://localhost:${PORT}/api-docs`);
    });

  } catch (error) {
    console.error('Unable to start server:', error);
    process.exit(1);
  }
};

// Start only when running as a standalone Node.js server
if (!process.env.VERCEL && require.main === module) {
  startServer();
}

// Export HTTP server for Vercel
module.exports = server;
