const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.SESSIONS_TEST_DATABASE_URL;
if (!url) test('application session readiness (set SESSIONS_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `app_readiness_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 1, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database');
  require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.VERCEL = '1';
  process.env.GOOGLE_CLIENT_ID = 'readiness-client'; process.env.GOOGLE_CLIENT_SECRET = 'readiness-secret';
  process.env.JWT_SECRET = 'readiness-access'; process.env.JWT_REFRESH_SECRET = 'readiness-refresh';
  const models = require('../models');
  let server, origin;
  before(async () => {
    await db.createSchema(schema); await db.sync();
    for (const table of ['hr_profiles', 'organization_memberships', 'organizations']) await db.query(`DROP TABLE "${schema}"."${table}" CASCADE`);
    await db.query(`ALTER TABLE "${schema}".users DROP COLUMN purge_after, DROP COLUMN purged_at`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
    server = require('../server'); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (server) await new Promise(resolve => require('../utils/events').getRealtime().close(resolve));
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });
  test('serverless requests refuse unactivated session storage and recover after migration without extending activation', async () => {
    const health = () => fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(8000) });
    assert.equal((await health()).status, 503);
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    const first = await models.AuthSecurityState.findByPk('sessions');
    assert.equal((await health()).status, 503, 'product cutover is explicitly required');
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122130000-hr-product-access-cutover').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'schema migration does not backfill application authority');
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
    assert.equal((await health()).status, 503, 'billing storage and explicit legacy cutover are required');
    await require('../migrations/20261202120000-product-billing').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'billing schema does not implicitly grant legacy eligibility');
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
    assert.equal((await health()).status, 503, 'additive platform storage migrations are required');
    await require('../migrations/20261211120000-organization-join-requests').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261211120000-organization-join-requests').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261211130000-billing-payment-providers').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261211130000-billing-payment-providers').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212120000-billing-payment-mode').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261211140000-support-access-grants').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'organization deactivation columns are required');
    await require('../migrations/20261219110000-organization-deactivation').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'organization deletion storage is required');
    await require('../migrations/20261219120000-organization-deletion').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261226130000-payroll-payments').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'account deletion columns are required');
    await require('../migrations/20261219130000-account-deletion').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 503, 'interval attendance columns are required');
    await require('../migrations/20261231100000-interval-attendance').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261231110000-platform-roles').up(db.getQueryInterface(), Sequelize);
    assert.equal((await health()).status, 200);
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    const repeated = await models.AuthSecurityState.findByPk('sessions');
    assert.equal(new Date(repeated.activated_at).getTime(), new Date(first.activated_at).getTime());
    assert.equal(new Date(repeated.legacy_until).getTime(), new Date(first.legacy_until).getTime());
    assert.equal((await health()).status, 200);
  });
  test("Fairsure's webhook gets the exact bytes it signed", async () => {
    process.env.FAIRSURE_PRIVATE_KEY = 'webhook-key';
    const body = '{ "event":"wallet.funded",  "data":{"externalUserRef":"stechad-nobody"} }', sign = (key) => require('node:crypto').createHmac('sha512', key).update(body).digest('hex');
    const send = async (signature) => (await fetch(`${origin}/api/payroll-webhooks/fairsure`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Paysure-Signature': signature }, body })).status;
    try { assert.deepEqual([await send(sign('webhook-key')), await send(sign('another-key'))], [200, 401]); } finally { delete process.env.FAIRSURE_PRIVATE_KEY; }
  });
  test('the application mounts platform authorization separately from global sign-in and organization access', async () => {
    const role = await models.Role.create({ role_key: 'super_admin', name: 'HR super admin', is_system: true, permissions_managed: true, permission_keys: require('../services/hrProductPermissions').legacyRolePermissions('super_admin'), organization_id: require('../services/tenancyInventory').STECHAD_ORGANIZATION_ID });
    const user = await models.User.create({ email: 'global-only@example.test', password: 'Readiness-password-123', is_verified: true, role_id: role.role_id });
    const signed = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user.email, password: 'Readiness-password-123' }) });
    assert.equal(signed.status, 200);
    const { data } = await signed.json();
    const headers = { Authorization: `Bearer ${data.token}`, 'X-Organization-Id': randomUUID() };
    const platform = await fetch(`${origin}/api/platform/me`, { headers });
    assert.equal(platform.status, 403);
    assert.equal((await platform.json()).code, 'PLATFORM_ACCESS_DENIED');
    assert.equal((await fetch(`${origin}/api/organizations`, { headers })).status, 200);
    const refreshDigest = require('node:crypto').createHash('sha256').update(data.refreshToken).digest('hex');
    const auditHistory = JSON.stringify(await models.IdentityAuditLog.findAll());
    assert.equal(auditHistory.includes(refreshDigest), false, 'credential digests must not leak into generic audit targets');
  });
  test('versioned migration commands repeat safely, preserve HR credentials and create no platform grants', async () => {
    const fs = require('node:fs/promises'); const path = require('node:path');
    const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'phase2-migrations-'));
    const cwd = path.resolve(__dirname, '..');
    try {
      const migrationPath = path.join(directory, 'migrations'); await fs.mkdir(migrationPath);
      for (const filename of ['20261122100000-managed-auth-sessions.js', '20261122110000-explicit-platform-authority.js']) await fs.symlink(path.join(cwd, 'migrations', filename), path.join(migrationPath, filename));
      const config = path.join(directory, 'config.json');
      await fs.writeFile(config, JSON.stringify({ phase2: { use_env_variable: 'SESSIONS_TEST_DATABASE_URL', dialect: 'postgres', schema, migrationStorageTableSchema: schema, logging: false } }));
      const args = [require.resolve('sequelize-cli/lib/sequelize'), 'db:migrate', '--config', config, '--env', 'phase2', '--migrations-path', migrationPath];
      const before = await models.User.unscoped().findOne({ where: { email: 'global-only@example.test' } });
      const state = await models.AuthSecurityState.findByPk('sessions');
      await execute(process.execPath, args, { cwd });
      await execute(process.execPath, args, { cwd });
      const after = await models.User.unscoped().findByPk(before.user_id);
      assert.equal(after.password, before.password); assert.equal(after.role_id, before.role_id);
      assert.equal(await models.PlatformRole.count(), 4); assert.equal(await models.PlatformRoleGrant.count(), 0);
      assert.equal(new Date((await models.AuthSecurityState.findByPk('sessions')).activated_at).getTime(), new Date(state.activated_at).getTime());
      const verified = await execute(process.execPath, ['scripts/migrate-tenancy.js', '--verify', '--database-url', url, '--schema', schema], { cwd });
      assert.equal(JSON.parse(verified.stdout).ok, true);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
}
