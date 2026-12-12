// Demo and sales requests: public submit with spam limits, platform review, and the yearly clean-up.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const url = process.env.PLATFORM_TEST_DATABASE_URL;
if (!url) test('demo requests (set PLATFORM_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `demo_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const databasePath = require.resolve('../config/database');
  require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 31).toString('base64');
  process.env.NODE_ENV = 'test'; process.env.BILLING_EMAILS_ENABLED = 'true'; process.env.SALES_NOTIFY_EMAIL = 'sales@stechad.example.test';
  const sent = [];
  const emailTransport = require.resolve('../utils/sendEmail');
  require.cache[emailTransport] = { id: emailTransport, filename: emailTransport, loaded: true, exports: async (value) => { sent.push(value); } };
  const models = require('../models');
  const demoRequests = require('../services/demoRequests');
  let server, origin, operator, viewer;
  const root = require('node:path').resolve(__dirname, '..');
  const execute = require('node:util').promisify(require('node:child_process').execFile);
  async function staff(email, roleKey) {
    const user = await models.User.create({ email, is_verified: true });
    user.token = (await require('../services/authSessions').createSession(user)).token;
    await execute(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', email, '--reason', 'Disposable demo request tests', '--apply'], { cwd: root });
    if (roleKey !== 'platform_super_admin') {
      const role = require('../services/platformCatalog').ROLES.find((entry) => entry.role_key === roleKey);
      await models.PlatformRoleGrant.update({ role_id: role.role_id }, { where: { user_id: user.user_id } });
    }
    const enrollment = await call(`/platform/mfa/enroll`, 'POST', {}, user);
    assert.equal((await call('/platform/mfa/confirm', 'POST', { code: require('./support/platformAuthenticator')(enrollment.data.secret) }, user)).status, 200);
    return user;
  }
  async function call(path, method = 'GET', body, actor, headers = {}) {
    const response = await fetch(origin + '/api' + path, { method, headers: { 'content-type': 'application/json', ...(actor ? { authorization: `Bearer ${actor.token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  const form = (overrides = {}) => ({ topic: 'demo', product_key: 'hr', full_name: 'Ada Example', email: `ada-${randomUUID()}@company.example.test`, company: 'Example Ltd', team_size: '26-100', country: 'Nigeria', message: 'Leave approvals, please.', ...overrides });
  before(async () => {
    await db.createSchema(schema); await db.sync();
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122110000-explicit-platform-authority').up(db.getQueryInterface(), Sequelize);
    await db.getQueryInterface().dropTable({ tableName: 'demo_requests', schema });
    await require('../migrations/20261212150000-demo-requests').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212150000-demo-requests').up(db.getQueryInterface(), Sequelize);
    const app = require('express')(); app.use(require('express').json());
    app.use('/api/public', require('../routes/publicRoutes'));
    app.use('/api/platform', require('../routes/platformRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
    operator = await staff('operator@demo.example.test', 'platform_operator');
    viewer = await staff('viewer@demo.example.test', 'platform_viewer');
  });
  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.dropSchema(schema, { cascade: true }); await db.close();
  });

  test('a visitor sends a demo request without signing in; sales and the visitor are emailed', async () => {
    sent.length = 0;
    const body = form();
    const response = await call('/public/demo-requests', 'POST', body);
    assert.equal(response.status, 201, JSON.stringify(response)); assert.deepEqual(response.data, { received: true });
    const row = await models.DemoRequest.findOne({ where: { email: body.email } });
    assert.equal(row.status, 'new'); assert.equal(row.company, 'Example Ltd'); assert.match(row.source_hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(sent.map((message) => message.to).sort(), [body.email, 'sales@stechad.example.test'].sort());
    assert.ok(sent.every((message) => message.replacements.details.includes('Example Ltd')));
  });

  test('the form is checked on the server and HTML in it is escaped in emails', async () => {
    for (const [field, value] of [['email', 'not-an-email'], ['team_size', '7'], ['full_name', ''], ['topic', 'other'], ['product_key', 'payroll'], ['phone', 'call me'], ['message', 'x'.repeat(2001)]]) {
      const response = await call('/public/demo-requests', 'POST', form({ [field]: value }));
      assert.equal(response.status, 400, field); assert.equal(response.code, 'DEMO_REQUEST_INVALID');
    }
    sent.length = 0;
    assert.equal((await call('/public/demo-requests', 'POST', form({ company: '<b>Evil</b> & Co' }))).status, 201);
    assert.ok(sent.every((message) => message.replacements.details.includes('&lt;b&gt;Evil&lt;/b&gt; &amp; Co')));
  });

  test('the honeypot field stores nothing, and limits stop repeats from one email and one source', async () => {
    const before = await models.DemoRequest.count();
    assert.equal((await call('/public/demo-requests', 'POST', form({ website: 'http://spam.example.test' }))).status, 201);
    assert.equal(await models.DemoRequest.count(), before);
    const email = `repeat-${randomUUID()}@company.example.test`;
    await models.DemoRequest.destroy({ where: {} });
    for (let i = 0; i < 3; i++) assert.equal((await call('/public/demo-requests', 'POST', form({ email }))).status, 201);
    const limited = await call('/public/demo-requests', 'POST', form({ email }));
    assert.equal(limited.status, 429); assert.equal(limited.code, 'DEMO_REQUEST_LIMIT');
    // Three from this source already in the last hour; two more fit, the sixth does not.
    for (let i = 0; i < 2; i++) assert.equal((await call('/public/demo-requests', 'POST', form())).status, 201);
    assert.equal((await call('/public/demo-requests', 'POST', form())).code, 'DEMO_REQUEST_LIMIT');
  });

  test('platform staff list requests; only sales.manage can change status, and changes are audited', async () => {
    const listed = await call('/platform/sales/requests?status=new&search=example', 'GET', undefined, viewer);
    assert.equal(listed.status, 200, JSON.stringify(listed)); assert.ok(listed.data.requests.length > 0); assert.ok(listed.data.counts.new > 0);
    assert.equal(listed.data.requests[0].source_hash, undefined);
    const target = listed.data.requests[0];
    assert.equal((await call(`/platform/sales/requests/${target.request_id}`, 'PATCH', { status: 'contacted' }, viewer)).status, 403);
    assert.equal((await call('/platform/sales/requests', 'GET')).status, 401);
    const updated = await call(`/platform/sales/requests/${target.request_id}`, 'PATCH', { status: 'closed', staff_note: 'Demo booked for Tuesday' }, operator);
    assert.equal(updated.status, 200, JSON.stringify(updated)); assert.equal(updated.data.request.status, 'closed'); assert.ok(updated.data.request.closed_at);
    const reopened = await call(`/platform/sales/requests/${target.request_id}`, 'PATCH', { status: 'contacted' }, operator);
    assert.equal(reopened.data.request.closed_at, null);
    assert.equal((await call(`/platform/sales/requests/${target.request_id}`, 'PATCH', { email: 'x@y.z' }, operator)).status, 400);
    assert.equal((await call('/platform/sales/requests/not-a-uuid', 'PATCH', { status: 'new' }, operator)).status, 404);
    const audits = await models.IdentityAuditLog.findAll({ where: { action: 'platform.sales.request_updated', target_id: target.request_id } });
    assert.equal(audits.length, 2); assert.deepEqual(audits.find((row) => row.changes.status?.to === 'closed').changes.status, { from: 'new', to: 'closed' });
  });

  test('requests closed over a year ago lose their personal details; recent ones keep them', async () => {
    const old = await models.DemoRequest.create({ ...form(), status: 'closed', closed_at: new Date(Date.now() - 366 * 86400000), staff_note: 'old' });
    const recent = await models.DemoRequest.create({ ...form(), status: 'closed', closed_at: new Date(Date.now() - 30 * 86400000) });
    const result = await demoRequests.purge();
    assert.ok(result.redacted >= 1);
    await old.reload(); await recent.reload();
    assert.equal(old.full_name, null); assert.equal(old.email, null); assert.equal(old.staff_note, null); assert.ok(old.redacted_at); assert.equal(old.company, 'Example Ltd');
    assert.ok(recent.email); assert.equal(recent.redacted_at, null);
    assert.equal((await call(`/platform/sales/requests/${old.request_id}`, 'PATCH', { status: 'new' }, operator)).code, 'DEMO_REQUEST_REDACTED');
  });
}
