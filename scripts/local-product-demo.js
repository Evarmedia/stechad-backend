#!/usr/bin/env node
// Local fixtures only. This deliberately never imports config/config or app .env.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const root = path.resolve(__dirname, '..');
const schemaPattern = /^stechad_demo_[a-f0-9]{32}$/;
const markerPrefix = 'stechad-local-product-demo:';

function localUrl(value) {
  if (!value) throw new Error('Explicit --database-url is required; use a disposable local PostgreSQL server');
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Demo database must use a literal loopback host');
  if (url.search || url.hash) throw new Error('Demo database connection options are not allowed');
  return value;
}
function argsFor(argv) {
  const modes = ['prepare', 'serve', 'remove'].filter(mode => argv.includes(`--${mode}`));
  if (modes.length !== 1) throw new Error('Choose --prepare, --serve or --remove');
  const result = { mode: modes[0], config: path.join(os.tmpdir(), 'stechad-local-product-demo.json') };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${result.mode}`) continue;
    const key = { '--database-url': 'databaseUrl', '--config': 'config', '--port': 'port', '--frontend-port': 'frontendPort', '--payment-config': 'paymentConfig' }[argv[i]];
    if (!key || seen.has(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Use --prepare --database-url URL [--config FILE], or --serve/--remove --config FILE');
    seen.add(key); result[key] = argv[++i];
  }
  if (result.mode === 'prepare') result.databaseUrl = localUrl(result.databaseUrl);
  else if (result.databaseUrl) throw new Error('Serve/remove use only the saved demo configuration');
  for (const key of ['port', 'frontendPort']) if (result[key] !== undefined) {
    if (result.mode !== 'serve' || !/^\d{1,5}$/.test(result[key]) || Number(result[key]) > 65535 || (key === 'frontendPort' && Number(result[key]) === 0)) throw new Error('Serve ports must be valid local ports; API port 0 chooses an unused port');
    result[key] = Number(result[key]);
  }
  result.config = path.resolve(result.config);
  if (result.paymentConfig) {
    if (result.mode !== 'serve') throw new Error('--payment-config is only supported by --serve');
    result.paymentConfig = path.resolve(result.paymentConfig);
  }
  return result;
}
async function configPath(filename) {
  const parent = await fs.realpath(path.dirname(filename));
  const temporary = await fs.realpath(os.tmpdir());
  if (parent !== temporary && !parent.startsWith(`${temporary}${path.sep}`)) throw new Error('Demo configuration must be inside the temporary directory');
}
async function readConfig(filename) {
  await configPath(filename);
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('Demo configuration must be an owned private regular file (mode 0600)');
  const config = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (config.kind !== 'stechad-local-product-demo-v1' || !schemaPattern.test(config.schema) || !/^[a-f0-9]{64}$/.test(config.marker)) throw new Error('Not a generated isolated demo configuration');
  localUrl(config.databaseUrl);
  return config;
}
async function readPaymentConfig(filename) {
  if (!filename) return {};
  await configPath(filename);
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) throw new Error('Payment configuration must be an owned private regular file (0600)');
  const values = JSON.parse(await fs.readFile(filename, 'utf8'));
  const allowed = ['PAYSTACK_SECRET_KEY', 'PAYSTACK_PUBLIC_KEY', 'BILLING_PAYMENT_ENCRYPTION_KEY', 'PAYSTACK_WEBHOOK_SECRET', 'PAYSTACK_API_BASE_URL'];
  if (Object.keys(values).some(key => !allowed.includes(key)) || !/^sk_test_[a-zA-Z0-9]+$/.test(values.PAYSTACK_SECRET_KEY || '') || !/^pk_test_[a-zA-Z0-9]+$/.test(values.PAYSTACK_PUBLIC_KEY || '') || Buffer.from(values.BILLING_PAYMENT_ENCRYPTION_KEY || '', 'base64').length !== 32) throw new Error('Only explicit Paystack test credentials and a 32-byte billing encryption key are permitted');
  if (values.PAYSTACK_API_BASE_URL) {
    const url = new URL(values.PAYSTACK_API_BASE_URL);
    if (!['127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) throw new Error('A simulated payment provider must be on literal loopback HTTP');
  }
  return values;
}
function environment(config, options) {
  // Do not inherit real integration credentials, dotenv settings or NODE_OPTIONS.
  for (const key of Object.keys(process.env)) if (!['PATH', 'TZ', 'LANG', 'TERM'].includes(key)) delete process.env[key];
  Object.assign(process.env, {
    NODE_ENV: 'development', VERCEL: '1', DB_SCHEMA: config.schema,
    JWT_SECRET: config.jwtSecret, JWT_REFRESH_SECRET: config.refreshSecret,
    PLATFORM_MFA_ENCRYPTION_KEY: config.mfaKey,
    GOOGLE_CLIENT_ID: 'local-demo-disabled', GOOGLE_CLIENT_SECRET: 'local-demo-disabled',
    FRONTEND_URL: `http://127.0.0.1:${options.frontendPort ?? 8080}`, BACKEND_URL: `http://127.0.0.1:${options.port ?? 5000}`,
    GOOGLE_APPLICATION_CREDENTIALS: '', GCS_BUCKET_NAME: 'stechad-local-demo-disabled',
    TENANCY_ENFORCED: 'false', PRODUCT_ACCESS_ENFORCED: 'false', AUTH_SESSIONS_ENFORCED: 'false',
  });
}
function connection(config) {
  const { Sequelize } = require('sequelize');
  const db = new Sequelize(config.databaseUrl, { schema: config.schema, logging: false, pool: { max: 3, min: 0 } });
  db.schema = config.schema;
  db.afterDefine(model => { model.options.schema = config.schema; });
  const filename = require.resolve('../config/database');
  require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  return db;
}
async function ownedSchema(db, config) {
  const [rows] = await db.query('SELECT obj_description(oid, \'pg_namespace\') AS marker FROM pg_namespace WHERE nspname = :schema', { replacements: { schema: config.schema } });
  if (rows[0]?.marker !== `${markerPrefix}${config.marker}`) throw new Error('Demo schema ownership marker is missing; refusing to serve or remove it');
}
async function cli(filename, config, mode) {
  const result = await execute(process.execPath, [path.join(root, 'scripts', filename), `--${mode}`, '--database-url', config.databaseUrl, '--schema', config.schema], { cwd: process.cwd(), env: process.env });
  const report = JSON.parse(result.stdout.trim());
  if (report.ok === false) throw new Error(`${filename} ${mode} did not verify`);
  return report;
}
async function prepare(config, db) {
  const { Sequelize } = require('sequelize');
  const models = require('../models');
  await db.query(`CREATE SCHEMA "${config.schema}"`); // No IF NOT EXISTS: never reuse a schema.
  await db.query(`COMMENT ON SCHEMA "${config.schema}" IS '${markerPrefix}${config.marker}'`);
  await db.sync(); // Empty disposable database bootstrap, never application setup.
  for (const name of ['product_assignments', 'organization_products', 'product_role_templates', 'products', 'hr_profiles', 'organization_memberships', 'organizations']) {
    await db.query(`DROP TABLE IF EXISTS "${config.schema}"."${name}" CASCADE`);
  }
  const roles = await require('../seeders/roles').seedSystemRoles();
  const adminRole = roles.find(role => role.role_key === 'super_admin');
  const legacy = await models.User.create({ email: 'legacy-hr-admin@example.test', first_name: 'Legacy', last_name: 'HR Admin', password: config.password, role_id: adminRole.role_id, is_verified: true, job_title: 'Preserved demo HR profile' });
  await models.Admin.create({ user_id: legacy.user_id, is_super_admin: true });
  const before = await models.User.unscoped().findByPk(legacy.user_id);
  const Umzug = require('umzug');
  const runner = new Umzug({ migrations: { path: path.join(root, 'migrations'), pattern: /^\d+.*\.js$/, params: [db.getQueryInterface(), Sequelize] }, storage: 'sequelize', storageOptions: { sequelize: db, tableName: 'SequelizeMeta', schema: config.schema }, logging: false });
  const all = (await fs.readdir(path.join(root, 'migrations'))).filter(name => /^\d+.*\.js$/.test(name)).sort();
  const old = all.filter(name => name.slice(0, 14) < '20261122120000');
  await runner.up({ migrations: old });
  await cli('migrate-tenancy.js', config, 'apply');
  await runner.up();
  for (const mode of ['dry-run', 'apply', 'apply', 'verify']) await cli('migrate-product-access.js', config, mode);
  for (const mode of ['dry-run', 'apply', 'apply', 'verify']) await cli('migrate-billing.js', config, mode);
  const billing = require('../services/billing/domain');
  const features = billing.defaultFeatures();
  for (const key of ['hr.projects', 'hr.recruitment']) features[key] = { enabled: true, included_units: 5, hard_limit: 20, unit_amount_minor: 100 };
  await models.BillingPlan.create({ product_key: 'hr', ...billing.planValues({ plan_key: 'local_test_professional', version: 1, name: 'Local test HR Professional', currency: 'NGN', base_amount_minor: 100000, included_seats: 3, max_seats: 50, seat_amount_minor: 10000, trial_days: 14, grace_days: 7, features }) });
  const after = await models.User.unscoped().findByPk(legacy.user_id);
  if (before.password !== after.password || before.role_id !== after.role_id) throw new Error('Legacy fixture credentials/role changed during migrations');
  const organization = await models.Organization.create({ slug: 'local-product-demo', name: 'Local Product Demo' });
  const accounts = {};
  for (const [key, email, label] of [ ['owner', 'org-owner@example.test', 'Organization Owner'], ['member', 'org-member@example.test', 'Organization Member'], ['platform', 'platform-operator@example.test', 'Platform Operator'] ]) {
    const user = await models.User.create({ email, first_name: label, last_name: 'Demo', password: config.password, is_verified: true, role_id: null });
    accounts[key] = { email, user_id: user.user_id };
    if (key !== 'platform') {
      const membership = await models.OrganizationMembership.create({ organization_id: organization.organization_id, user_id: user.user_id, membership_role: key === 'owner' ? 'owner' : 'member' });
      accounts[key].membership_id = membership.membership_id;
    }
  }
  await execute(process.execPath, [path.join(root, 'scripts/bootstrap-platform-super-admin.js'), '--database-url', config.databaseUrl, '--schema', config.schema, '--email', accounts.platform.email, '--reason', 'Fresh isolated local demo fixture only', '--apply'], { cwd: process.cwd(), env: process.env });
  if (await models.OrganizationMembership.count({ where: { user_id: accounts.platform.user_id } })) throw new Error('Platform fixture must have zero memberships');
  if (await models.HRProfile.count({ where: { organization_id: organization.organization_id } })) throw new Error('New demo members must not receive HR profiles');
  if (await models.OrganizationProduct.count({ where: { organization_id: organization.organization_id } })) throw new Error('New demo organization must start without activation');
  config.organizationId = organization.organization_id;
  config.accounts = { ...accounts, legacy: { email: legacy.email, user_id: legacy.user_id } };
  await cli('migrate-tenancy.js', config, 'verify');
  await cli('migrate-product-access.js', config, 'verify');
}
async function serve(config, db, options) {
  await ownedSchema(db, config);
  const server = require('../server'); // The actual Express + Socket.IO composition.
  await require('../services/tenancyReadiness').assertApplicationReady(db);
  require('../utils/audit').installAuditing(require('../models'));
  // Timer-driven external work is intentionally excluded from this local helper.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 5000, '127.0.0.1', resolve); });
  console.log(`Local demo API ready: http://127.0.0.1:${server.address().port}/api/health`);
  console.log(`Customer app: ${process.env.FRONTEND_URL}/organization/products`);
  console.log(`Platform app: ${process.env.FRONTEND_URL}/platform-admin.html`);
  console.log(`Demo password: ${config.password}`);
  for (const [key, account] of Object.entries(config.accounts)) console.log(`${key}: ${account.email}`);
  await new Promise(resolve => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return; stopping = true;
      await new Promise(done => require('../utils/events').getRealtime().close(done));
      await db.close(); resolve();
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  });
}
async function main() {
  const options = argsFor(process.argv.slice(2));
  await configPath(options.config);
  const paymentConfig = await readPaymentConfig(options.paymentConfig);
  let config, file;
  if (options.mode === 'prepare') {
    config = { kind: 'stechad-local-product-demo-v1', databaseUrl: options.databaseUrl, schema: `stechad_demo_${randomUUID().replaceAll('-', '')}`, marker: randomBytes(32).toString('hex'), jwtSecret: randomBytes(48).toString('base64url'), refreshSecret: randomBytes(48).toString('base64url'), mfaKey: randomBytes(32).toString('base64'), password: `Demo-${randomBytes(18).toString('base64url')}!` };
    file = await fs.open(options.config, 'wx', 0o600);
  } else config = await readConfig(options.config);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'stechad-demo-runtime-'));
  process.chdir(cwd); environment(config, options);
  Object.assign(process.env, paymentConfig);
  if (paymentConfig.PAYSTACK_API_BASE_URL) process.env.NODE_ENV = 'test';
  // External providers are disabled at their transport seam; no real credentials.
  const email = require.resolve('../utils/sendEmail');
  require.cache[email] = { id: email, filename: email, loaded: true, exports: async () => { throw new Error('Email is disabled in the local demo'); } };
  const storage = require.resolve('../config/gcpStorage');
  require.cache[storage] = { id: storage, filename: storage, loaded: true, exports: { bucketName: 'local-demo-disabled', bucket: { file: () => { throw new Error('Cloud storage is disabled in the local demo'); } }, getV4ReadSignedUrl: async () => { throw new Error('Cloud storage is disabled in the local demo'); } } };
  const db = connection(config);
  try {
    if (options.mode === 'prepare') {
      await prepare(config, db);
      await file.writeFile(`${JSON.stringify(config, null, 2)}\n`); await file.close(); file = null;
      console.log(`Prepared isolated demo: ${config.schema}`);
      console.log(`Configuration: ${options.config}`);
      console.log(`Start API: node scripts/local-product-demo.js --serve --config ${options.config}`);
      console.log(`Demo password: ${config.password}`);
      await db.close();
    } else if (options.mode === 'remove') {
      await ownedSchema(db, config); await db.dropSchema(config.schema, { cascade: true }); await db.close(); await fs.unlink(options.config);
      console.log('Removed the isolated demo schema and configuration');
    } else await serve(config, db, options);
  } catch (error) {
    if (options.mode === 'prepare') {
      // Only this invocation's newly created, marked schema can be cleaned up.
      try { await ownedSchema(db, config); await db.dropSchema(config.schema, { cascade: true }); } catch {}
      await file?.close(); await fs.unlink(options.config).catch(() => {});
    }
    await db.close(); throw error;
  } finally { await fs.rm(cwd, { recursive: true, force: true }); }
}
main().catch(error => { console.error(`Local demo failed: ${error.message}`); process.exitCode = 1; });
