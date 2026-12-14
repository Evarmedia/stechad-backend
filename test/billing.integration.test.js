const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.BILLING_TEST_DATABASE_URL || process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('billing HTTP/PostgreSQL/provider integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `billing_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.BILLING_ENFORCED = 'true'; process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString('base64'); process.env.BILLING_PAYMENT_ENCRYPTION_KEY = Buffer.alloc(32, 27).toString('base64');
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_disposablefake'; process.env.PAYSTACK_PUBLIC_KEY = 'pk_test_disposablefake'; process.env.PAYSTACK_TEST_TIMEOUT_MS = '2000'; process.env.FRONTEND_URL = 'http://127.0.0.1:8080';
  const gcp = require.resolve('../config/gcpStorage'); require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file: () => ({ getSignedUrl: async () => ['https://storage.example.test/file'] }) }, getV4ReadSignedUrl: async () => 'https://storage.example.test/file' } };
  const m = require('../models');
  const transactions = new Map(), providerCalls = [], invitationMessages = [];
  const emailTransport = require.resolve('../utils/sendEmail');
  require.cache[emailTransport] = { id: emailTransport, filename: emailTransport, loaded: true, exports: async value => invitationMessages.push(value) };
  let providerServer, server, io, origin, owner, operator, member, org, other, plan, template, serial = 1000, hang = false, automaticPending = false;
  const sockets = [];
  const root = require('node:path').resolve(__dirname, '..');
  const migration = async mode => JSON.parse((await execute(process.execPath, ['scripts/migrate-billing.js', `--${mode}`, '--database-url', url, '--schema', schema], { cwd: root })).stdout);
  async function request(path, body, method = body ? 'POST' : 'GET', actor = owner, organization = org?.organization_id) {
    const response = await fetch(origin + '/api' + path, { method, headers: { 'content-type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}), ...(organization ? { 'X-Organization-Id': organization } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  const base = organization => `/organizations/${organization || org.organization_id}/billing`;
  async function identity(email) { const row = await m.User.create({ email, is_verified: true, role_id: null }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; }
  async function organization(slug) { const row = await m.Organization.create({ name: slug, slug }); await m.OrganizationMembership.create({ organization_id: row.organization_id, user_id: owner.user_id, membership_role: 'owner' }); return row; }
  // A second owner, for organizations whose test needs a trial: each person gets one.
  async function manager(organizationId) { const row = await identity(`manager-${randomUUID()}@billing.example.test`); await m.OrganizationMembership.create({ organization_id: organizationId, user_id: row.user_id, membership_role: 'owner' }); return row; }
  async function activate(organizationId) { const response = await request(`/organizations/${organizationId}/products/hr/activate`, {}, 'POST', owner, organizationId); assert.equal(response.status, 200, JSON.stringify(response)); return response.data; }
  async function subscribed(organizationId) { return (await request(base(organizationId), undefined, 'GET', owner, organizationId)).data.subscriptions[0]; }
  async function checkout(organizationId, autoRenew = false) {
    const response = await request(base(organizationId) + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key: 'paystack', auto_renew: autoRenew }, 'POST', owner, organizationId);
    assert.equal(response.status, 200, JSON.stringify(response)); return response.data;
  }
  async function webhook(reference, mutate) {
    if (mutate) mutate(transactions.get(reference));
    const raw = JSON.stringify({ event: 'charge.success', data: { reference } });
    const response = await fetch(origin + '/api/billing/webhooks/paystack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex') }, body: raw });
    return { status: response.status, ...await response.json() };
  }
  before(async () => {
    await db.createSchema(schema); await db.sync();
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122110000-explicit-platform-authority').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122130000-hr-product-access-cutover').up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await require('../migrations/20261202120000-product-billing').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261202120000-product-billing').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261211130000-billing-payment-providers').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212120000-billing-payment-mode').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212120000-billing-payment-mode').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212130000-billing-payment-expired').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261212130000-billing-payment-expired').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261214120000-billing-plan-edits').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261214120000-billing-plan-edits').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261214170000-billing-plan-moves').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261214170000-billing-plan-moves').up(db.getQueryInterface(), Sequelize);
    assert.equal((await migration('dry-run')).completed, false); assert.equal((await migration('apply')).ok, true);
    const express = require('express'); const dependency = express(); dependency.use(express.json());
    dependency.use(async (req, res) => {
      assert.match(req.get('authorization'), /^Bearer sk_(test|live)_disposablefake$/);
      providerCalls.push({ path: req.path, method: req.method, body: req.body });
      if (hang && req.method === 'POST') { req.on('close', () => {}); return; }
      if (req.path === '/transaction/initialize' || req.path === '/transaction/charge_authorization') {
        const value = { id: String(++serial), domain: 'test', status: req.path.includes('charge_authorization') && !automaticPending ? 'success' : 'pending', reference: req.body.reference, amount: Number(req.body.amount), currency: req.body.currency, customer: { email: req.body.email }, metadata: req.body.metadata, authorization: { reusable: true, authorization_code: 'AUTH_disposable' } };
        transactions.set(value.reference, value);
        res.json({ status: true, data: req.path.includes('initialize') ? { reference: value.reference, authorization_url: `https://checkout.paystack.com/${value.reference}` } : value }); return;
      }
      if (req.path.startsWith('/transaction/verify/')) { const value = transactions.get(req.path.split('/').at(-1)); res.status(value ? 200 : 404).json({ status: Boolean(value), data: value }); return; }
      res.status(501).json({ status: false });
    });
    providerServer = dependency.listen(0, '127.0.0.1'); await new Promise(resolve => providerServer.once('listening', resolve));
    process.env.PAYSTACK_API_BASE_URL = `http://127.0.0.1:${providerServer.address().port}`;
    owner = await identity('owner@billing.example.test'); member = await identity('member@billing.example.test'); operator = await identity('operator@billing.example.test');
    org = await organization('billing-alpha'); other = await organization('billing-beta');
    await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: member.user_id });
    const app = express(); app.use('/api/billing/webhooks', require('../routes/billingWebhook')); app.use(express.json());
    app.use('/api', require('../routes/billingRoutes')); app.use('/api', require('../routes/productRoutes')); app.use('/api/platform', require('../routes/platformRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes'));
    app.use('/api/staff', require('../routes/staffRoutes')); app.use('/api/projects', require('../routes/projectRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes')); app.use('/api/pm', require('../routes/pmRoutes'));
    app.get('/api/sign', require('../middleware/auth').authenticate, async (req, res) => { try { await require('../services/fileAccess').assertFileOwnership(req.query.name); res.json({ success: true }); } catch (error) { res.status(error.status || 500).json({ code: error.code }); } });
    server = require('node:http').createServer(app); io = new (require('socket.io').Server)(server); require('../utils/events').setRealtime(io); require('../utils/chatSocket').initializeChatSocket(io);
    server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    await execute(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', operator.email, '--reason', 'Disposable billing tests', '--apply'], { cwd: root });
    const enrollment = await request('/platform/mfa/enroll', {}, 'POST', operator, null);
    assert.equal((await request('/platform/mfa/confirm', { code: require('./support/platformAuthenticator')(enrollment.data.secret) }, 'POST', operator, null)).status, 200);
    const features = require('../services/billing/domain').defaultFeatures(); features['hr.projects'] = { enabled: true, included_units: 1, hard_limit: 3, unit_amount_minor: 100 }; features['hr.recruitment'] = { enabled: true, included_units: 1, hard_limit: 3, unit_amount_minor: 100 };
    template = { plan_key: 'professional', version: 1, name: 'Fixture Professional', currency: 'NGN', base_amount_minor: 100000, included_seats: 3, max_seats: 20, seat_amount_minor: 10000, trial_days: 14, grace_days: 7, features };
    const published = await request('/platform/billing/products/hr/plans', { ...template, reason: 'Disposable prices, never production defaults' }, 'POST', operator, null);
    assert.equal(published.status, 200, JSON.stringify(published)); plan = published.data.plan;
  });
  after(async () => {
    for (const socket of sockets) socket.disconnect();
    if (io) { await new Promise(resolve => io.close(resolve)); require('../utils/events').setRealtime(null); }
    else if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (providerServer) { providerServer.closeAllConnections(); await new Promise(resolve => providerServer.close(resolve)); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });
  test('public plans list only public, available plans with a fixed set of fields and need no sign-in', async () => {
    const response = await fetch(origin + '/api/public/billing/plans?product=hr'); const body = await response.json();
    assert.equal(response.status, 200); assert.match(response.headers.get('cache-control'), /public/);
    const listed = body.data.plans.find(row => row.plan_id === plan.plan_id);
    assert.ok(listed); assert.equal(listed.seat_amount_minor, 10000); assert.equal(listed.trial_days, 14);
    for (const row of body.data.plans) { assert.deepEqual(Object.keys(row).sort(), ['base_amount_minor', 'currency', 'features', 'included_seats', 'max_seats', 'name', 'plan_id', 'plan_key', 'product_key', 'seat_amount_minor', 'trial_days', 'version']); assert.notEqual(row.plan_key, 'legacy'); }
    const hidden = await m.BillingPlan.create({ ...template, product_key: 'hr', plan_key: 'hidden_fixture', visibility: 'internal' });
    assert.ok(!(await (await fetch(origin + '/api/public/billing/plans')).json()).data.plans.some(row => row.plan_id === hidden.plan_id));
    assert.deepEqual((await (await fetch(origin + '/api/public/billing/plans?product=crm')).json()).data.plans, []);
    assert.equal((await fetch(origin + '/api/public/billing/plans?product=nope')).status, 404);
  });
  test('billing administration is membership-scoped, works without HR, and activation grants five seats without assignments', async () => {
    assert.equal((await request(base(), undefined, 'GET', member)).status, 403);
    assert.equal((await request(base(), undefined, 'GET', operator)).status, 403);
    assert.equal((await request(base(), undefined, 'GET', owner, other.organization_id)).status, 400);
    const activated = await activate(org.organization_id); assert.equal(await m.ProductAssignment.count({ where: { organization_id: org.organization_id } }), 0);
    const current = await subscribed(); assert.equal(current.plan.plan_key, 'free'); assert.equal(current.seat_quantity, 5); assert.equal(current.seats_used, 0);
    assert.equal((await request('/staff/profile')).code, 'PRODUCT_ASSIGNMENT_REQUIRED');
    const role = activated.roles.find(row => row.role_key === 'super_admin'); const own = await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: owner.user_id } });
    assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${own.membership_id}`, { role_id: role.role_id }, 'PUT')).status, 200);
    assert.equal((await request('/staff/profile')).status, 200);
    assert.equal((await migration('apply')).ok, true); assert.equal((await subscribed()).plan.plan_key, 'free', 'later activations never become legacy on cutover rerun');
  });
  test('workspace catalog explains access without exposing billing details to ordinary members', async () => {
    const ownerView = await request(`/organizations/${org.organization_id}/products`);
    assert.equal(ownerView.status, 200); const hr = ownerView.data.products[0];
    assert.equal(hr.can_access, true); assert.equal(hr.access_role, 'Super Admin');
    assert.equal(hr.subscription.plan_name, 'HR Free'); assert.equal(hr.subscription.seats_used, 1);
    assert.equal(hr.subscription.seat_quantity, 5);
    assert.equal(JSON.stringify(ownerView.data).includes('encrypted_authorization'), false);
    const ordinary = await request(`/organizations/${org.organization_id}/products`, undefined, 'GET', member);
    assert.equal(ordinary.status, 200); assert.equal(ordinary.data.can_manage, false);
    assert.equal(ordinary.data.products[0].subscription, null);
    assert.equal(ordinary.data.products[0].access_reason, 'PRODUCT_ASSIGNMENT_REQUIRED');
    assert.ok(ordinary.data.products.slice(1).every(row => row.can_access === false && row.status === 'coming_soon'));
  });
  test('HR model surface excludes platform storage and checks the actual project association entitlement', async () => {
    const scoped = require('../services/hrModels');
    for (const key of ['GlobalUser', 'unwrap', 'scopedOptions', 'getInstanceTenant', 'Organization', 'OrganizationMembership', 'HRProfile', 'OrganizationProduct', 'ProductAssignment', 'BillingSubscription', 'AuthSession', 'PlatformRole']) assert.equal(scoped[key], undefined, key);
    assert.equal(scoped.User.unscoped(), scoped.User);
    assert.equal(scoped.User.getInitialModel, undefined);
    assert.equal(scoped.Project.name, m.Project.name);
    const through = Object.values(m.Project.associations).find(item => item.associationType === 'BelongsToMany').through.model;
    const registry = require('../modules/hr/features');
    assert.equal(registry.TABLE_FEATURES[through.tableName], 'hr.projects');
    const isolated = await organization('hr-project-feature-disabled'); const activated = await activate(isolated.organization_id);
    const membership = await m.OrganizationMembership.findOne({ where: { organization_id: isolated.organization_id, user_id: owner.user_id } });
    const role = activated.roles.find(item => item.role_key === 'super_admin');
    assert.equal((await request(`/organizations/${isolated.organization_id}/products/hr/assignments/${membership.membership_id}`, { role_id: role.role_id }, 'PUT', owner, isolated.organization_id)).status, 200);
    const context = await require('../services/tenantContext').resolveTenantContext({ userId: owner.user_id, organizationId: isolated.organization_id });
    const repository = require('../services/tenantRepository').tenantRepository(through, context);
    assert.deepEqual(await repository.findAll(), []);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: isolated.organization_id } });
    const features = structuredClone(template.features); features['hr.projects'] = { enabled: false, included_units: null, hard_limit: null, unit_amount_minor: 0 };
    const published = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'no_projects', version: 1, features, reason: 'Isolated HR join-table feature regression' }, 'POST', operator, null);
    assert.equal(published.status, 200, JSON.stringify(published));
    await row.update({ plan_id: published.data.plan.plan_id });
    await assert.rejects(repository.findAll(), error => error.code === 'FEATURE_NOT_ENTITLED');
    assert.equal(await through.count({ where: { organization_id: isolated.organization_id } }), 0);
  });
  test('organization settings and membership-only invitations work without an HR profile and reject tenant conflicts', async () => {
    const isolated = await organization('workspace-settings');
    const path = `/organizations/${isolated.organization_id}`;
    assert.equal(await m.HRProfile.count({ where: { organization_id: isolated.organization_id } }), 0);
    const viewed = await request(path, undefined, 'GET', owner, isolated.organization_id);
    assert.equal(viewed.status, 200); assert.equal(viewed.data.can_manage, true);
    const changed = await request(path, { name: 'Updated workspace' }, 'PATCH', owner, isolated.organization_id);
    assert.equal(changed.status, 200); assert.equal(changed.data.organization.name, 'Updated workspace');
    assert.equal((await request(path, { name: 'Wrong header' }, 'PATCH', owner, org.organization_id)).status, 400);
    assert.equal((await request(path, { name: 'Wrong body', organization_id: org.organization_id }, 'PATCH', owner, isolated.organization_id)).status, 400);
    assert.equal((await request(path, { name: 'No membership' }, 'PATCH', member, isolated.organization_id)).status, 403);
    assert.equal((await request(`/organizations/${org.organization_id}`, { name: 'Ordinary member' }, 'PATCH', member)).status, 403);
    assert.equal((await request(path + '/members', undefined, 'GET', owner, isolated.organization_id)).data.members.length, 1);
    const invited = await request(path + '/invitations', { email: 'workspace-invite@example.test', membership_role: 'member', hr_access_requested: false }, 'POST', owner, isolated.organization_id);
    assert.equal(invited.status, 201, JSON.stringify(invited));
    assert.equal(invited.data.invitation.hr_access_requested, false); assert.equal(invited.data.invitation.role_id, null);
    assert.equal(invited.data.invitation.token, undefined); assert.equal(invited.data.invitation.token_hash, undefined);
    assert.equal(invitationMessages.length, 1);
    assert.equal(await m.HRProfile.count({ where: { organization_id: isolated.organization_id } }), 0);
    assert.equal(await m.OrganizationProduct.count({ where: { organization_id: isolated.organization_id } }), 0);
    assert.equal((await request(path + '/leave', {}, 'POST', owner, isolated.organization_id)).code, 'LAST_OWNER_REQUIRED');
    assert.equal((await m.AuditLog.findOne({ where: { organization_id: isolated.organization_id, action: 'organization.settings_updated' } })).actor_user_id, owner.user_id);
  });
  test('plan versions are immutable and catalog management requires live platform authority and MFA', async () => {
    assert.equal((await request('/platform/billing/products/hr/plans', { ...template, reason: 'forgery' })).status, 403);
    assert.equal((await request('/platform/billing/products/hr/plans', { ...template, reason: 'duplicate' }, 'POST', operator, null)).status, 409);
    // Earlier tests put HR Free in use, so the database refuses new terms for it.
    await assert.rejects(planChange(), /immutable|version/i);
    function planChange() { return m.BillingPlan.update({ base_amount_minor: 7 }, { where: { plan_id: require('../services/billing/domain').FREE_PLAN_ID } }); }
    const invalid = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'invalid', version: 1, features: { ...template.features, fake: { enabled: true } }, reason: 'Unsupported feature' }, 'POST', operator, null);
    assert.equal(invalid.status, 400);
    assert.equal((await request(`/platform/organizations/${org.organization_id}/billing`, undefined, 'GET', operator, null)).status, 200);
  });
  test('an unused plan version can be corrected or deleted; a used one can only be renamed or retired', async () => {
    const d = require('../services/billing/domain'), path = id => `/platform/billing/plans/${id}`;
    const draft = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'draft', version: 1, name: 'Draft plan', reason: 'Draft for edits' }, 'POST', operator, null);
    assert.equal(draft.status, 200, JSON.stringify(draft)); const draftId = draft.data.plan.plan_id;
    const catalog = (await request('/platform/billing/plans', undefined, 'GET', operator, null)).data.plans;
    assert.equal(catalog.find(row => row.plan_id === draftId).in_use, false);
    assert.equal(catalog.find(row => row.plan_id === d.FREE_PLAN_ID).in_use, true);
    assert.equal((await request(path(draftId), { name: 'Forged', reason: 'No authority' }, 'PUT')).status, 403);
    assert.equal((await request(path(draftId), { name: 'No reason' }, 'PUT', operator, null)).code, 'AUDIT_REASON_REQUIRED');
    // Never used: every term can change, and the audit names what changed.
    const corrected = await request(path(draftId), { name: 'Draft Plus', base_amount_minor: 250000, max_seats: 30, reason: 'Fix a typo in the price' }, 'PUT', operator, null);
    assert.equal(corrected.status, 200, JSON.stringify(corrected));
    assert.deepEqual([corrected.data.plan.name, corrected.data.plan.base_amount_minor, corrected.data.plan.max_seats, corrected.data.plan.version], ['Draft Plus', 250000, 30, 1]);
    const audit = await m.IdentityAuditLog.findOne({ where: { action: 'platform.billing.plan_edited', target_id: draftId } });
    assert.deepEqual(audit.changes.changed.sort(), ['base_amount_minor', 'max_seats', 'name']); assert.equal(audit.changes.reason, 'Fix a typo in the price');
    assert.equal((await request(path(draftId), { name: 'Draft Plus', features: { ...template.features }, reason: 'Same again' }, 'PUT', operator, null)).code, 'BILLING_PLAN_UNCHANGED');
    assert.equal((await request(path(draftId), { currency: 'USD', reason: 'Bad currency' }, 'PUT', operator, null)).status, 400);
    assert.equal((await request(path(d.LEGACY_PLAN_ID), { name: 'Hidden', reason: 'Internal plan' }, 'PUT', operator, null)).code, 'BILLING_PLAN_UNAVAILABLE');
    // In use: only the name changes; deleting is refused by the API and by the database.
    const free = await m.BillingPlan.findByPk(d.FREE_PLAN_ID), freeName = free.name;
    const priced = await request(path(free.plan_id), { trial_days: 30, reason: 'Longer trial' }, 'PUT', operator, null);
    assert.deepEqual([priced.status, priced.code], [409, 'BILLING_PLAN_IN_USE']);
    const renamed = await request(path(free.plan_id), { name: 'HR Starter', reason: 'Clearer name' }, 'PUT', operator, null);
    assert.equal(renamed.status, 200, JSON.stringify(renamed)); assert.equal(renamed.data.plan.in_use, true);
    assert.equal((await request(path(free.plan_id), { name: freeName, reason: 'Restore the name' }, 'PUT', operator, null)).status, 200);
    assert.deepEqual([(await request(path(free.plan_id), { reason: 'Remove' }, 'DELETE', operator, null)).code], ['BILLING_PLAN_IN_USE']);
    await assert.rejects(m.BillingPlan.destroy({ where: { plan_id: free.plan_id } }), /retained/i);
    await assert.rejects(m.BillingPlan.update({ version: 9 }, { where: { plan_id: draftId } }), /identity/i);
    // The last available free version cannot be deleted, even when unused.
    const spare = await request('/platform/billing/products/hr/plans', { ...terms(catalog.find(row => row.plan_id === d.FREE_PLAN_ID)), version: (await m.BillingPlan.max('version', { where: { product_key: 'hr', plan_key: 'free' } })) + 1, reason: 'Spare free version' }, 'POST', operator, null);
    assert.equal(spare.status, 200, JSON.stringify(spare));
    await m.BillingPlan.update({ available: false }, { where: { plan_id: free.plan_id } });
    try { assert.equal((await request(path(spare.data.plan.plan_id), { reason: 'Remove the only free plan' }, 'DELETE', operator, null)).code, 'BILLING_FREE_PLAN_REQUIRED'); }
    finally { await m.BillingPlan.update({ available: true }, { where: { plan_id: free.plan_id } }); }
    for (const id of [spare.data.plan.plan_id, draftId]) {
      const removed = await request(path(id), { reason: 'Never used' }, 'DELETE', operator, null);
      assert.equal(removed.status, 200, JSON.stringify(removed)); assert.equal(await m.BillingPlan.findByPk(id), null);
    }
    assert.ok(await m.IdentityAuditLog.findOne({ where: { action: 'platform.billing.plan_deleted', target_id: draftId } }));
    function terms(row) { const { plan_id: ignored, product_key: skip, visibility, available, in_use, moving_here, created_at, updated_at, ...values } = row; return values; }
  });
  test('concurrent assignments and membership restoration obey purchased and pending seat capacity', async () => {
    const access = (await request(`/organizations/${org.organization_id}/products/hr/access`)).data;
    const staff = access.roles.find(row => row.role_key === 'staff'); const members = [];
    for (let i = 0; i < 6; i++) { const user = await identity(`seat-${i}@billing.example.test`); members.push(await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id })); }
    const responses = await Promise.all(members.map(row => request(`/organizations/${org.organization_id}/products/hr/assignments/${row.membership_id}`, { role_id: staff.role_id }, 'PUT')));
    assert.equal(responses.filter(row => row.status === 200).length, 4); assert.equal(responses.filter(row => row.code === 'SUBSCRIPTION_SEAT_LIMIT').length, 2);
    const first = members[responses.findIndex(row => row.status === 200)], unused = members[responses.findIndex(row => row.status !== 200)];
    assert.equal((await request(`/organizations/${org.organization_id}/members/${first.membership_id}`, { status: 'suspended' }, 'PATCH')).status, 200);
    assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${unused.membership_id}`, { role_id: staff.role_id }, 'PUT')).status, 200);
    assert.equal((await request(`/organizations/${org.organization_id}/members/${first.membership_id}`, { status: 'active' }, 'PATCH')).code, 'SUBSCRIPTION_SEAT_LIMIT');
  });
  test('explicit one-time trials end without a scheduler or payment and fall back to HR Free when everyone fits', async () => {
    await activate(other.organization_id);
    assert.equal((await request('/billing/account', undefined, 'GET', owner, null)).data.trial_used, false);
    assert.equal((await request(base(other.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', owner, other.organization_id)).status, 200);
    assert.deepEqual((await request('/billing/account', undefined, 'GET', owner, null)).data, { trial_used: true });
    assert.equal((await request('/billing/account', undefined, 'GET', null, null)).status, 401);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: other.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 15 * 86400000), trial_end: new Date(Date.now() - 1000), period_end: new Date(Date.now() - 1000) });
    const ended = await subscribed(other.organization_id); assert.equal(ended.status, 'active'); assert.equal(ended.plan.plan_key, 'free'); assert.equal(ended.can_access, true); assert.equal(ended.trial_end, null); assert.equal(ended.auto_renew, false);
    assert.equal(await m.BillingHistory.count({ where: { organization_id: other.organization_id, action: 'trial.ended' } }), 1);
    assert.equal((await request(base(other.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', owner, other.organization_id)).status, 409);
  });
  test('checkout and callbacks grant no access until server verification; duplicate signed webhooks settle exactly once', async () => {
    const payment = await checkout(other.organization_id, true);
    const before = await subscribed(other.organization_id); assert.equal(before.plan.plan_key, 'free');
    const invoice = await m.BillingInvoice.findByPk(payment.invoice_id); assert.equal(Number(invoice.amount_minor), 120000); assert.equal(invoice.lines[1].quantity, 2);
    assert.equal((await request(base() + '/payments/' + payment.reference + '/verify', {})).status, 404, 'another organization cannot verify this reference');
    assert.equal((await webhook(payment.reference, value => { value.status = 'success'; value.amount = 1; })).status, 503);
    assert.equal((await subscribed(other.organization_id)).plan.plan_key, 'free', 'a mismatched payment grants nothing');
    const settled = await webhook(payment.reference, value => { value.amount = 120000; }); assert.equal(settled.status, 200, JSON.stringify(settled));
    assert.equal((await webhook(payment.reference)).status, 200);
    const active = await subscribed(other.organization_id); assert.equal(active.plan.plan_id, plan.plan_id); assert.equal(active.auto_renew, true); assert.equal(active.seats_used, 0);
    assert.equal(active.payment_mode, 'test', 'a sandbox-paid term is labelled as test');
    assert.equal((await m.BillingPayment.findOne({ where: { reference: payment.reference } })).mode, 'test');
    const listing = (await request(base(other.organization_id), undefined, 'GET', owner, other.organization_id)).data;
    assert.equal(listing.payments.find(row => row.reference === payment.reference).mode, 'test'); assert.equal(listing.invoices.find(row => row.invoice_id === payment.invoice_id).mode, 'test');
    assert.equal(await m.BillingHistory.count({ where: { organization_id: other.organization_id, action: 'payment.settled' } }), 1);
    const method = await m.BillingPaymentMethod.findOne({ where: { organization_id: other.organization_id } }); assert.ok(method); assert.equal(method.encrypted_authorization.includes('AUTH_disposable'), false);
    assert.equal(JSON.stringify((await request(base(other.organization_id), undefined, 'GET', owner, other.organization_id)).data).includes('AUTH_disposable'), false);
    assert.equal((await fetch(origin + '/api/billing/webhooks/paystack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': '0'.repeat(128) }, body: '{}' })).status, 401);
  });
  test('actual HR creation transactions enforce concurrent quotas and retain historical overage prices', async () => {
    const payment = await checkout(org.organization_id); assert.equal((await webhook(payment.reference, value => { value.status = 'success'; })).status, 200);
    const subscription = await m.BillingSubscription.findOne({ where: { organization_id: org.organization_id } });
    await subscription.update({ period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() + 86400000) });
    const created = await Promise.all(Array.from({ length: 4 }, (_, index) => request('/projects', { title: `Metered ${index}` })));
    assert.equal(created.filter(row => row.status === 201).length, 3, JSON.stringify(created));
    assert.equal(created.filter(row => row.code === 'SUBSCRIPTION_USAGE_LIMIT').length, 1);
    assert.equal(await m.Project.count({ where: { organization_id: org.organization_id } }), 3, 'quota failure rolls back the resource');
    assert.equal(await m.BillingUsageEvent.count({ where: { organization_id: org.organization_id, feature_key: 'hr.projects' } }), 3);
    const access = (await request(`/organizations/${org.organization_id}/products/hr/access`)).data;
    const admin = access.roles.find(row => row.role_key === 'super_admin');
    assert.equal((await request(`/organizations/${org.organization_id}/products/hr/roles/${admin.role_id}`, { permission_keys: [...admin.permission_keys, 'hr.project_manager'] }, 'PATCH')).status, 200);
    const job = { title: 'Metered job', company: 'Fixture', location: 'Remote', description: 'Fixture role', employment_type: 'full-time', openings: 1, experience_level: 'entry', skills_required: ['Testing'], requirements: ['Experience'], responsibilities: ['Testing'] };
    const jobs = await Promise.all(Array.from({ length: 4 }, () => request('/pm/jobs', job)));
    assert.equal(jobs.filter(row => row.status === 201).length, 3, JSON.stringify(jobs)); assert.equal(jobs.filter(row => row.code === 'SUBSCRIPTION_USAGE_LIMIT').length, 1);
    assert.equal(await m.Job.count({ where: { organization_id: org.organization_id } }), 3);
    await subscription.update({ period_end: new Date(Date.now() - 1000) });
    const due = await subscribed(); assert.equal(due.status, 'past_due'); assert.equal(due.can_access, true);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: org.organization_id, purpose: 'renewal' } });
    assert.equal(Number(invoice.amount_minor), 120400); assert.equal(invoice.lines.filter(line => line.kind === 'usage').length, 2);
    assert.equal(invoice.lines.find(line => line.kind === 'usage').unit_amount_minor, 100);
    const second = await request(`/platform/billing/products/hr/plans`, { ...template, version: 2, base_amount_minor: 990000, reason: 'Changed prices apply only to selected versions' }, 'POST', operator, null); assert.equal(second.status, 200);
    assert.equal(Number((await invoice.reload()).amount_minor), 120400); assert.equal((await subscribed()).plan.plan_id, plan.plan_id);
    await assert.rejects(invoice.update({ amount_minor: 1 }), /immutable/i);
    const restored = await request(base() + '/invoices/' + invoice.invoice_id + '/payments', { provider_key: 'paystack', auto_renew: false }); assert.equal(restored.status, 200);
    assert.equal((await webhook(restored.data.reference, value => { value.status = 'success'; })).status, 200);
    assert.equal((await subscribed()).status, 'active');
  });
  test('scheduled lower seat capacity constrains assignment restoration until explicitly cleared', async () => {
    assert.equal((await request(base() + '/products/hr/changes', { plan_id: plan.plan_id, seats: 4 })).code, 'SUBSCRIPTION_SEAT_LIMIT');
    const assignments = await m.ProductAssignment.findAll({ where: { organization_id: org.organization_id, status: 'active' } });
    const activeMembers = new Set((await m.OrganizationMembership.findAll({ where: { organization_id: org.organization_id, status: 'active' } })).map(row => row.membership_id));
    const ordinary = assignments.filter(row => row.user_id !== owner.user_id && activeMembers.has(row.membership_id));
    for (const row of ordinary.slice(0, 2)) assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${row.membership_id}`, { role_id: row.role_id, status: 'revoked' }, 'PUT')).status, 200);
    assert.equal((await request(base() + '/products/hr/changes', { plan_id: plan.plan_id, seats: 3 })).status, 200);
    const row = ordinary[0];
    assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${row.membership_id}`, { role_id: row.role_id, status: 'active' }, 'PUT')).code, 'SUBSCRIPTION_SEAT_LIMIT');
    assert.equal((await request(base() + '/products/hr/changes', { clear: true })).status, 200);
    assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${row.membership_id}`, { role_id: row.role_id, status: 'active' }, 'PUT')).status, 200);
  });
  test('concurrent renewal runners charge a consented reusable method once at the retained plan price', async () => {
    const row = await m.BillingSubscription.findOne({ where: { organization_id: other.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() - 1000), last_billing_check_at: null });
    const run = () => execute(process.execPath, ['scripts/run-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const charges = providerCalls.filter(call => call.path.includes('charge_authorization')).length;
    await Promise.all([run(), run()]);
    const calls = providerCalls.filter(call => call.path.includes('charge_authorization')); assert.equal(calls.length, charges + 1); assert.equal(calls.at(-1).body.amount, '120000');
    const active = await subscribed(other.organization_id); assert.equal(active.status, 'active'); assert.equal(active.plan.version, 1); assert.ok(+new Date(active.period_end) > Date.now());
    assert.equal(await m.BillingInvoice.count({ where: { organization_id: other.organization_id, purpose: 'renewal' } }), 1);
    assert.equal(JSON.stringify(await m.IdentityAuditLog.findAll()).includes('AUTH_disposable'), false);
  });
  test('expiry and feature entitlements stop HTTP, file, socket and public recruitment access while retaining billing', async () => {
    const { once } = require('node:events');
    const socket = require('socket.io-client').io(origin, { auth: { token: owner.token, organization_id: org.organization_id }, transports: ['websocket'], reconnection: false, forceNew: true }); sockets.push(socket); await once(socket, 'connect');
    await m.StoredFile.create({ organization_id: org.organization_id, owner_user_id: owner.user_id, object_name: 'owned-resume.pdf', purpose: 'resumes' });
    assert.equal((await request('/sign?name=owned-resume.pdf')).status, 200);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: org.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 20 * 86400000), period_end: new Date(Date.now() - 8 * 86400000), auto_renew: false });
    assert.equal((await request('/staff/profile')).code, 'SUBSCRIPTION_UNAVAILABLE'); assert.equal((await request('/sign?name=owned-resume.pdf')).status, 403);
    const acknowledgement = await new Promise(resolve => socket.emit('get_online_users', {}, resolve)); assert.equal(acknowledgement.code, 'SUBSCRIPTION_UNAVAILABLE');
    assert.equal((await request('/jobs?organization_slug=billing-alpha', undefined, 'GET', null, null)).status, 404);
    assert.equal((await request(base())).status, 200);
    const restricted = await organization('restricted-features'), features = structuredClone(template.features); features['hr.recruitment'].enabled = false;
    const published = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'restricted', version: 1, features, reason: 'Restricted disposable feature fixture' }, 'POST', operator, null); assert.equal(published.status, 200);
    const restrictedOwner = await manager(restricted.organization_id);
    assert.equal((await request(base(restricted.organization_id) + '/products/hr/trial', { plan_id: published.data.plan.plan_id, seats: 5 }, 'POST', restrictedOwner, restricted.organization_id)).status, 200);
    const access = (await request(`/organizations/${restricted.organization_id}/products/hr/access`, undefined, 'GET', owner, restricted.organization_id)).data;
    const own = access.members.find(member => member.user_id === owner.user_id), admin = access.roles.find(role => role.role_key === 'super_admin');
    assert.equal((await request(`/organizations/${restricted.organization_id}/products/hr/assignments/${own.membership_id}`, { role_id: admin.role_id }, 'PUT', owner, restricted.organization_id)).status, 200);
    assert.equal((await request('/jobs/00000000-0000-4000-8000-000000000001/applicants', undefined, 'GET', owner, restricted.organization_id)).code, 'FEATURE_NOT_ENTITLED');
    assert.equal((await request('/jobs?organization_slug=restricted-features', undefined, 'GET', null, null)).status, 404);
    await m.StoredFile.create({ organization_id: restricted.organization_id, owner_user_id: owner.user_id, object_name: 'restricted-resume.pdf', purpose: 'resumes' });
    assert.equal((await request('/sign?name=restricted-resume.pdf', undefined, 'GET', owner, restricted.organization_id)).code, 'FEATURE_NOT_ENTITLED');
  });
  test('platform suspension cannot be bypassed by starting a trial', async () => {
    const isolated = await organization('suspended-trial'); await activate(isolated.organization_id); const trialist = await manager(isolated.organization_id);
    const path = `/platform/organizations/${isolated.organization_id}/billing/products/hr`;
    assert.equal((await request(path, { status: 'suspended', reason: 'Disposable suspension regression' }, 'PUT', operator, null)).status, 200);
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, isolated.organization_id)).code, 'SUBSCRIPTION_UNAVAILABLE');
    assert.equal((await subscribed(isolated.organization_id)).can_access, false);
    assert.equal((await request(path, { status: 'active', reason: 'Explicit operator resume' }, 'PUT', operator, null)).status, 200);
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, isolated.organization_id)).status, 200);
  });
  test('late manual and automatic settlements preserve a newer renewal opt-out', async () => {
    const isolated = await organization('revoked-consent'); await activate(isolated.organization_id);
    const first = await checkout(isolated.organization_id, true);
    const preference = value => request(base(isolated.organization_id) + '/products/hr/renewal-preference', { auto_renew: value }, 'POST', owner, isolated.organization_id);
    assert.equal((await preference(false)).status, 200);
    assert.equal((await webhook(first.reference, value => { value.status = 'success'; })).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).auto_renew, false);
    assert.equal((await preference(true)).status, 200);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: isolated.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() - 1000) });
    await subscribed(isolated.organization_id);
    const due = await m.BillingInvoice.findOne({ where: { subscription_id: row.subscription_id, purpose: 'renewal' } });
    automaticPending = true;
    const pending = await require('../services/billing/payments').automatic(due); automaticPending = false;
    assert.equal(pending.status, 'pending'); assert.equal((await preference(false)).status, 200);
    assert.equal((await webhook(pending.reference, value => { value.status = 'success'; })).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).auto_renew, false);
  });
  test('pending initial checkout remains unique across cancellation requests and concurrency', async () => {
    const isolated = await organization('pending-initial'); await activate(isolated.organization_id);
    const first = await checkout(isolated.organization_id);
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/cancellation', { cancel: false }, 'POST', owner, isolated.organization_id)).code, 'BILLING_PAYMENT_PENDING');
    const calls = providerCalls.filter(call => call.path === '/transaction/initialize').length;
    const retries = await Promise.all([checkout(isolated.organization_id), checkout(isolated.organization_id)]);
    assert.ok(retries.every(row => row.reference === first.reference));
    assert.equal(providerCalls.filter(call => call.path === '/transaction/initialize').length, calls);
    assert.equal(await m.BillingInvoice.count({ where: { organization_id: isolated.organization_id, purpose: 'initial', status: 'open' } }), 1);
  });
  test('late cancellation replaces unpaid renewal with final usage once and permits returning to free', async () => {
    const isolated = await organization('cancel-usage'); await activate(isolated.organization_id);
    const first = await checkout(isolated.organization_id); await webhook(first.reference, value => { value.status = 'success'; });
    const row = await m.BillingSubscription.findOne({ where: { organization_id: isolated.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() - 1000) });
    for (let index = 0; index < 3; index++) await m.BillingUsageEvent.create({ organization_id: isolated.organization_id, product_key: 'hr', subscription_id: row.subscription_id, feature_key: 'hr.projects', resource_id: randomUUID(), quantity: 1, period_start: row.period_start, period_end: row.period_end });
    await subscribed(isolated.organization_id);
    const renewal = await m.BillingInvoice.findOne({ where: { subscription_id: row.subscription_id, purpose: 'renewal' } });
    assert.equal(Number(renewal.amount_minor), 120200);
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/cancellation', { cancel: true }, 'POST', owner, isolated.organization_id)).status, 200);
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/cancellation', { cancel: false }, 'POST', owner, isolated.organization_id)).code, 'BILLING_CANCELLATION_EFFECTIVE', 'undo cannot race due cancellation before the next billing read');
    assert.equal((await subscribed(isolated.organization_id)).status, 'canceled');
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/cancellation', { cancel: false }, 'POST', owner, isolated.organization_id)).code, 'BILLING_CANCELLATION_EFFECTIVE');
    assert.equal((await renewal.reload()).status, 'void');
    const finalUsage = await m.BillingInvoice.findAll({ where: { subscription_id: row.subscription_id, purpose: 'usage', status: 'open' } });
    assert.equal(finalUsage.length, 1); assert.equal(Number(finalUsage[0].amount_minor), 200);
    assert.equal((await request(base(isolated.organization_id) + '/invoices/' + renewal.invoice_id + '/payments', { provider_key: 'paystack', auto_renew: false }, 'POST', owner, isolated.organization_id)).code, 'BILLING_INVOICE_NOT_OPEN');
    const free = require('../services/billing/domain').FREE_PLAN_ID;
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/changes', { plan_id: free, seats: 5 }, 'POST', owner, isolated.organization_id)).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).can_access, true);
    const pay = await request(base(isolated.organization_id) + '/invoices/' + finalUsage[0].invoice_id + '/payments', { provider_key: 'paystack', auto_renew: false }, 'POST', owner, isolated.organization_id);
    assert.equal(pay.status, 200); assert.equal((await webhook(pay.data.reference, value => { value.status = 'success'; })).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).plan.plan_key, 'free');
  });
  test('a verified new paid term clears the old cancellation and honors fresh renewal consent', async () => {
    const isolated = await organization('canceled-new-term'); await activate(isolated.organization_id);
    const first = await checkout(isolated.organization_id); await webhook(first.reference, value => { value.status = 'success'; });
    const row = await m.BillingSubscription.findOne({ where: { organization_id: isolated.organization_id } });
    await row.update({ period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() - 1000) });
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/cancellation', { cancel: true }, 'POST', owner, isolated.organization_id)).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).status, 'canceled');
    const next = await checkout(isolated.organization_id, true); await webhook(next.reference, value => { value.status = 'success'; });
    const active = await subscribed(isolated.organization_id);
    assert.equal(active.status, 'active'); assert.equal(active.cancel_at_period_end, false); assert.equal(active.auto_renew, true);
    assert.ok(+new Date(active.period_end) > Date.now());
  });
  test('free plan reselection preserves the billing anchor and exhausted resource quota', async () => {
    const features = structuredClone(template.features); for (const value of Object.values(features)) value.unit_amount_minor = 0; features['hr.projects'] = { enabled: true, included_units: 1, hard_limit: 1, unit_amount_minor: 0 };
    const free = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'free', version: 2, name: 'Finite free fixture', base_amount_minor: 0, seat_amount_minor: 0, included_seats: 5, max_seats: 5, features, reason: 'Disposable finite free quota regression' }, 'POST', operator, null);
    assert.equal(free.status, 200);
    const isolated = await organization('free-quota'); const activated = await activate(isolated.organization_id);
    const own = await m.OrganizationMembership.findOne({ where: { organization_id: isolated.organization_id, user_id: owner.user_id } });
    const admin = activated.roles.find(role => role.role_key === 'super_admin');
    assert.equal((await request(`/organizations/${isolated.organization_id}/products/hr/assignments/${own.membership_id}`, { role_id: admin.role_id }, 'PUT', owner, isolated.organization_id)).status, 200);
    assert.equal((await request('/projects', { title: 'Allowed free project' }, 'POST', owner, isolated.organization_id)).status, 201);
    const anchor = (await subscribed(isolated.organization_id)).period_start;
    assert.equal((await request(base(isolated.organization_id) + '/products/hr/changes', { plan_id: free.data.plan.plan_id, seats: 5 }, 'POST', owner, isolated.organization_id)).status, 200);
    assert.equal((await subscribed(isolated.organization_id)).period_start, anchor);
    assert.equal((await request('/projects', { title: 'Rejected free project' }, 'POST', owner, isolated.organization_id)).code, 'SUBSCRIPTION_USAGE_LIMIT');
  });
  test('modern webhook signatures require raw-body integrity and a fresh timestamp', async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_disposable';
    const raw = '{ "event": "unknown.event", "data": {} }';
    const send = async (stamp, value = raw) => fetch(origin + '/api/billing/webhooks/paystack', { method: 'POST', headers: { 'content-type': 'application/json', 'paystack-signature': `t=${stamp},v1=whk_fixture:${createHmac('sha512', process.env.PAYSTACK_WEBHOOK_SECRET).update(`${stamp}.`).update(raw).digest('hex')}` }, body: value });
    const now = Math.floor(Date.now() / 1000); assert.equal((await send(now)).status, 200); assert.equal((await send(now - 301)).status, 401); assert.equal((await send(now, JSON.stringify(JSON.parse(raw)))).status, 401);
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
  });
  test('ambiguous initialization never sends a second initialization or charge for the same invoice', async () => {
    const isolated = await organization('billing-timeout'); await activate(isolated.organization_id); hang = true; process.env.PAYSTACK_TEST_TIMEOUT_MS = '100';
    const failed = await request(base(isolated.organization_id) + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key: 'paystack', auto_renew: false }, 'POST', owner, isolated.organization_id); hang = false;
    assert.equal(failed.status, 502);
    const count = providerCalls.filter(call => call.path === '/transaction/initialize').length;
    const resumed = await checkout(isolated.organization_id); assert.equal(resumed.status, 'unknown');
    assert.equal(providerCalls.filter(call => call.path === '/transaction/initialize').length, count);
    assert.equal((await subscribed(isolated.organization_id)).plan.plan_key, 'free');
  });
  test('platform switches Flutterwave and FairsurePay; each settles only through its verified processor record', async () => {
    const flutterwave = new Map(), fairsure = new Map(); let flutterwaveId = 9000;
    const express = require('express'); const fake = express(); fake.use(express.json());
    fake.use((req, res) => {
      if (req.path.startsWith('/v3/')) {
        assert.equal(req.get('authorization'), 'Bearer FLWSECK_TEST-disposablefake-X');
        if (req.path === '/v3/payments') { flutterwave.set(req.body.tx_ref, { id: ++flutterwaveId, tx_ref: req.body.tx_ref, status: 'pending', amount: Number(req.body.amount), currency: req.body.currency, customer: { email: req.body.customer.email }, card: { token: 'flw-t1nf-disposable' } }); res.json({ status: 'success', data: { link: `https://checkout.flutterwave.com/v3/hosted/pay/${req.body.tx_ref}` } }); return; }
        const match = req.path.match(/^\/v3\/transactions\/(\d+)\/verify$/); const value = match && [...flutterwave.values()].find(row => String(row.id) === match[1]);
        res.status(value ? 200 : 404).json({ status: value ? 'success' : 'error', data: value || null }); return;
      }
      if (req.path.startsWith('/api/v1/transactions/')) { assert.equal(req.get('authorization'), 'Bearer test_disposablefake'); const value = fairsure.get(decodeURIComponent(req.path.split('/').at(-1))); res.status(value ? 200 : 404).json({ status: Boolean(value), data: value || null }); return; }
      res.status(501).json({ status: false });
    });
    const fakeServer = fake.listen(0, '127.0.0.1'); await new Promise(resolve => fakeServer.once('listening', resolve));
    const fakeBase = `http://127.0.0.1:${fakeServer.address().port}`;
    try {
      const listed = await request('/platform/billing/providers', undefined, 'GET', operator, null); assert.equal(listed.status, 200, JSON.stringify(listed));
      assert.deepEqual(listed.data.providers.map(row => [row.provider_key, row.enabled, row.configuration]), [['paystack', true, 'configured'], ['flutterwave', false, 'missing'], ['fairsure', false, 'missing']]);
      const target = await organization('billing-providers'); await activate(target.organization_id);
      const orgBase = base(target.organization_id); const pay = (provider_key, auto_renew = false) => request(orgBase + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key, auto_renew }, 'POST', owner, target.organization_id);
      assert.deepEqual((await request(orgBase, undefined, 'GET', owner, target.organization_id)).data.providers.map(row => row.provider_key), ['paystack']);
      assert.equal((await pay('flutterwave')).code, 'PAYMENT_PROVIDER_DISABLED');
      assert.equal((await pay('stripe')).code, 'PAYMENT_PROVIDER_UNSUPPORTED');
      Object.assign(process.env, { FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-disposablefake-X', FLUTTERWAVE_WEBHOOK_SECRET_HASH: 'disposable-flutterwave-hash', FLUTTERWAVE_API_BASE_URL: fakeBase, FAIRSURE_PUBLIC_KEY: 'TEST_disposablefake', FAIRSURE_PRIVATE_KEY: 'test_disposablefake', FAIRSURE_API_BASE_URL: fakeBase });
      const toggle = (key, body, actor = operator) => request(`/platform/billing/providers/${key}`, body, 'PATCH', actor, null);
      assert.equal((await toggle('flutterwave', { enabled: true })).code, 'AUDIT_REASON_REQUIRED');
      assert.equal((await toggle('flutterwave', { enabled: true, reason: 'Owner request' }, owner)).status, 403);
      const enabled = await toggle('flutterwave', { enabled: true, reason: 'Sandbox keys added' }); assert.equal(enabled.status, 200, JSON.stringify(enabled));
      assert.deepEqual([enabled.data.provider.enabled, enabled.data.provider.configuration, enabled.data.provider.mode], [true, 'configured', 'test']);
      assert.equal(await m.IdentityAuditLog.count({ where: { action: 'platform.billing.provider_updated' } }), 1);
      assert.equal((await toggle('fairsure', { enabled: true, reason: 'Sandbox keys added' })).status, 200);
      assert.deepEqual((await request(orgBase, undefined, 'GET', owner, target.organization_id)).data.providers.map(row => [row.provider_key, row.automatic_renewal_available]), [['paystack', true], ['flutterwave', true], ['fairsure', false]]);

      assert.equal((await pay('fairsure', true)).code, 'PAYMENT_PROVIDER_NO_RECURRING', 'FairsurePay renewals are manual');
      const started = await pay('flutterwave', true); assert.equal(started.status, 200, JSON.stringify(started));
      assert.match(started.data.checkout_url, /^https:\/\/checkout\.flutterwave\.com\//);
      const charge = flutterwave.get(started.data.reference); assert.equal(charge.amount, 1200, 'naira at the processor boundary');
      const flutterwaveHook = (body, hash = 'disposable-flutterwave-hash') => fetch(origin + '/api/billing/webhooks/flutterwave', { method: 'POST', headers: { 'content-type': 'application/json', 'verif-hash': hash }, body: JSON.stringify(body) });
      assert.equal((await flutterwaveHook({ event: 'charge.completed', data: { id: charge.id, tx_ref: charge.tx_ref } }, 'wrong-hash-of-same-size-xx')).status, 401);
      assert.equal((await disable('flutterwave')).status, 200, 'disabling stops new checkouts only');
      assert.equal((await pay('flutterwave')).code, 'PAYMENT_PROVIDER_DISABLED');
      charge.status = 'successful'; charge.amount = 1;
      assert.equal((await flutterwaveHook({ event: 'charge.completed', data: { id: charge.id, tx_ref: charge.tx_ref } })).status, 503, 'a forged amount never settles');
      assert.equal((await subscribed(target.organization_id)).plan.plan_key, 'free');
      charge.amount = 1200;
      assert.equal((await flutterwaveHook({ event: 'charge.completed', data: { id: charge.id, tx_ref: charge.tx_ref, retry: 1 } })).status, 200, 'in-flight payments still settle after disabling');
      const active = await subscribed(target.organization_id); assert.equal(active.plan.plan_id, plan.plan_id); assert.equal(active.auto_renew, true);
      const method = await m.BillingPaymentMethod.findOne({ where: { organization_id: target.organization_id, provider_key: 'flutterwave' } }); assert.ok(method); assert.equal(method.encrypted_authorization.includes('flw-t1nf'), false);
      assert.equal((await request(orgBase + '/payments/' + started.data.reference + '/verify', { transaction_id: 'x;drop' }, 'POST', owner, target.organization_id)).code, 'PAYMENT_REFERENCE_INVALID');

      const manual = await organization('billing-fairsure'); await activate(manual.organization_id);
      const manualBase = base(manual.organization_id);
      const opened = await request(manualBase + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key: 'fairsure', auto_renew: false }, 'POST', owner, manual.organization_id);
      assert.equal(opened.status, 200, JSON.stringify(opened));
      const hosted = new URL(opened.data.checkout_url); assert.equal(hosted.origin, fakeBase);
      assert.deepEqual(['key', 'amount', 'currency', 'ref', 'email'].map(key => hosted.searchParams.get(key)), ['TEST_disposablefake', '1200.00', 'NGN', opened.data.reference, owner.email]);
      assert.equal(hosted.searchParams.has('test_disposablefake'), false); assert.equal(opened.data.checkout_url.includes('test_disposablefake'), false, 'the private key never leaves the server');
      const verifyPending = await request(manualBase + '/payments/' + opened.data.reference + '/verify', {}, 'POST', owner, manual.organization_id);
      assert.equal(verifyPending.data.status, 'pending', 'an unknown sandbox reference stays pending');
      const event = (amount) => JSON.stringify({ event_id: `evt_${opened.data.reference}_${amount}`, event: 'payment.success', merchant_reference: opened.data.reference, transaction_reference: 'FSP-disposable-1', amount, status: 'SUCCESS', customer_email: owner.email, timestamp: '2026-01-01T00:00:00Z' });
      const fairsureHook = (raw, key = 'test_disposablefake') => fetch(origin + '/api/billing/webhooks/fairsure', { method: 'POST', headers: { 'content-type': 'application/json', 'x-paysure-signature': createHmac('sha512', key).update(raw).digest('hex') }, body: raw });
      assert.equal((await fairsureHook(event(1200), 'test_forged')).status, 401);
      assert.equal((await fairsureHook(event(12))).status, 503, 'a signed but mismatched amount never settles');
      assert.equal((await fairsureHook(event(1200))).status, 200, 'an old frozen timestamp is still accepted');
      assert.equal((await fairsureHook(event(1200))).status, 200, 'duplicate deliveries are idempotent');
      const settled = await subscribed(manual.organization_id); assert.equal(settled.plan.plan_id, plan.plan_id); assert.equal(settled.auto_renew, false);
      assert.equal(await m.BillingHistory.count({ where: { organization_id: manual.organization_id, action: 'payment.settled' } }), 1);
      assert.equal(await m.BillingPaymentMethod.count({ where: { organization_id: manual.organization_id } }), 0);
      assert.equal((await disable('fairsure')).status, 200);
    } finally {
      for (const key of ['FLUTTERWAVE_SECRET_KEY', 'FLUTTERWAVE_WEBHOOK_SECRET_HASH', 'FLUTTERWAVE_API_BASE_URL', 'FAIRSURE_PUBLIC_KEY', 'FAIRSURE_PRIVATE_KEY', 'FAIRSURE_API_BASE_URL']) delete process.env[key];
      fakeServer.closeAllConnections(); await new Promise(resolve => fakeServer.close(resolve));
    }
    async function disable(key) { return request(`/platform/billing/providers/${key}`, { enabled: false, reason: 'Pause new payments' }, 'PATCH', operator, null); }
  });
  test('production refuses test-mode keys for checkout, settlement and the checkout catalog', async () => {
    const sandbox = await organization('billing-production-guard'); await activate(sandbox.organization_id);
    const pending = await checkout(sandbox.organization_id);
    const loopback = process.env.PAYSTACK_API_BASE_URL;
    const production = async (work) => { process.env.NODE_ENV = 'production'; delete process.env.PAYSTACK_API_BASE_URL; try { return await work(); } finally { process.env.NODE_ENV = 'test'; process.env.PAYSTACK_API_BASE_URL = loopback; } };
    await production(async () => {
      assert.deepEqual((await request(base(sandbox.organization_id), undefined, 'GET', owner, sandbox.organization_id)).data.providers, [], 'test keys are never offered at checkout');
      const refused = await request(base(sandbox.organization_id) + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key: 'paystack', auto_renew: false }, 'POST', owner, sandbox.organization_id);
      assert.equal(refused.code, 'PAYMENT_PROVIDER_TEST_MODE_FORBIDDEN');
      const listed = (await request('/platform/billing/providers', undefined, 'GET', operator, null)).data.providers.find(row => row.provider_key === 'paystack');
      assert.deepEqual([listed.configuration, listed.mode], ['test_mode_blocked', 'test']);
      assert.notEqual((await webhook(pending.reference, value => { value.status = 'success'; })).status, 200, 'a sandbox payment cannot settle in production');
    });
    assert.notEqual((await m.BillingPayment.findOne({ where: { reference: pending.reference } })).status, 'succeeded');
    assert.notEqual((await subscribed(sandbox.organization_id)).plan.plan_id, plan.plan_id, 'the paid plan was never granted');
    assert.equal(await m.BillingHistory.count({ where: { organization_id: sandbox.organization_id, action: 'payment.settled' } }), 0);
  });
  test('switching to live keys retires pending test payments and never charges a saved test card', async () => {
    const stale = await organization('billing-mode-switch'); await activate(stale.organization_id);
    const blocked = await checkout((await m.Organization.findOne({ where: { slug: 'billing-production-guard' } })).organization_id);
    const orphan = await checkout(stale.organization_id);
    const renewing = await m.BillingSubscription.findOne({ where: { organization_id: other.organization_id } });
    const card = await m.BillingPaymentMethod.findOne({ where: { organization_id: other.organization_id } }); assert.equal(card.mode, 'test');
    await renewing.update({ status: 'active', auto_renew: true, cancel_at_period_end: false, payment_method_id: card.payment_method_id, period_start: new Date(Date.now() - 86400000), period_end: new Date(Date.now() - 1000), last_billing_check_at: null });
    const testKeys = [process.env.PAYSTACK_SECRET_KEY, process.env.PAYSTACK_PUBLIC_KEY];
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_disposablefake'; process.env.PAYSTACK_PUBLIC_KEY = 'pk_live_disposablefake';
    try {
      const guard = (await m.Organization.findOne({ where: { slug: 'billing-production-guard' } })).organization_id;
      const fresh = await checkout(guard);
      assert.notEqual(fresh.reference, blocked.reference, 'live checkout is not sent back to the stale test checkout');
      const retired = await m.BillingPayment.findOne({ where: { reference: blocked.reference } });
      assert.deepEqual([retired.status, retired.error_code], ['failed', 'PAYMENT_MODE_RETIRED']);
      assert.equal((await m.BillingPayment.findOne({ where: { reference: fresh.reference } })).mode, 'live');
      const checked = await request(base(stale.organization_id) + '/payments/' + orphan.reference + '/verify', {}, 'POST', owner, stale.organization_id);
      assert.deepEqual([checked.data.status, checked.data.error_code], ['failed', 'PAYMENT_MODE_RETIRED'], 'reconciliation stops retrying a test payment under live keys');
      const charges = providerCalls.filter(call => call.path.includes('charge_authorization')).length;
      await execute(process.execPath, ['scripts/run-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
      assert.equal(providerCalls.filter(call => call.path.includes('charge_authorization')).length, charges, 'a saved test card is never sent to live keys');
      assert.equal(await m.BillingInvoice.count({ where: { organization_id: other.organization_id, purpose: 'renewal', status: 'open' } }), 1, 'the renewal stays open for manual payment');
      assert.equal(await m.BillingHistory.count({ where: { organization_id: other.organization_id, action: 'payment_method.mode_retired' } }), 1);
    } finally { [process.env.PAYSTACK_SECRET_KEY, process.env.PAYSTACK_PUBLIC_KEY] = testKeys; }
  });

  test('an unfinished checkout holds seats only while its payment is in progress; it can be discarded and expires', async () => {
    // A legacy (unlimited) organization with four people using HR, one of them later suspended.
    const isolated = await organization('legacy-checkout-hold'), id = isolated.organization_id, path = base(id);
    const access = await activate(id), staff = access.roles.find(row => row.role_key === 'staff');
    await m.BillingSubscription.update({ plan_id: require('../services/billing/domain').LEGACY_PLAN_ID, seat_quantity: null }, { where: { organization_id: id } });
    const people = [];
    for (let i = 0; i < 6; i++) { const user = await identity(`hold-${i}@billing.example.test`); people.push(await m.OrganizationMembership.create({ organization_id: id, user_id: user.user_id })); }
    const assign = row => request(`/organizations/${id}/products/hr/assignments/${row.membership_id}`, { role_id: staff.role_id }, 'PUT', owner, id);
    const membership = (row, status) => request(`/organizations/${id}/members/${row.membership_id}`, { status }, 'PATCH', owner, id);
    for (const row of people.slice(0, 4)) assert.equal((await assign(row)).status, 200);
    assert.equal((await membership(people[3], 'suspended')).status, 200);
    // Checkout for 3 seats while 3 are in use: the payment is in progress, so its seats are held.
    const started = await request(path + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 3, provider_key: 'paystack', auto_renew: false }, 'POST', owner, id);
    assert.equal(started.status, 200, JSON.stringify(started));
    const held = await membership(people[3], 'active');
    assert.equal(held.code, 'SUBSCRIPTION_SEAT_LIMIT'); assert.match(held.message, /payment for a plan with 3 seats is in progress/);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: id, purpose: 'initial', status: 'open' } });
    assert.equal((await request(path + `/invoices/${invoice.invoice_id}/discard`, {}, 'POST', owner, id)).code, 'BILLING_PAYMENT_PENDING');
    assert.equal((await request(path + `/invoices/${invoice.invoice_id}/discard`, {}, 'POST', member, id)).status, 403);
    // The customer abandons the provider page: the checkout stays open but holds nothing.
    transactions.get(started.data.reference).status = 'abandoned';
    assert.equal((await request(path + `/payments/${started.data.reference}/verify`, {}, 'POST', owner, id)).data.status, 'failed');
    assert.equal((await membership(people[3], 'active')).status, 200, 'legacy seats are unlimited again');
    // Continuing the old checkout would buy 3 seats for 4 people.
    const resumed = await request(path + `/invoices/${invoice.invoice_id}/payments`, { provider_key: 'paystack', auto_renew: false }, 'POST', owner, id);
    assert.equal(resumed.code, 'SUBSCRIPTION_SEAT_LIMIT'); assert.match(resumed.message, /now have 4 people using HR but this checkout covers 3 seats/);
    const discarded = await request(path + `/invoices/${invoice.invoice_id}/discard`, {}, 'POST', owner, id);
    assert.equal(discarded.status, 200, JSON.stringify(discarded)); assert.equal((await invoice.reload()).status, 'void');
    assert.equal(await m.BillingHistory.count({ where: { organization_id: id, action: 'checkout.discarded' } }), 1);
    assert.equal((await request(path + `/invoices/${invoice.invoice_id}/discard`, {}, 'POST', owner, id)).code, 'BILLING_INVOICE_NOT_OPEN');
    // A payment with no final answer after a day expires and stops holding seats.
    const second = await request(path + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 4, provider_key: 'paystack', auto_renew: false }, 'POST', owner, id);
    assert.equal(second.status, 200, JSON.stringify(second));
    assert.equal((await assign(people[4])).code, 'SUBSCRIPTION_SEAT_LIMIT');
    await db.query(`UPDATE "${schema}".billing_payments SET created_at = now() - interval '25 hours', next_check_at = now() - interval '1 minute' WHERE reference = :reference`, { replacements: { reference: second.data.reference } });
    const ran = await require('../services/billing/renewals').run();
    assert.equal(ran.reconciled_payments >= 1, true);
    const expired = await m.BillingPayment.findOne({ where: { reference: second.data.reference } });
    assert.equal(expired.status, 'expired'); assert.equal(expired.next_check_at, null);
    assert.equal(await m.BillingHistory.count({ where: { organization_id: id, action: 'payment.expired' } }), 1);
    assert.equal((await request(path + `/payments/${second.data.reference}/verify`, {}, 'POST', owner, id)).data.status, 'expired', 'still no answer: stays expired');
    assert.equal((await assign(people[4])).status, 200, 'an expired payment holds no seats');
    // A late success on a still-open checkout settles normally.
    await membership(people[4], 'suspended');
    assert.equal((await webhook(second.data.reference, value => { value.status = 'success'; })).status, 200);
    const now = await subscribed(id); assert.equal(now.plan.plan_key, 'professional'); assert.equal(now.seat_quantity, 4);
  });

  test('platform operators grant and end Preserved legacy HR; seat errors explain the allowed range', async () => {
    const isolated = await organization('legacy-platform-toggle'), id = isolated.organization_id, path = base(id);
    const legacyPath = `/platform/organizations/${id}/billing/products/hr/legacy`;
    const access = await activate(id), staff = access.roles.find(row => row.role_key === 'staff');
    const free = await m.BillingPlan.findOne({ where: { product_key: 'hr', plan_key: 'free', visibility: 'public', available: true }, order: [['version', 'DESC']] });
    const cap = free.max_seats ?? free.included_seats;
    const tooMany = await request(path + '/products/hr/quote', { plan_id: free.plan_id, seats: cap + 4 }, 'POST', owner, id);
    assert.equal(tooMany.code, 'BILLING_SEATS_INVALID'); assert.ok([`${free.name} allows exactly ${cap} seats.`, `${free.name} allows ${free.included_seats}–${cap} seats.`].includes(tooMany.message), tooMany.message);
    assert.equal((await request(path + '/products/hr/quote', { plan_id: plan.plan_id, seats: 2 }, 'POST', owner, id)).message, 'Fixture Professional allows 3–20 seats.');
    // A payment in progress blocks the grant; once abandoned, the grant voids its checkout.
    const started = await request(path + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 3, provider_key: 'paystack', auto_renew: false }, 'POST', owner, id);
    assert.equal(started.status, 200, JSON.stringify(started));
    assert.equal((await request(legacyPath, { enabled: true, reason: 'Founding customer' }, 'PUT', operator, null)).code, 'BILLING_PAYMENT_PENDING');
    transactions.get(started.data.reference).status = 'abandoned';
    await request(path + `/payments/${started.data.reference}/verify`, {}, 'POST', owner, id);
    assert.equal((await request(legacyPath, { enabled: true, reason: 'Founding customer' }, 'PUT', owner, null)).status, 403, 'organization owners cannot grant legacy');
    assert.equal((await request(legacyPath, { enabled: true }, 'PUT', operator, null)).code, 'AUDIT_REASON_REQUIRED');
    const granted = await request(legacyPath, { enabled: true, reason: 'Founding customer' }, 'PUT', operator, null);
    assert.equal(granted.status, 200, JSON.stringify(granted));
    let now = await subscribed(id); assert.equal(now.plan.plan_key, 'legacy'); assert.equal(now.seat_quantity, null); assert.equal(now.status, 'active');
    assert.equal(await m.BillingInvoice.count({ where: { organization_id: id, status: 'open' } }), 0, 'the abandoned checkout is voided');
    assert.equal(await m.BillingHistory.count({ where: { organization_id: id, action: 'platform.legacy_granted' } }), 1);
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'platform.billing.legacy_granted', target_id: now.subscription_id } }), 1);
    assert.equal((await request(legacyPath, { enabled: true, reason: 'Again' }, 'PUT', operator, null)).code, 'BILLING_LEGACY_UNCHANGED');
    // Ending legacy is scheduled and must fit the free plan's seats.
    const people = [];
    for (let i = 0; i <= cap; i++) { const user = await identity(`legacy-${i}@billing.example.test`); people.push(await m.OrganizationMembership.create({ organization_id: id, user_id: user.user_id })); }
    for (const row of people) assert.equal((await request(`/organizations/${id}/products/hr/assignments/${row.membership_id}`, { role_id: staff.role_id }, 'PUT', owner, id)).status, 200);
    const full = await request(legacyPath, { enabled: false, reason: 'Founding offer over' }, 'PUT', operator, null);
    assert.equal(full.code, 'SUBSCRIPTION_SEAT_LIMIT'); assert.equal(full.message, `${cap + 1} people use HR in this organization; ${free.name} allows ${cap}. Ask them to reduce HR seats or buy a plan first.`);
    assert.equal((await request(`/organizations/${id}/members/${people[0].membership_id}`, { status: 'suspended' }, 'PATCH', owner, id)).status, 200);
    const ended = await request(legacyPath, { enabled: false, reason: 'Founding offer over' }, 'PUT', operator, null);
    assert.equal(ended.status, 200, JSON.stringify(ended));
    now = await subscribed(id); assert.equal(now.plan.plan_key, 'legacy'); assert.equal(now.pending_plan.plan_key, 'free'); assert.equal(now.pending_seat_quantity, cap);
    assert.equal((await request(path + '/products/hr/changes', { clear: true }, 'POST', owner, id)).code, 'BILLING_LEGACY_ENDING');
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'platform.billing.legacy_ended' } }), 1);
    await m.BillingSubscription.update({ period_start: new Date(Date.now() - 40 * 86400000), period_end: new Date(Date.now() - 1000) }, { where: { organization_id: id } });
    now = await subscribed(id); assert.equal(now.plan.plan_key, 'free'); assert.equal(now.seat_quantity, cap); assert.equal(now.can_access, true);
    assert.equal((await request(legacyPath, { enabled: false, reason: 'Twice' }, 'PUT', operator, null)).code, 'BILLING_LEGACY_UNCHANGED');
  });

  test('a person gets one free trial across organizations; an ended trial falls back to HR Free only when everyone fits', async () => {
    const first = await organization('trial-person-a'), second = await organization('trial-person-b');
    const access = await activate(first.organization_id); await activate(second.organization_id);
    const staff = access.roles.find(row => row.role_key === 'staff');
    const trialist = await manager(first.organization_id);
    await m.OrganizationMembership.create({ organization_id: second.organization_id, user_id: trialist.user_id, membership_role: 'owner' });
    const free = await m.BillingPlan.findOne({ where: { product_key: 'hr', plan_key: 'free', visibility: 'public', available: true }, order: [['version', 'DESC']] });
    const cap = free.max_seats ?? free.included_seats;
    assert.equal((await request(base(first.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: cap + 3 }, 'POST', trialist, first.organization_id)).status, 200);
    const card = (await request(`/organizations/${first.organization_id}/products`, undefined, 'GET', trialist, first.organization_id)).data.products[0].subscription;
    assert.equal(card.status, 'trialing'); assert.ok(card.trial_end);
    // The same person in another organization: no trial offered, and the server refuses one.
    const quoted = await request(base(second.organization_id) + '/products/hr/quote', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, second.organization_id);
    assert.equal(quoted.data.trial_available, false);
    assert.equal((await request(base(second.organization_id), undefined, 'GET', trialist, second.organization_id)).data.account.trial_used, true);
    const refused = await request(base(second.organization_id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, second.organization_id);
    assert.equal(refused.code, 'BILLING_TRIAL_UNAVAILABLE'); assert.equal(refused.message, "You've already used a free trial with another organization.");
    const colleague = await manager(second.organization_id);
    assert.equal((await request(base(second.organization_id) + '/products/hr/quote', { plan_id: plan.plan_id, seats: 5 }, 'POST', colleague, second.organization_id)).data.trial_available, true);
    // More people than HR Free allows: the ended trial stops access instead of falling back.
    const people = [];
    for (let i = 0; i <= cap; i++) { const user = await identity(`trial-seat-${i}@billing.example.test`); people.push(await m.OrganizationMembership.create({ organization_id: first.organization_id, user_id: user.user_id })); }
    for (const row of people) assert.equal((await request(`/organizations/${first.organization_id}/products/hr/assignments/${row.membership_id}`, { role_id: staff.role_id }, 'PUT', trialist, first.organization_id)).status, 200);
    await m.BillingSubscription.update({ period_start: new Date(Date.now() - 15 * 86400000), trial_end: new Date(Date.now() - 1000), period_end: new Date(Date.now() - 1000), last_billing_check_at: null }, { where: { organization_id: first.organization_id } });
    await require('../services/billing/renewals').run();
    let now = await subscribed(first.organization_id);
    assert.equal(now.status, 'trial_expired'); assert.equal(now.can_access, false); assert.equal(now.plan.plan_key, 'professional');
    assert.equal(await m.BillingHistory.count({ where: { organization_id: first.organization_id, action: 'trial.ended' } }), 0);
    // Once one person is removed, everyone fits and the next check moves it to HR Free.
    assert.equal((await request(`/organizations/${first.organization_id}/members/${people[0].membership_id}`, { status: 'suspended' }, 'PATCH', trialist, first.organization_id)).status, 200);
    now = await subscribed(first.organization_id);
    assert.equal(now.plan.plan_key, 'free'); assert.equal(now.status, 'active'); assert.equal(now.seat_quantity, cap); assert.equal(now.trial_used, true);
    assert.equal(await m.BillingHistory.count({ where: { organization_id: first.organization_id, action: 'trial.ended' } }), 1);
  });

  test('organization setup starts the chosen plan\'s free trial once per person; otherwise it leaves checkout to the person', async () => {
    const setup = (actor, input) => request('/organizations/setup', input, 'POST', actor, null);
    const founder = await identity(`founder-${randomUUID()}@billing.example.test`);
    const first = await setup(founder, { name: 'Trial Founder Co', plan_id: plan.plan_id, seats: 5 });
    assert.equal(first.status, 201, JSON.stringify(first)); assert.equal(first.data.trial_started, true);
    const started = (await request(base(first.data.organization.organization_id), undefined, 'GET', founder, first.data.organization.organization_id)).data.subscriptions[0];
    assert.equal(started.status, 'trialing'); assert.equal(started.plan_id, plan.plan_id);
    const second = await setup(founder, { name: 'Trial Founder Two', plan_id: plan.plan_id, seats: 5 });
    assert.equal(second.status, 201, 'the organization is created even when the trial is not available');
    assert.equal(second.data.trial_started, false, 'one free trial per person');
    const free = (await request(base(second.data.organization.organization_id), undefined, 'GET', founder, second.data.organization.organization_id)).data.subscriptions[0];
    assert.equal(free.status, 'active'); assert.notEqual(free.plan_id, plan.plan_id);
    const unknown = await setup(founder, { name: 'Unknown Plan Co', plan_id: randomUUID() });
    assert.equal(unknown.status, 201); assert.equal(unknown.data.trial_started, false);
  });
  test('trial reminders link to keeping the plan; keeping it carries the trial days over; each email is sent once', async () => {
    const previous = process.env.BILLING_EMAILS_ENABLED; process.env.BILLING_EMAILS_ENABLED = 'true';
    try {
      const isolated = await organization('keep-after-trial'), id = isolated.organization_id; await activate(id);
      await m.Organization.update({ name: 'Keep <b>Co</b>' }, { where: { organization_id: id } });
      const trialist = await manager(id);
      assert.equal((await request(base(id) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, id)).status, 200);
      const soon = new Date(Date.now() + 2.5 * 86400000);
      await m.BillingSubscription.update({ trial_end: soon, period_end: soon }, { where: { organization_id: id } });
      const mails = () => invitationMessages.filter(mail => mail.replacements?.organization === 'Keep &lt;b&gt;Co&lt;/b&gt;');
      const runner = require('../services/billing/renewals');
      await runner.run(); await runner.run();
      assert.equal(mails().length, 1, 'a reminder is sent once however often the runner runs');
      const reminder = mails()[0];
      assert.equal(reminder.subject, 'Your Fixture Professional trial ends in 3 days');
      assert.deepEqual([...reminder.to].sort(), [owner.email, trialist.email].sort());
      assert.equal(reminder.replacements.cta_url, `http://127.0.0.1:8080/organization/billing?organization=${id}&amp;keep=1`);
      assert.match(reminder.replacements.message, /Keep &lt;b&gt;Co&lt;\/b&gt; ends on/);
      // Keeping the plan: the quote and the paid period both run to a month after the trial's end.
      const quoted = await request(base(id) + '/products/hr/quote', { plan_id: plan.plan_id, seats: 5 }, 'POST', trialist, id);
      const until = require('../services/billing/domain').monthAfter(soon);
      assert.equal(new Date(quoted.data.paid_until).toISOString(), until.toISOString());
      const paid = await request(base(id) + '/products/hr/checkout', { plan_id: plan.plan_id, seats: 5, provider_key: 'paystack', auto_renew: true }, 'POST', trialist, id);
      assert.equal(paid.status, 200, JSON.stringify(paid));
      assert.equal((await webhook(paid.data.reference, value => { value.status = 'success'; })).status, 200);
      const kept = await subscribed(id);
      assert.equal(kept.status, 'active'); assert.equal(kept.trial_end, null); assert.equal(kept.plan.plan_id, plan.plan_id);
      assert.equal(new Date(kept.period_end).toISOString(), until.toISOString());
      assert.equal(await m.BillingHistory.count({ where: { organization_id: id, action: 'trial.kept' } }), 1);
      await runner.run(); await runner.run();
      assert.equal(mails().length, 2);
      assert.equal(mails()[1].subject, 'Fixture Professional continues after your trial'); assert.equal(mails()[1].replacements.cta_display, 'none');
      // A trial that ends and fits HR Free gets one "trial has ended" email.
      const other = await organization('trial-ended-email'), otherId = other.organization_id; await activate(otherId);
      const second = await manager(otherId);
      assert.equal((await request(base(otherId) + '/products/hr/trial', { plan_id: plan.plan_id, seats: 5 }, 'POST', second, otherId)).status, 200);
      await m.BillingSubscription.update({ period_start: new Date(Date.now() - 15 * 86400000), trial_end: new Date(Date.now() - 1000), period_end: new Date(Date.now() - 1000) }, { where: { organization_id: otherId } });
      assert.equal((await subscribed(otherId)).plan.plan_key, 'free');
      await runner.run(); await runner.run();
      const ended = invitationMessages.filter(mail => mail.replacements?.organization === 'trial-ended-email');
      assert.equal(ended.length, 1); assert.equal(ended[0].subject, 'Your Fixture Professional trial has ended');
    } finally { if (previous === undefined) delete process.env.BILLING_EMAILS_ENABLED; else process.env.BILLING_EMAILS_ENABLED = previous; }
  });
  test('a plan move takes subscribers to the newest version at the first renewal after 30 days of notice', async () => {
    const DAY = 86400000, previous = process.env.BILLING_EMAILS_ENABLED; process.env.BILLING_EMAILS_ENABLED = 'true';
    try {
      const publish = async (version, extra) => { const response = await request('/platform/billing/products/hr/plans', { ...template, plan_key: 'movable', version, name: 'Movable', reason: 'Move fixture', ...extra }, 'POST', operator, null); assert.equal(response.status, 200, JSON.stringify(response)); return response.data.plan; };
      const v1 = await publish(1, { max_seats: 30 });
      const orgs = {};
      for (const key of ['mover', 'own', 'trial', 'big']) { orgs[key] = await organization(`move-${key}`); await activate(orgs[key].organization_id); }
      const row = key => m.BillingSubscription.findOne({ where: { organization_id: orgs[key].organization_id } });
      const soon = new Date(Date.now() + 5 * DAY), started = new Date(Date.now() - 25 * DAY);
      await (await row('mover')).update({ plan_id: v1.plan_id, seat_quantity: 3, status: 'active', period_start: started, period_end: soon, auto_renew: true });
      await (await row('own')).update({ plan_id: v1.plan_id, seat_quantity: 3, status: 'active', period_start: started, period_end: soon, pending_plan_id: plan.plan_id, pending_seat_quantity: 3 });
      await (await row('trial')).update({ plan_id: v1.plan_id, seat_quantity: 3, status: 'trialing', trial_used: true, trial_end: soon, period_start: started, period_end: soon });
      await (await row('big')).update({ plan_id: v1.plan_id, seat_quantity: 25, status: 'active', period_start: started, period_end: soon });
      const v2 = await publish(2, { base_amount_minor: 150000, max_seats: 20 });
      const move = `/platform/billing/plans/${v2.plan_id}/move`;

      // Preview names who moves and who is skipped, and why; only billing managers may see it.
      assert.equal((await request(move, undefined, 'GET', owner, null)).status, 403);
      const preview = (await request(move, undefined, 'GET', operator, null)).data;
      assert.deepEqual(preview.moving.map(entry => [entry.organization_name, entry.seats, entry.price_from, entry.price_to]), [['move-mover', 3, 100000, 150000]]);
      assert.deepEqual(Object.fromEntries(preview.skipped.map(entry => [entry.organization_name, entry.reason])), { 'move-own': 'own_change', 'move-trial': 'trial', 'move-big': 'seats' });
      assert.equal(preview.notice_days, 30);
      assert.equal((await request(move, {}, 'POST', operator, null)).code, 'AUDIT_REASON_REQUIRED');
      assert.equal((await request(`/platform/billing/plans/${v1.plan_id}/move`, { reason: 'No older versions' }, 'POST', operator, null)).code, 'BILLING_PLAN_MOVE_EMPTY');
      const scheduled = await request(move, { reason: 'Retire version 1' }, 'POST', operator, null);
      assert.equal(scheduled.status, 200, JSON.stringify(scheduled)); assert.equal(scheduled.data.scheduled, 1);
      assert.equal((await request(move, { reason: 'Again' }, 'POST', operator, null)).code, 'BILLING_PLAN_MOVE_EMPTY');

      // The higher price pauses automatic renewal; the move waits for the renewal after the notice ends.
      const mover = await row('mover'); assert.equal(mover.pending_plan_id, v2.plan_id); assert.equal(mover.auto_renew, false);
      assert.ok(Math.abs(+mover.pending_not_before - (Date.now() + 30 * DAY)) < 60000);
      const id = orgs.mover.organization_id, summary = (await subscribed(id));
      assert.equal(summary.plan_move, true); assert.equal(summary.pending_plan.plan_id, v2.plan_id);
      assert.equal(new Date(summary.pending_effective_at).toISOString(), require('../services/billing/domain').monthAfter(soon).toISOString());
      assert.equal((await request('/platform/billing/plans', undefined, 'GET', operator, null)).data.plans.find(entry => entry.plan_id === v2.plan_id).moving_here, 1);

      // During notice: another plan or cancelling is fine; clearing the move or re-picking version 1 is not.
      assert.equal((await request(base(id) + '/products/hr/changes', { clear: true }, 'POST', owner, id)).code, 'BILLING_PLAN_MOVE_SCHEDULED');
      assert.equal((await request(base(id) + '/products/hr/changes', { plan_id: v1.plan_id, seats: 3 }, 'POST', owner, id)).code, 'BILLING_PLAN_MOVE_SCHEDULED');
      assert.equal((await request(base(id) + '/products/hr/cancellation', { cancel: true }, 'POST', owner, id)).status, 200);
      assert.equal((await row('mover')).pending_plan_id, v2.plan_id, 'cancelling keeps the move');
      assert.equal((await request(base(id) + '/products/hr/cancellation', { cancel: false }, 'POST', owner, id)).status, 200);
      assert.equal((await row('mover')).pending_plan_id, v2.plan_id, 'undoing the cancellation cannot skip the move');

      // One email per subscription per notice, to the billing contact and owners.
      const mail = () => invitationMessages.filter(message => message.replacements?.organization === 'move-mover');
      await require('../services/billing/planMoves').runEmails(); await require('../services/billing/planMoves').runEmails();
      assert.equal(mail().length, 1); assert.match(mail()[0].replacements.message, /moves from version 1 of Movable to the current version of Movable/);
      assert.match(mail()[0].replacements.message, /Automatic renewal is paused/);

      // A renewal before the notice ends renews version 1 and keeps the move, also once paid.
      await (await row('mover')).update({ period_end: new Date(Date.now() - 1000), last_billing_check_at: null });
      await require('../services/billing/renewals').advanceOrganization(id);
      const renewal = await m.BillingInvoice.findOne({ where: { organization_id: id, purpose: 'renewal' } });
      assert.equal(renewal.plan_id, v1.plan_id); assert.equal((await row('mover')).pending_plan_id, v2.plan_id);
      const paid = await request(base(id) + '/invoices/' + renewal.invoice_id + '/payments', { provider_key: 'paystack', auto_renew: false }, 'POST', owner, id); assert.equal(paid.status, 200, JSON.stringify(paid));
      assert.equal((await webhook(paid.data.reference, value => { value.status = 'success'; })).status, 200);
      const renewed = await row('mover'); assert.equal(renewed.plan_id, v1.plan_id); assert.equal(renewed.pending_plan_id, v2.plan_id);

      // Once the notice has run, the next renewal bills the new version.
      await renewed.update({ pending_not_before: new Date(Date.now() - 2 * DAY), period_end: new Date(Date.now() - 1000), last_billing_check_at: null });
      await require('../services/billing/renewals').advanceOrganization(id);
      const moved = await m.BillingInvoice.findOne({ where: { organization_id: id, purpose: 'renewal', status: 'open' } });
      assert.equal(moved.plan_id, v2.plan_id); assert.equal(Number(moved.amount_minor), 150000);

      // Cancelling a move clears it and sends one short email.
      await m.BillingInvoice.update({ status: 'void' }, { where: { invoice_id: moved.invoice_id } });
      await (await row('mover')).update({ period_end: new Date(Date.now() + 10 * DAY), status: 'active', pending_not_before: new Date(Date.now() + 30 * DAY) });
      assert.equal((await request(move, {}, 'DELETE', operator, null)).code, 'AUDIT_REASON_REQUIRED');
      const canceled = await request(move, { reason: 'Changed our mind' }, 'DELETE', operator, null);
      assert.equal(canceled.status, 200, JSON.stringify(canceled)); assert.equal(canceled.data.canceled, 1);
      assert.equal((await row('mover')).pending_plan_id, null);
      assert.equal((await request(move, { reason: 'Nothing left' }, 'DELETE', operator, null)).code, 'BILLING_PLAN_MOVE_NONE');
      await require('../services/billing/planMoves').runEmails();
      assert.equal(mail().length, 2); assert.equal(mail()[1].subject, 'Your HR plan is no longer changing');
      assert.ok(await m.IdentityAuditLog.findOne({ where: { action: 'platform.billing.plan_move_canceled', target_id: v2.plan_id } }));
    } finally { if (previous === undefined) delete process.env.BILLING_EMAILS_ENABLED; else process.env.BILLING_EMAILS_ENABLED = previous; }
  });
}
