const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.LIFECYCLE_TEST_DATABASE_URL || process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('organization deactivation HTTP/PostgreSQL integration (set LIFECYCLE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `lifecycle_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.BILLING_ENFORCED = 'true'; process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.GOOGLE_CLIENT_ID ||= 'talent-page-client'; process.env.GOOGLE_CLIENT_SECRET ||= 'talent-page-secret';
  // Storage stand-in: records what was written and signs a recognisable URL.
  const stored = new Map();
  const gcp = require.resolve('../config/gcpStorage');
  require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file: (name) => ({ save: async (buffer, options) => { stored.set(name, { buffer, options }); }, delete: async () => { stored.delete(name); }, getSignedUrl: async () => [`https://storage.example.test/${name}`] }) }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` } };
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async (mail) => { sent.push(mail); } };
  const sent = [];
  const m = require('../models');
  const d = require('../services/billing/domain');
  const root = require('node:path').resolve(__dirname, '..');
  let server, origin, owner, coOwner, member, org, other;
  async function request(path, { body, method = body ? 'POST' : 'GET', actor = owner, form } = {}) {
    const headers = actor ? { Authorization: `Bearer ${actor.token}` } : {};
    const response = await fetch(origin + '/api' + path, { method, redirect: 'manual', headers: form ? headers : { 'content-type': 'application/json', ...headers }, ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}) });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, location: response.headers.get('location'), cache: response.headers.get('cache-control'), ...(type.includes('json') ? await response.json() : {}) };
  }
  const page = (organizationId = org.organization_id) => `/organizations/${organizationId}/talent-page`;
  async function identity(address) { const row = await m.User.create({ email: address, is_verified: true, role_id: null, first_name: address.split('@')[0] }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; }
  async function organization(name, slug, people) {
    const row = await m.Organization.create({ name, slug });
    for (const [person, membership_role] of people) await m.OrganizationMembership.create({ organization_id: row.organization_id, user_id: person.user_id, membership_role });
    const activated = await request(`/organizations/${row.organization_id}/products/hr/activate`, { body: {}, actor: people[0][0] });
    assert.equal(activated.status, 200, JSON.stringify(activated));
    return row;
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const upload = (buffer, name = 'cover.png', actor = owner) => { const form = new FormData(); form.append('file', new Blob([buffer]), name); return request(page() + '/media', { method: 'POST', form, actor }); };
  async function plan(plan_key, features) {
    return m.BillingPlan.create({ product_key: 'hr', plan_key, version: 1, name: plan_key, currency: 'NGN', base_amount_minor: plan_key === 'free' ? 0 : 100000, seat_amount_minor: 0, included_seats: 3, max_seats: 3, trial_days: 0, grace_days: 7, features, visibility: 'internal', available: true });
  }
  const moveTo = async (organizationId, row) => (await m.BillingSubscription.findOne({ where: { organization_id: organizationId } })).update({ plan_id: row.plan_id, seat_quantity: row.included_seats });

  before(async () => {
    await db.createSchema(schema); await db.sync();
    for (const name of ['talent_page_versions', 'talent_pages']) await db.getQueryInterface().dropTable({ tableName: name, schema });
    await require('../migrations/20261213140000-talent-pages').up(db.getQueryInterface(), Sequelize);
    // The models already made these columns; rebuild them from the migration so its checks and keys apply.
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').down(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213160000-talent-pool-leave').up(db.getQueryInterface(), Sequelize);
    await db.getQueryInterface().dropTable({ tableName: 'talent_pool_invites', schema });
    await require('../migrations/20261213190000-talent-pool-invites').up(db.getQueryInterface(), Sequelize);
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const name of ['20261202120000-product-billing', '20261211130000-billing-payment-providers', '20261212120000-billing-payment-mode', '20261212130000-billing-payment-expired']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/auth', require('../routes/authRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    owner = await identity('owner@lifecycle.example.test'); member = await identity('member@lifecycle.example.test');
    coOwner = await identity('second@lifecycle.example.test');
    org = await organization('Kora Studio', 'kora-studio', [[owner, 'owner'], [coOwner, 'owner'], [member, 'member']]);
    // The deactivation migration on top of the synced models.
    await db.query(`ALTER TABLE "${schema}".organizations DROP COLUMN deactivated_at, DROP COLUMN deactivated_by_user_id`);
    await require('../migrations/20261219110000-organization-deactivation').up(db.getQueryInterface(), Sequelize);
    for (const name of ['data_exports']) await db.getQueryInterface().dropTable({ tableName: name, schema });
    await require('../migrations/20261219100000-data-exports').up(db.getQueryInterface(), Sequelize);
  });
  after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); } });

  let pooled;
  const base = () => `/organizations/${org.organization_id}`;
  const subscription = () => m.BillingSubscription.findOne({ where: { organization_id: org.organization_id, product_key: 'hr' } });
  const listed = async (actor) => (await request('/organizations', { actor })).data.organizations.find((row) => row.organization_id === org.organization_id);

  test('only an owner who types "deactivate <code>" can deactivate; renewal stops and cards are removed', async () => {
    // Someone in the talent pool only: they hear about the organization only if it's deleted.
    pooled = await identity('pooled@lifecycle.example.test');
    await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: pooled.user_id, membership_role: 'member' });
    await m.Talent.create({ organization_id: org.organization_id, user_id: pooled.user_id });
    await m.Organization.update({ join_code: 'KORA234567', join_code_enabled: true }, { where: { organization_id: org.organization_id } });
    const method = await m.BillingPaymentMethod.create({ organization_id: org.organization_id, provider_key: 'paystack', fingerprint: 'f'.repeat(64), encrypted_authorization: 'sealed', email: owner.email, mode: 'test', reusable: true });
    await (await subscription()).update({ auto_renew: true, payment_method_id: method.payment_method_id });
    const denied = await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' }, actor: member });
    assert.equal(denied.status, 403);
    const mistyped = await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora' } });
    assert.equal(mistyped.status, 400); assert.equal(mistyped.code, 'CONFIRMATION_MISMATCH');
    sent.length = 0;
    const done = await request(`${base()}/deactivate`, { body: { confirmation: '  Deactivate   KORA-studio ' } });
    assert.equal(done.status, 200, JSON.stringify(done));
    assert.equal(done.data.organization.status, 'deactivated');
    const row = await subscription();
    assert.equal(row.auto_renew, false); assert.equal(row.payment_method_id, null);
    assert.equal(await m.BillingPaymentMethod.count({ where: { organization_id: org.organization_id } }), 0);
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'organization.deactivated' } }), 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent.map((mail) => mail.to).sort(), [coOwner.email, member.email].sort(), 'the team is told, except the owner who did it and talent-pool members');
    assert.match(sent.find((mail) => mail.to === coOwner.email).replacements.detail, /reactivate it/);
    assert.equal((await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' } })).status, 409);
  });

  test('a deactivated organization is gone for members but owners still see it, read-only', async () => {
    assert.equal(await listed(member), undefined);
    assert.equal((await request(base(), { actor: member })).status, 403);
    assert.equal((await listed(owner)).status, 'deactivated');
    const settings = await request(base());
    assert.equal(settings.status, 200); assert.equal(settings.data.organization.status, 'deactivated');
    // No HR features while deactivated, and organization changes are refused.
    const session = await require('../services/organizationMembership').sessionView(owner, org.organization_id);
    assert.equal(session.active_organization_id, org.organization_id);
    assert.deepEqual(session.features, []); assert.equal(session.user.role, null);
    assert.equal((await request(base(), { method: 'PATCH', body: { name: 'Renamed' } })).status, 403);
    // The join code and the public talent page stop working.
    const joining = await request('/organizations/join-requests', { body: { code: 'KORA234567' }, actor: other || await identity('joiner@lifecycle.example.test') });
    assert.equal(joining.status, 404); assert.equal(joining.code, 'JOIN_CODE_INVALID');
    assert.equal((await request('/public/talent-pages/kora-studio', { actor: null })).status, 404);
    // Owners can still take their data.
    assert.equal((await request(`${base()}/exports`, { body: {} })).status, 202);
    assert.equal((await request(`${base()}/exports`, { body: {}, actor: member })).status, 403);
  });

  test('reactivating within the paid period continues the plan and brings members back', async () => {
    sent.length = 0;
    assert.equal((await request(`${base()}/reactivate`, { body: {}, actor: member })).status, 403);
    const back = await request(`${base()}/reactivate`, { body: {}, actor: coOwner });
    assert.equal(back.status, 200, JSON.stringify(back));
    assert.equal(back.data.organization.status, 'active'); assert.equal(back.data.plan, 'continues');
    assert.equal((await listed(member)).status, 'active');
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'organization.reactivated' } }), 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent.map((mail) => mail.to).sort(), [owner.email, member.email].sort());
    assert.equal((await request(`${base()}/reactivate`, { body: {} })).status, 409);
  });

  test('a paid plan that ended while deactivated moves to HR Free when the team fits', async () => {
    const paid = await plan('studio', d.defaultFeatures());
    const row = await subscription();
    await row.update({ plan_id: paid.plan_id, seat_quantity: 3, period_start: new Date(Date.now() - 40 * 86400000), period_end: new Date(Date.now() - 86400000), status: 'active' });
    assert.equal((await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' } })).status, 200);
    const back = await request(`${base()}/reactivate`, { body: {} });
    assert.equal(back.status, 200, JSON.stringify(back));
    assert.equal(back.data.plan, 'moved_to_free');
    const after = await subscription();
    assert.equal(after.plan_id, (await m.BillingPlan.findOne({ where: { plan_key: 'free', product_key: 'hr', visibility: 'public' }, order: [['version', 'DESC']] })).plan_id);
    assert.ok(+after.period_end > Date.now());
  });

  test('when the team does not fit HR Free, members cannot use HR until an owner pays', async () => {
    // A newer HR Free one seat smaller than the team, so it no longer fits.
    const roles = Object.fromEntries((await m.Role.findAll({ where: { organization_id: org.organization_id, product_key: 'hr', is_system: true } })).map((role) => [role.role_key, role]));
    for (const person of [coOwner, member]) {
      const membership = await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: person.user_id } });
      const assigned = await request(`${base()}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: roles.staff.role_id } });
      assert.equal(assigned.status, 200, JSON.stringify(assigned));
    }
    const team = await require('../services/billing/subscriptions').seatCount(org.organization_id, 'hr');
    assert.equal(team, 2);
    await m.BillingPlan.create({ product_key: 'hr', plan_key: 'free', version: 99, name: 'HR Free', currency: 'NGN', base_amount_minor: 0, seat_amount_minor: 0, included_seats: team - 1, max_seats: team - 1, trial_days: 0, grace_days: 0, features: d.defaultFeatures(), visibility: 'public', available: true });
    const paid = await m.BillingPlan.findOne({ where: { plan_key: 'studio' } });
    await (await subscription()).update({ plan_id: paid.plan_id, seat_quantity: 3, period_start: new Date(Date.now() - 32 * 86400000), period_end: new Date(Date.now() - 2 * 86400000), status: 'active' });
    // Without the waiver the plan's 7 grace days would let members in now.
    assert.equal((await require('../services/billing/subscriptions').context(org.organization_id)).state.allowed, true);
    assert.equal((await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' } })).status, 200);
    const back = await request(`${base()}/reactivate`, { body: {} });
    assert.equal(back.status, 200, JSON.stringify(back)); assert.equal(back.data.plan, 'payment_required');
    const row = await subscription();
    assert.equal(row.grace_waived, true);
    assert.equal((await require('../services/billing/subscriptions').context(org.organization_id)).state.allowed, false);
    assert.equal(await m.BillingInvoice.count({ where: { subscription_id: row.subscription_id, purpose: 'renewal' } }), 1, 'the renewal invoice is ready to pay');
  });

  test('a platform suspension wins: owners cannot reactivate or see it', async () => {
    assert.equal((await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' } })).status, 200);
    await m.Organization.update({ status: 'suspended' }, { where: { organization_id: org.organization_id } });
    assert.equal((await request(`${base()}/reactivate`, { body: {}, actor: member })).status, 403, 'only owners learn it is suspended');
    const refused = await request(`${base()}/reactivate`, { body: {} });
    assert.equal(refused.status, 409); assert.equal(refused.code, 'ORGANIZATION_SUSPENDED');
    assert.equal(await listed(owner), undefined);
    assert.ok((await m.Organization.findByPk(org.organization_id)).deactivated_at, 'the owner\'s deactivation is kept for when the suspension is lifted');
  });
}
