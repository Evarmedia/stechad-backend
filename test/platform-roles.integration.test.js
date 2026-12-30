// Platform roles that super admins manage, the sales role, and copies of demo request emails.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const url = process.env.PLATFORM_TEST_DATABASE_URL;
if (!url) test('platform roles (set PLATFORM_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `roles_${randomUUID().replaceAll('-', '')}`;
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
  const m = require('../models');
  const qi = db.getQueryInterface(), migration = require('../migrations/20261231110000-platform-roles');
  const why = 'Platform role tests';
  let server, origin, boss, seller;
  async function call(path, method = 'GET', body, actor = boss) {
    const response = await fetch(origin + '/api' + path, { method, headers: { 'content-type': 'application/json', ...(actor ? { authorization: `Bearer ${actor.token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  async function staff(email, roleKey) {
    const user = await m.User.create({ email, is_verified: true });
    user.token = (await require('../services/authSessions').createSession(user)).token;
    await m.PlatformRoleGrant.create({ user_id: user.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key: roleKey } })).role_id });
    const enrollment = await call('/platform/mfa/enroll', 'POST', {}, user);
    const confirmed = await call('/platform/mfa/confirm', 'POST', { code: require('./support/platformAuthenticator')(enrollment.data.secret) }, user);
    assert.equal(confirmed.status, 200); user.verifiedUntil = confirmed.data.assurance_expires_at;
    return user;
  }
  const roleNamed = async (name) => (await call('/platform/roles')).data.roles.find((role) => role.name === name);
  const save = (role, change) => call(`/platform/roles/${role.role_id}`, 'PUT', { name: role.name, permission_keys: role.permission_keys, updated_at: role.updated_at, reason: why, ...change });
  before(async () => {
    await db.createSchema(schema); await db.sync();
    await require('../migrations/20261122100000-managed-auth-sessions').up(qi, Sequelize);
    await require('../migrations/20261122110000-explicit-platform-authority').up(qi, Sequelize);
    // As in production before this change: three roles without stored permissions, and no sales settings.
    await m.PlatformRole.destroy({ where: { role_key: 'platform_sales' } });
    await migration.down(qi); await db.query(`ALTER TABLE "${schema}".platform_roles DROP COLUMN permission_keys, DROP COLUMN deleted_at`);
    await migration.up(qi); await migration.up(qi);
    const app = require('express')(); app.use(require('express').json());
    app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/platform', require('../routes/platformRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
    boss = await staff('boss@roles.example.test', 'platform_super_admin'); seller = await staff('seller@roles.example.test', 'platform_sales');
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });

  test('the migration stores what each role allowed, adds sales, and never overwrites a later change', async () => {
    const { ROLES } = require('../services/platformCatalog');
    for (const role of ROLES) assert.deepEqual((await m.PlatformRole.findOne({ where: { role_key: role.role_key } })).permission_keys, role.permission_keys, role.role_key);
    const viewer = await m.PlatformRole.findOne({ where: { role_key: 'platform_viewer' } }), first = viewer.permission_keys;
    await viewer.update({ permission_keys: ['platform.ai.read'] }); await migration.up(qi); await migration.down(qi); await migration.up(qi);
    assert.deepEqual((await viewer.reload()).permission_keys, ['platform.ai.read']); await viewer.update({ permission_keys: first });
  });

  test('platform verification lasts 30 minutes', () => {
    const minutes = (+new Date(boss.verifiedUntil) - Date.now()) / 60000; assert.ok(minutes > 28 && minutes <= 30, String(minutes));
  });

  test('sales opens what it needs and is refused everywhere else', async () => {
    for (const path of ['/sales/requests', '/organizations', '/accounts-to-watch', '/billing/plans']) assert.equal((await call('/platform' + path, 'GET', null, seller)).status, 200, path);
    const id = randomUUID();
    for (const path of ['/users', '/roles', '/grants', '/audit-log', '/products', '/support-access', '/ai', '/payroll', '/payroll/applications', '/payroll/wallets', '/holidays', '/billing/providers', `/organizations/${id}/billing`, `/organizations/${id}/products`, '/sales/settings']) assert.equal((await call('/platform' + path, 'GET', null, seller)).code, 'PLATFORM_ACCESS_DENIED', path);
    assert.equal((await call(`/platform/organizations/${id}`, 'PATCH', { status: 'suspended', reason: why }, seller)).code, 'PLATFORM_ACCESS_DENIED');
    assert.equal((await call('/platform/roles', 'POST', { name: 'Mine', permission_keys: ['platform.ai.read'], reason: why }, seller)).code, 'PLATFORM_ACCESS_DENIED');
    await call('/public/demo-requests', 'POST', { topic: 'demo', product_key: 'hr', full_name: 'Ada Example', email: 'ada@company.example.test', company: 'Example Ltd', team_size: '26-100', country: 'Nigeria' }, null);
    const [request] = (await call('/platform/sales/requests', 'GET', null, seller)).data.requests;
    assert.equal((await call(`/platform/sales/requests/${request.request_id}`, 'PATCH', { status: 'contacted' }, seller)).status, 200);
  });

  test('a super admin makes, changes and deletes a role, and holders feel it at once', async () => {
    for (const [body, code] of [[{ name: 'x', permission_keys: ['platform.ai.read'] }, 'PLATFORM_ROLE_NAME_INVALID'], [{ name: 'Finance', permission_keys: [] }, 'PLATFORM_ROLE_PERMISSIONS_INVALID'],
      [{ name: 'Finance', permission_keys: ['platform.grants.manage'] }, 'PLATFORM_ROLE_PERMISSIONS_INVALID'], [{ name: 'Finance', permission_keys: ['platform.sales.settings'] }, 'PLATFORM_ROLE_PERMISSIONS_INVALID'], [{ name: 'Finance', permission_keys: ['platform.nope.read'] }, 'PLATFORM_ROLE_PERMISSIONS_INVALID'], [{ name: 'platform SALES', permission_keys: ['platform.ai.read'] }, 'PLATFORM_ROLE_NAME_TAKEN']]) assert.equal((await call('/platform/roles', 'POST', { ...body, reason: why })).code, code, JSON.stringify(body));
    assert.equal((await call('/platform/roles', 'POST', { name: 'Finance', permission_keys: ['platform.ai.read'] })).code, 'AUDIT_REASON_REQUIRED');
    const made = await call('/platform/roles', 'POST', { name: ' Finance  team ', permission_keys: ['platform.payroll.manage'], reason: why });
    assert.equal(made.status, 201, JSON.stringify(made)); assert.equal(made.data.role.name, 'Finance team'); assert.deepEqual(made.data.role.permission_keys, ['platform.payroll.read', 'platform.payroll.manage']);
    const grant = await call('/platform/grants', 'POST', { user_id: seller.user_id, role_id: made.data.role.role_id, reason: why }); assert.equal(grant.status, 201); assert.equal(grant.data.grant.role_name, 'Finance team');
    assert.equal((await call('/platform/payroll', 'GET', null, seller)).status, 200);
    const role = await roleNamed('Finance team'); assert.deepEqual([role.holders, role.locked, role.built_in], [1, false, false]);
    const changed = await save(role, { name: 'Finance', permission_keys: ['platform.ai.read'] }); assert.equal(changed.status, 200, JSON.stringify(changed));
    assert.equal((await call('/platform/payroll', 'GET', null, seller)).code, 'PLATFORM_ACCESS_DENIED'); assert.equal((await call('/platform/ai', 'GET', null, seller)).status, 200);
    assert.equal((await save(role, { name: 'Finance 2' })).code, 'PLATFORM_ROLE_CHANGED', 'an old copy cannot undo a newer change');
    assert.equal((await save(changed.data.role, {})).code, 'PLATFORM_ROLE_UNCHANGED');
    const removing = () => call(`/platform/roles/${role.role_id}`, 'DELETE', { reason: why });
    assert.equal((await removing()).code, 'PLATFORM_ROLE_IN_USE');
    assert.equal((await call(`/platform/grants/${grant.data.grant.grant_id}`, 'DELETE', { reason: why })).status, 200);
    assert.equal((await removing()).status, 200); assert.equal((await removing()).code, 'PLATFORM_ROLE_NOT_FOUND'); assert.equal(await roleNamed('Finance'), undefined);
    assert.equal((await call('/platform/grants', 'POST', { user_id: seller.user_id, role_id: role.role_id, reason: why })).code, 'INVALID_PLATFORM_ROLE');
    assert.equal((await call('/platform/grants')).data.grants.find((row) => row.role_id === role.role_id).role_name, 'Finance', 'the history keeps its name');
    assert.equal((await call('/platform/roles', 'POST', { name: 'Finance', permission_keys: ['platform.ai.read'], reason: why })).status, 201, 'the name is free again');
    const entries = (await call('/platform/audit-log')).data.entries, updated = entries.find((entry) => entry.action === 'platform.role.updated');
    assert.deepEqual(updated.changes, { role_name: 'Finance', previous_name: 'Finance team', added: ['platform.ai.read'], removed: ['platform.payroll.read', 'platform.payroll.manage'], reason: why });
    for (const action of ['platform.role.created', 'platform.role.deleted']) assert.ok(entries.some((entry) => entry.action === action), action);
  });

  test('the super admin role is locked and the other first roles cannot be deleted', async () => {
    const root = await roleNamed('Platform super admin'), sales = await roleNamed('Platform sales'); assert.equal(root.locked, true);
    assert.equal((await save(root, { permission_keys: ['platform.ai.read'] })).code, 'PLATFORM_ROLE_LOCKED');
    for (const [role, code] of [[root, 'PLATFORM_ROLE_LOCKED'], [sales, 'PLATFORM_ROLE_BUILT_IN']]) assert.equal((await call(`/platform/roles/${role.role_id}`, 'DELETE', { reason: why })).code, code);
    assert.equal((await save(sales, { permission_keys: ['platform.sales.read'] })).status, 200);
    assert.equal((await call('/platform/organizations', 'GET', null, seller)).code, 'PLATFORM_ACCESS_DENIED');
  });

  test('payroll notices go to whoever holds the right now, not to a fixed list of roles', async () => {
    const role = (await call('/platform/roles', 'POST', { name: 'Wallet desk', permission_keys: ['platform.payroll.manage'], reason: why })).data.role;
    await call('/platform/grants', 'POST', { user_id: seller.user_id, role_id: role.role_id, reason: why });
    const organization = await m.Organization.create({ slug: 'kora-roles', name: 'Kora Roles' }); sent.length = 0;
    await db.transaction((transaction) => { require('../services/payroll/notices').tellReviewers(transaction, organization.organization_id, randomUUID()); return Promise.resolve(); });
    for (let i = 0; i < 40 && sent.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(sent.map((mail) => mail.to).sort(), ['boss@roles.example.test', 'seller@roles.example.test']);
  });

  test('new request emails are copied to the chosen addresses, never the thank-you to the visitor', async () => {
    const put = (copy_to, actor, updated_at = null) => call('/platform/sales/settings', 'PUT', { copy_to, updated_at, reason: why }, actor);
    assert.deepEqual((await call('/platform/sales/settings')).data, { main_address: 'sales@stechad.example.test', copy_to: [], max: 10, updated_at: null });
    for (const wrong of ['x@example.test', [5], ['not-an-email'], ['a@b.test,c@d.test'], Array.from({ length: 11 }, (_, i) => `p${i}@example.test`)]) assert.equal((await put(wrong)).code, 'SALES_SETTINGS_INVALID', JSON.stringify(wrong));
    assert.equal((await put(['x@example.test'], seller)).code, 'PLATFORM_ACCESS_DENIED');
    const first = (await put([' Ola@Example.test', 'ola@example.test', 'sales@stechad.example.test', ''])).data; assert.deepEqual(first.copy_to, ['ola@example.test']);
    assert.equal((await put(['late@example.test'])).code, 'SALES_SETTINGS_CHANGED', 'an old copy cannot undo a newer change');
    assert.deepEqual((await put(['ola@example.test', 'ben@example.test'], boss, first.updated_at)).data.copy_to, ['ola@example.test', 'ben@example.test']);
    const ask = async (email) => { sent.length = 0; assert.equal((await call('/public/demo-requests', 'POST', { topic: 'demo', product_key: 'hr', full_name: 'Ada Example', email, company: 'Example Ltd', team_size: '26-100', country: 'Nigeria' }, null)).status, 201); return Object.fromEntries(sent.map((mail) => [String(mail.to), mail.cc])); };
    assert.deepEqual(await ask('one@company.example.test'), { 'sales@stechad.example.test': ['ola@example.test', 'ben@example.test'], 'one@company.example.test': undefined });
    const main = process.env.SALES_NOTIFY_EMAIL; process.env.SALES_NOTIFY_EMAIL = '';
    try { assert.deepEqual(await ask('two@company.example.test'), { 'ola@example.test,ben@example.test': undefined, 'two@company.example.test': undefined }); } finally { process.env.SALES_NOTIFY_EMAIL = main; }
  });
}
