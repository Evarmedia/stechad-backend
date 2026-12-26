// HR Payroll slice 1 over HTTP and PostgreSQL, with a local stand-in for Fairsure: the platform switch, who
// sees what, pay settings, pay details, bank accounts and their approval, and tenant isolation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `payroll_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const stub = (name, exports) => { const file = require.resolve(name); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  stub('../config/database', db);
  process.env.NODE_ENV = 'test';
  for (const flag of ['BILLING', 'PRODUCT_ACCESS', 'TENANCY']) process.env[`${flag}_ENFORCED`] = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.FAIRSURE_WALLET_API_KEY = 'test-wallet-key';
  const sent = [];
  stub('../utils/sendEmail', async (mail) => { sent.push(mail); });
  stub('../config/gcpStorage', { bucket: { file: () => ({ delete: async () => {} }) }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` });
  const m = require('../models');
  const root = require('node:path').resolve(__dirname, '..');
  let server, origin, bank, operator, viewer, org, other, studio, duringLookup;
  const people = {};
  const names = { '0000000001': 'ADA FIRST', '0000000002': 'ADA SECOND', '0000000003': 'ADA THIRD', '0000000004': 'BOLA ONE', '0000000005': 'BOLA TWO' };

  async function call(path, { body, method = body ? 'POST' : 'GET', as, organization = org } = {}) {
    const response = await fetch(`${origin}/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${as.token}`, ...(organization && !/^\/(platform|organizations)/.test(path) ? { 'x-organization-id': organization.organization_id } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, cache: response.headers.get('cache-control'), ...await response.json() };
  }
  const payroll = (path, options) => call(`/payroll${path}`, options);
  async function ok(promise) { const response = await promise; assert.equal(response.status, 200, JSON.stringify(response)); return response.data; }
  async function refused(promise, status, code) { const response = await promise; assert.deepEqual([response.status, response.code], [status, code], JSON.stringify(response)); return response; }
  const account = (number, bank_code = '000014') => ({ bank_code, account_number: number });
  async function identity(email, first_name, last_name) {
    const row = await m.User.create({ email, first_name, last_name, is_verified: true, role_id: null });
    row.token = (await require('../services/authSessions').createSession(row)).token; return row;
  }
  // A member with an HR role, given by the organization's owner.
  async function hire(organization, owner, user, role, profile = {}) {
    const membership = await m.OrganizationMembership.create({ organization_id: organization.organization_id, user_id: user.user_id, membership_role: 'member' });
    if (role.role_key === 'talent') await m.Talent.create({ organization_id: organization.organization_id, user_id: user.user_id });
    await ok(call(`/organizations/${organization.organization_id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: role.role_id }, as: owner }));
    await m.HRProfile.update(profile, { where: { membership_id: membership.membership_id } });
    return membership;
  }
  const roles = async (organization) => Object.fromEntries((await m.Role.findAll({ where: { organization_id: organization.organization_id } })).map((role) => [role.role_key, role]));
  const movePlan = (organization, plan) => m.BillingSubscription.update({ plan_id: plan.plan_id, seat_quantity: 50 }, { where: { organization_id: organization.organization_id } });
  const switchTo = (enabled) => ok(call('/platform/payroll', { method: 'PUT', body: { enabled, reason: 'Test' }, as: operator }));
  const setup = (change = {}) => ({ gross_minor: 45000000, included: true, paid_outside: false, annual_rent_minor: 120000000, nhf_enabled: true, tax_state: 'Lagos', tax_id: 'TIN-7788', pension_provider: 'Stanbic IBTC', pension_pin: 'PEN100200300', recurring_items: [], pay_from: null, pay_until: null, revision: 0, ...change });
  const audits = (action) => m.AuditLog.findAll({ where: { ...(action ? { action } : {}) }, order: [['occurred_at', 'ASC']] });

  before(async () => {
    bank = http.createServer((req, res) => {
      let body = ''; req.on('data', (part) => { body += part; }).on('end', async () => {
        const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
        if (req.url === '/api/v1/banks') return reply(200, [{ code: '000014', name: 'Access Bank' }, { code: '000013', name: 'Guaranty Trust Bank' }]);
        await duringLookup?.();
        const accountName = names[JSON.parse(body).accountNumber];
        return accountName ? reply(200, { accountName, valid: true }) : reply(400, null);
      });
    }).listen(0, '127.0.0.1');
    await once(bank, 'listening');
    process.env.FAIRSURE_WALLET_API_BASE_URL = `http://127.0.0.1:${bank.address().port}`;

    await db.createSchema(schema); await db.sync();
    const migrate = (name) => require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    const script = (name) => execute(process.execPath, [`scripts/${name}.js`, '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    // The tables as the migration makes them, with its checks and keys; it must be rerunnable.
    for (const tableName of ['payroll_payments', 'payroll_payslips', 'payroll_runs', 'payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await db.getQueryInterface().dropTable({ tableName, schema });
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await script('migrate-tenancy');
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await migrate(name);
    await script('migrate-product-access');
    await migrate('20261202120000-product-billing');
    await script('migrate-billing');
    for (let run = 0; run < 2; run += 1) await migrate('20261226100000-payroll-people');
    await migrate('20261226110000-payroll-payslips'); await migrate('20261226130000-payroll-payments'); await migrate('20261226140000-payroll-fee');

    const app = require('express')(); app.use(require('express').json());
    require('../utils/audit').installAuditing(m); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api/platform', require('../routes/platformRoutes')); app.use('/api', require('../routes/productRoutes'));
    app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/payroll', require('../routes/payrollRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;

    operator = await identity('operator@payroll.example.test', 'Ope', 'Rator'); viewer = await identity('viewer@payroll.example.test');
    await execute(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', operator.email, '--reason', 'Disposable payroll fixture', '--apply'], { cwd: root });
    await m.PlatformRoleGrant.create({ user_id: viewer.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key: 'platform_viewer' } })).role_id });

    for (const [key, first, last] of [['owner', 'Olu', 'Owner'], ['ada', 'Ada', 'Eze'], ['bola', 'Bola', 'Ade'], ['admin', 'Hadiza', 'Admin'], ['approver', 'Kemi', 'Cole'], ['talent', 'Tolu', 'Talent'], ['former', 'Femi', 'Former'], ['rival', 'Rita', 'Rival'], ['rivalStaff', 'Remi', 'Rival']]) people[key] = await identity(`${key.toLowerCase()}@payroll.example.test`, first, last);
    studio = await m.BillingPlan.create({ product_key: 'hr', plan_key: 'studio', version: 1, name: 'Studio', currency: 'NGN', base_amount_minor: 100000, seat_amount_minor: 0, included_seats: 50, max_seats: 50, trial_days: 0, grace_days: 7, features: require('../services/billing/domain').defaultFeatures(), visibility: 'internal', available: true });
    const found = async (name, owner) => { const response = await call('/organizations/setup', { body: { name }, as: owner }); assert.equal(response.status, 201, JSON.stringify(response)); return m.Organization.findByPk(response.data.organization.organization_id); };
    org = await found('Kora Studio', people.owner); other = await found('Rival Works', people.rival);
    for (const each of [org, other]) await movePlan(each, studio);
    const mine = await roles(org), theirs = await roles(other);
    const custom = (name, permission_keys) => m.Role.create({ organization_id: org.organization_id, product_key: 'hr', role_key: `custom_${name}`, name, is_system: false, permissions_managed: true, permission_keys });
    const department = await m.Department.create({ organization_id: org.organization_id, name: 'Design', code: 'DSN' });
    await hire(org, people.owner, people.ada, mine.staff, { employee_id: 'KS-002', job_title: 'Designer', department_id: department.department_id });
    await hire(org, people.owner, people.bola, await custom('payroll_officer', ['hr.staff', 'hr.payroll.prepare']), { employee_id: 'KS-003' });
    await hire(org, people.owner, people.approver, await custom('payroll_approver', ['hr.staff', 'hr.payroll.approve']));
    await hire(org, people.owner, people.admin, mine.admin); await hire(org, people.owner, people.talent, mine.talent);
    const left = await hire(org, people.owner, people.former, mine.staff); await left.update({ status: 'removed' });
    await hire(other, people.rival, people.rivalStaff, theirs.staff);
  });
  after(async () => {
    for (const each of [server, bank]) if (each) { each.closeAllConnections(); await new Promise((resolve) => each.close(resolve)); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });

  test('the platform switch starts off; only a super admin with MFA and a reason changes it', async () => {
    assert.equal((await call('/platform/payroll', { as: operator })).code, 'MFA_SETUP_REQUIRED');
    assert.equal((await call('/platform/payroll', { method: 'PUT', body: { enabled: true, reason: 'No MFA' }, as: operator })).status, 403);
    for (const user of [operator, viewer]) {
      const { secret } = await ok(call('/platform/mfa/enroll', { method: 'POST', body: {}, as: user }));
      await ok(call('/platform/mfa/confirm', { body: { code: require('./support/platformAuthenticator')(secret) }, as: user }));
    }
    const off = { enabled: false, updated_at: null, updated_by: null, provider: { configured: true, environment: 'sandbox' } };
    assert.deepEqual(await ok(call('/platform/payroll', { as: viewer })), off);
    await refused(call('/platform/payroll', { method: 'PUT', body: { enabled: true, reason: 'Viewer' }, as: viewer }), 403, 'PLATFORM_ACCESS_DENIED');
    await refused(call('/platform/payroll', { method: 'PUT', body: { enabled: true, reason: 'Owner' }, as: people.owner }), 403, 'PLATFORM_ACCESS_DENIED');
    await refused(call('/platform/payroll', { method: 'PUT', body: { enabled: true }, as: operator }), 400, 'AUDIT_REASON_REQUIRED');
    await refused(call('/platform/payroll', { method: 'PUT', body: { enabled: 'yes', reason: 'Bad' }, as: operator }), 400, 'PAYROLL_SETTINGS_INVALID');
    assert.deepEqual(await ok(call('/platform/payroll', { as: operator })), off);

    // Off: the menus learn it, payroll pages are closed, and people still see their own account.
    assert.deepEqual(await ok(payroll('/status', { as: people.owner })), { enabled: false, included: true, can_prepare: true, can_approve: true, is_payee: true, wallet: null });
    for (const path of ['/settings', '/people', '/bank-changes', '/banks']) await refused(payroll(path, { as: people.owner }), 403, 'PAYROLL_OFF');
    await refused(payroll('/me/bank-account', { method: 'PUT', body: account('0000000001'), as: people.ada }), 403, 'PAYROLL_OFF');
    assert.deepEqual(await ok(payroll('/me/bank-account', { as: people.ada })), { active: null, pending: null });

    const on = await switchTo(true);
    assert.equal(on.enabled, true); assert.equal(on.updated_by, 'Ope Rator'); assert.ok(on.updated_at);
    const entry = await m.IdentityAuditLog.findOne({ where: { action: 'platform.payroll.settings_updated' } });
    assert.deepEqual(entry.changes, { enabled: true, reason: 'Test' });
    await assert.rejects(m.PayrollSettings.create({ settings_key: 'second' }), 'there is one switch');
  });

  test('each person learns what they may do, and other HR admins see nothing about pay', async () => {
    const rights = async (as) => { const { can_prepare, can_approve, is_payee } = await ok(payroll('/status', { as })); return [can_prepare, can_approve, is_payee]; };
    assert.deepEqual(await rights(people.owner), [true, true, true], 'an HR super admin has both');
    assert.deepEqual(await rights(people.bola), [true, false, true]); assert.deepEqual(await rights(people.approver), [false, true, true]);
    assert.deepEqual(await rights(people.admin), [false, false, true]); assert.deepEqual(await rights(people.ada), [false, false, true]);
    assert.deepEqual(await rights(people.talent), [false, false, false]);
    for (const as of [people.admin, people.ada, people.talent]) {
      for (const path of ['/settings', '/people', '/bank-changes']) await refused(payroll(path, { as }), 403, 'PAYROLL_FORBIDDEN');
      await refused(payroll(`/people/${people.ada.user_id}`, { method: 'PUT', body: setup(), as }), 403, 'PAYROLL_FORBIDDEN');
      await refused(payroll(`/bank-changes/${randomUUID()}`, { body: { action: 'approve' }, as }), 403, 'PAYROLL_FORBIDDEN');
    }
    // An approver reads pay but doesn't change it.
    await ok(payroll('/people', { as: people.approver })); await ok(payroll('/settings', { as: people.approver }));
    await refused(payroll(`/people/${people.ada.user_id}`, { method: 'PUT', body: setup(), as: people.approver }), 403, 'PAYROLL_FORBIDDEN');
    await refused(payroll('/settings', { method: 'PUT', body: {}, as: people.approver }), 403, 'PAYROLL_FORBIDDEN');
    // Talent aren't on the payroll.
    for (const path of ['/me/bank-account', '/banks']) await refused(payroll(path, { as: people.talent }), 403, 'PAYROLL_FORBIDDEN');
    await refused(payroll('/me/bank-account', { method: 'PUT', body: account('0000000001'), as: people.talent }), 403, 'PAYROLL_FORBIDDEN');
    // Someone from another organization has no way in.
    assert.equal((await payroll('/people', { as: people.rival, organization: org })).status, 403);
  });

  test('an HR admin cannot give anyone a role that holds a payroll permission', async () => {
    const { runWithTenant, resolveTenantContext } = require('../services/tenantContext');
    const hr = require('../services/hrModels');
    const officer = await m.Role.findOne({ where: { organization_id: org.organization_id, role_key: 'custom_payroll_officer' } });
    const promote = async (actor) => runWithTenant(await resolveTenantContext({ userId: actor.user_id, organizationId: org.organization_id }), async () => (await hr.User.findByPk(people.admin.user_id)).update({ role_id: officer.role_id }));
    await assert.rejects(promote(people.admin), { status: 403, message: 'Protected HR account management is required' });
  });

  test('payroll follows the plan, but status and personal pages work without it', async () => {
    const free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } });
    await movePlan(org, free);
    assert.equal((await ok(payroll('/status', { as: people.owner }))).included, false);
    for (const path of ['/settings', '/people', '/bank-changes']) await refused(payroll(path, { as: people.owner }), 403, 'FEATURE_NOT_ENTITLED');
    await ok(payroll('/me/bank-account', { as: people.ada })); await ok(payroll('/banks', { as: people.ada }));
    await movePlan(org, studio);
    assert.equal((await ok(payroll('/status', { as: people.owner }))).included, true);
  });

  test('pay settings start with defaults, save once per revision and must add up', async () => {
    const defaults = { split: { basic: 5000, housing: 2000, transport: 2000, other: 1000 }, pension_enabled: true, payday: 28, revision: 0 };
    assert.deepEqual(await ok(payroll('/settings', { as: people.bola })), defaults);
    const next = { split: { basic: 6000, housing: 2000, transport: 1500, other: 500 }, pension_enabled: false, payday: 25, revision: 0 };
    const save = (body) => payroll('/settings', { method: 'PUT', body, as: people.bola });
    for (const bad of [{ ...next, split: { ...next.split, other: 501 } }, { ...next, split: { basic: 11000, housing: -1000, transport: 0, other: 0 } }, { ...next, split: { ...next.split, basic: 5999.5, other: 500.5 } }, { ...next, payday: 32 }, { ...next, pension_enabled: 'no' }, {}]) await refused(save(bad), 400, 'PAYROLL_SETTINGS_INVALID');
    assert.deepEqual(await ok(save(next)), { ...next, revision: 1 });
    await refused(save(next), 409, 'PAYROLL_CHANGED');
    assert.deepEqual(await ok(payroll('/settings', { as: people.owner })), { ...next, revision: 1 });
    assert.deepEqual(await ok(payroll('/settings', { as: people.rival, organization: other })), defaults, 'another organization keeps its own');
    assert.deepEqual((await audits('payroll.settings_updated')).map((row) => row.changes), [{ changed_fields: ['basic_bp', 'transport_bp', 'other_bp', 'pension_enabled', 'payday'] }]);
  });

  test('people lists everyone payable, and only them, without account numbers', async () => {
    await m.User.update({ avatar_object_name: 'ada.png' }, { where: { user_id: people.ada.user_id } });
    const response = await payroll('/people', { as: people.bola });
    assert.equal(response.cache, 'no-store');
    const { people: rows, total, summary } = response.data;
    assert.deepEqual(rows.map((row) => row.name), ['Ada Eze', 'Bola Ade', 'Hadiza Admin', 'Kemi Cole', 'Olu Owner'], 'no talent, nobody who left, nobody from elsewhere');
    assert.deepEqual(rows[0], { user_id: people.ada.user_id, name: 'Ada Eze', email: people.ada.email, employee_id: 'KS-002', job_title: 'Designer', department: 'Design', avatar: 'https://storage.example.test/ada.png', left: false, setup: null, bank: { status: 'missing', bank_name: null, last4: null, account_name: null } });
    assert.equal(total, 5);
    assert.deepEqual(summary, { people: 5, ready: 0, missing_pay: 5, missing_bank: 5, monthly_gross_minor: 0 });
    const page = await ok(payroll('/people?page=2&size=2', { as: people.bola }));
    assert.deepEqual([page.people.map((row) => row.name), page.total], [['Hadiza Admin', 'Kemi Cole'], 5]);
    for (const [search, expected] of [['ada', ['Ada Eze']], ['bola@', ['Bola Ade']], ['ks-00', ['Ada Eze', 'Bola Ade']], ['%25', []], ["o'", []]]) {
      const found = await ok(payroll(`/people?search=${search}`, { as: people.bola }));
      assert.deepEqual([found.people.map((row) => row.name), found.total, found.summary.people], [expected, expected.length, 5], search);
    }
    for (const bad of ['page=0', 'size=101', `search=${'x'.repeat(101)}`]) assert.equal((await payroll(`/people?${bad}`, { as: people.bola })).status, 400, bad);
  });

  test('pay details are saved whole, checked, and guarded by revision', async () => {
    const save = (user, body, as = people.bola) => payroll(`/people/${user.user_id}`, { method: 'PUT', body, as });
    const item = { kind: 'allowance', label: ' Data ', amount_minor: 500000, taxable: true };
    const saved = await ok(save(people.ada, setup({ recurring_items: [item], pay_from: '2026-02-01', pension_provider: '  ' })));
    assert.match(saved.recurring_items[0].id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(saved, { ...setup({ pay_from: '2026-02-01', pension_provider: null, revision: 1 }), recurring_items: [{ id: saved.recurring_items[0].id, ...item, label: 'Data' }] });
    const listed = (await ok(payroll('/people?search=ada', { as: people.bola }))).people[0].setup;
    assert.deepEqual(listed, saved, 'the list shows exactly what was saved');
    await refused(save(people.ada, setup()), 409, 'PAYROLL_CHANGED');
    // A list item keeps its id when the whole setup is sent back.
    assert.deepEqual(await ok(save(people.ada, { ...saved, gross_minor: 50000000 })), { ...saved, gross_minor: 50000000, revision: 2 });
    const bad = [{ gross_minor: -1 }, { gross_minor: 1.5 }, { gross_minor: '45000000' }, { gross_minor: 1e15 }, { gross_minor: 100000000001 }, { annual_rent_minor: null }, { included: 1 }, { tax_id: 'x'.repeat(41) }, { tax_state: 7 }, { tax_state: 'lagos' }, { tax_state: 'Abuja' }, { tax_id: 'TIN\u0000' }, { tax_id: '\ud800' }, { pay_from: '2026-02-30' }, { pay_from: '01/02/2026' }, { pay_from: '2026-03-02', pay_until: '2026-03-01' },
      { recurring_items: null }, { recurring_items: [{ ...item, kind: 'bonus' }] }, { recurring_items: [{ ...item, label: '' }] }, { recurring_items: [{ ...item, label: 'Bad\u0000' }] }, { recurring_items: [{ ...item, amount_minor: 0 }] }, { recurring_items: [{ ...item, taxable: undefined }] }, { recurring_items: [{ ...item, id: 'a' }, { ...item, id: 'a' }] }, { recurring_items: Array(21).fill(item) }];
    for (const change of bad) await refused(save(people.ada, setup({ revision: 2, ...change })), 400, 'PAYROLL_PERSON_INVALID');
    // Two first saves at once: one wins, the other is told to reload.
    const race = await Promise.all([save(people.bola, setup({ paid_outside: true })), save(people.bola, setup({ paid_outside: true }))]);
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
    await ok(save(people.admin, setup({ included: false, gross_minor: 99900 })));
    // Ada has pay but no bank, Bola is paid outside, Hadiza is left out, two have nothing yet.
    assert.deepEqual((await ok(payroll('/people', { as: people.bola }))).summary, { people: 5, ready: 1, missing_pay: 2, missing_bank: 3, monthly_gross_minor: 95000000 });
    // People this organization doesn't pay: another organization's, talent, someone who left, nobody.
    for (const user of [people.rivalStaff, people.talent, people.former, { user_id: randomUUID() }, { user_id: 'nobody' }]) await refused(save(user, setup()), 404, 'PAYROLL_PERSON_NOT_FOUND');
    assert.equal(await m.PayrollPerson.count(), 3);
    assert.deepEqual((await audits('payroll.person_updated')).filter((row) => row.target_id === people.ada.user_id).map((row) => row.changes.changed_fields), [['gross_minor', 'annual_rent_minor', 'nhf_enabled', 'tax_state', 'tax_id', 'pension_pin', 'recurring_items', 'pay_from'], ['gross_minor']]);
  });

  test("the first bank account is used at once, with the bank's own name; a change waits and the person is told", async () => {
    assert.deepEqual(await ok(payroll('/banks', { as: people.ada })), [{ code: '000014', name: 'Access Bank' }, { code: '000013', name: 'Guaranty Trust Bank' }]);
    assert.deepEqual(await ok(payroll('/bank-lookup', { body: account('0000000001'), as: people.ada })), { account_name: 'ADA FIRST' });
    const save = (body) => payroll('/me/bank-account', { method: 'PUT', body, as: people.ada });
    await refused(save(account('123')), 400, 'PAYROLL_ACCOUNT_INVALID'); await refused(save(account('0000000001', '999999')), 400, 'PAYROLL_ACCOUNT_INVALID');
    await refused(save(account('9999999999')), 422, 'PAYROLL_ACCOUNT_NOT_FOUND');
    const first = await ok(save({ ...account('0000000001'), account_name: 'MADE UP' }));
    const { requested_at, ...active } = first.active;
    assert.deepEqual(active, { bank_code: '000014', bank_name: 'Access Bank', account_number: '0000000001', account_name: 'ADA FIRST' }); assert.ok(requested_at); assert.equal(first.pending, null);
    assert.equal(sent.length, 0, 'nothing to approve, nothing to announce');
    await refused(save(account('0000000001')), 400, 'PAYROLL_BANK_UNCHANGED');
    const second = await ok(save(account('0000000002', '000013')));
    assert.equal(second.active.account_number, '0000000001'); assert.equal(second.pending.account_name, 'ADA SECOND');
    const listed = (await ok(payroll('/people?search=ada', { as: people.bola }))).people[0].bank;
    assert.deepEqual(listed, { status: 'pending', bank_name: 'Access Bank', last4: '0001', account_name: 'ADA FIRST' }, 'the account still being paid');
    // Asking again replaces the waiting change.
    assert.equal((await ok(save(account('0000000003')))).pending.account_number, '0000000003');
    assert.equal(await m.PayrollBankAccount.count({ where: { user_id: people.ada.user_id, status: 'pending' } }), 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent.map((mail) => [mail.to, mail.replacements.heading]), Array(2).fill([people.ada.email, 'Bank change requested']));
    // Everyone who can decide is told in the app, without the account; the person asking and other admins are not.
    const told = await m.Notification.findAll({ where: { action_url: '/admin/payroll/bank-changes' } });
    assert.deepEqual(told.map((row) => row.user_id).sort(), [people.owner, people.bola, people.approver].flatMap((user) => [user.user_id, user.user_id]).sort());
    assert.deepEqual([...new Set(told.map((row) => `${row.organization_id} ${row.title}: ${row.message}`))], [`${org.organization_id} Bank change to check: Ada Eze asked to be paid into a different bank account.`]);
  });

  test('access lost while the bank is answering stops the save', async () => {
    const member = await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: people.admin.user_id } });
    const settings = await m.PayrollSettings.findByPk('platform');
    const save = () => payroll('/me/bank-account', { method: 'PUT', body: account('0000000001'), as: people.admin });
    try {
      duringLookup = () => member.update({ status: 'suspended' });
      await refused(save(), 403, 'PAYROLL_FORBIDDEN');
      await member.update({ status: 'active' });
      duringLookup = () => settings.update({ enabled: false });
      await refused(save(), 403, 'PAYROLL_OFF');
    } finally { duringLookup = null; await member.update({ status: 'active' }); await settings.update({ enabled: true }); }
    assert.equal(await m.PayrollBankAccount.count({ where: { user_id: people.admin.user_id } }), 0);
  });

  test('someone else with payroll access decides a bank change, once, and never their own', async () => {
    sent.length = 0;
    const changes = (as, organization) => ok(payroll('/bank-changes', { as, organization }));
    const decide = (id, body, as = people.approver, organization = org) => payroll(`/bank-changes/${id}`, { body, as, organization });
    const [change, ...rest] = await changes(people.approver);
    assert.equal(rest.length, 0);
    const { id, requested_at, ...shown } = change;
    assert.ok(requested_at);
    assert.deepEqual(shown, { user_id: people.ada.user_id, name: 'Ada Eze', email: people.ada.email, can_decide: true, old: { bank_name: 'Access Bank', account_number: '0000000001', account_name: 'ADA FIRST' }, new: { bank_name: 'Access Bank', account_number: '0000000003', account_name: 'ADA THIRD' } });
    // Another organization's payroll people neither see nor decide it.
    assert.deepEqual(await changes(people.rival, other), []);
    await refused(decide(id, { action: 'approve' }, people.rival, other), 404, 'PAYROLL_BANK_CHANGE_NOT_FOUND');
    for (const missing of [randomUUID(), 'nothing']) await refused(decide(missing, { action: 'approve' }), 404, 'PAYROLL_BANK_CHANGE_NOT_FOUND');
    for (const body of [{ action: 'maybe' }, { action: 'reject' }, { action: 'reject', reason: ' ' }, { action: 'approve', reason: 'x'.repeat(501) }]) await refused(decide(id, body), 400, 'PAYROLL_DECISION_INVALID');
    const replaced = await m.PayrollBankAccount.findOne({ where: { account_number: '0000000002' } });
    await refused(decide(replaced.account_id, { action: 'approve' }), 409, 'PAYROLL_BANK_CHANGE_CLOSED');
    // Two people press approve together: one decision.
    const both = await Promise.all([decide(id, { action: 'approve' }), decide(id, { action: 'approve' }, people.bola)]);
    assert.deepEqual(both.map((response) => response.status).sort(), [200, 409]);
    assert.deepEqual(both.find((response) => response.status === 200).data, { id, status: 'active' });
    const mine = await ok(payroll('/me/bank-account', { as: people.ada }));
    assert.equal(mine.active.account_number, '0000000003'); assert.equal(mine.pending, null);
    assert.ok((await m.PayrollBankAccount.findByPk(id)).decided_by_user_id);

    // A preparer's own change: visible, but for someone else to decide.
    const bola = (number) => payroll('/me/bank-account', { method: 'PUT', body: account(number), as: people.bola });
    await ok(bola('0000000004')); await ok(bola('0000000005'));
    const [own] = await changes(people.bola);
    assert.equal(own.can_decide, false);
    await refused(decide(own.id, { action: 'approve' }, people.bola), 403, 'PAYROLL_OWN_BANK_CHANGE');
    assert.deepEqual(await ok(decide(own.id, { action: 'reject', reason: 'The name on 0000000005 is wrong' }, people.owner)), { id: own.id, status: 'rejected' });
    assert.equal((await ok(payroll('/me/bank-account', { as: people.bola }))).active.account_number, '0000000004');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent.map((mail) => [mail.to, mail.replacements.heading]), [[people.ada.email, 'Bank change approved'], [people.bola.email, 'Bank change requested'], [people.bola.email, 'Bank change not approved']]);
    assert.equal(sent[2].replacements.detail, 'Reason: The name on (number hidden) is wrong');
    assert.doesNotMatch(JSON.stringify(sent), /\d{10}/, 'emails carry no account numbers');
    // The database itself allows one active account and one waiting change.
    const owner = { organization_id: org.organization_id, user_id: people.ada.user_id, bank_code: '1', bank_name: 'B', account_number: '1111111111', account_name: 'X', requested_by_user_id: people.ada.user_id };
    await assert.rejects(m.PayrollBankAccount.create({ ...owner, status: 'active' }), { name: 'SequelizeUniqueConstraintError' });
    // Nor can a row point at someone who isn't a member of its organization.
    await assert.rejects(m.PayrollBankAccount.create({ ...owner, user_id: people.rivalStaff.user_id, status: 'active' }), { name: 'SequelizeForeignKeyConstraintError' });
    await assert.rejects(m.PayrollPerson.create({ organization_id: org.organization_id, user_id: people.rivalStaff.user_id }), { name: 'SequelizeForeignKeyConstraintError' });
  });

  test('account checks stop at ten a minute per person, on both routes together', async () => {
    const check = () => payroll('/bank-lookup', { body: account('0000000001'), as: people.approver });
    for (let n = 0; n < 9; n += 1) await ok(check());
    await ok(payroll('/me/bank-account', { method: 'PUT', body: account('0000000002'), as: people.approver }));
    await refused(check(), 429, 'PAYROLL_LOOKUP_LIMITED');
    await refused(payroll('/me/bank-account', { method: 'PUT', body: account('0000000003'), as: people.approver }), 429, 'PAYROLL_LOOKUP_LIMITED');
    await ok(payroll('/bank-lookup', { body: account('0000000001'), as: people.owner }));
  });

  test('audits name what changed and never hold pay, account numbers, tax IDs or pension PINs', async () => {
    const rows = await audits();
    for (const action of ['payroll.bank_account_added', 'payroll.bank_change_requested', 'payroll.bank_change_approved', 'payroll.bank_change_rejected']) assert.ok(rows.some((row) => row.action === action), action);
    assert.deepEqual(rows.filter((row) => /^payroll(?!\.)/.test(row.action)), [], 'the generic model audits skip payroll');
    const recorded = JSON.stringify(rows.filter((row) => row.action.startsWith('payroll.')).map((row) => row.changes));
    assert.doesNotMatch(recorded, /45000000|50000000|120000000|TIN-7788|PEN100200300|Lagos|ADA|\d{10}/);
  });

  test('switching payroll off closes it again at once', async () => {
    await switchTo(false);
    await refused(payroll('/people', { as: people.bola }), 403, 'PAYROLL_OFF');
    await refused(payroll('/bank-lookup', { body: account('0000000001'), as: people.ada }), 403, 'PAYROLL_OFF');
    assert.equal((await ok(payroll('/me/bank-account', { as: people.ada }))).active.account_number, '0000000003');
  });

  test('startup accepts the new tables, and purging an organization erases its payroll rows only', async () => {
    const report = await require('../services/tenancyReadiness').assertTenancyReady(db);
    assert.equal(report.ok, true); assert.deepEqual(report.unclassifiedTables, []);
    await m.PayrollOrganizationSettings.create({ organization_id: other.organization_id });
    await m.PayrollPerson.create({ organization_id: other.organization_id, user_id: people.rivalStaff.user_id });
    await m.Organization.update({ status: 'archived', purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: org.organization_id } });
    assert.ok(await require('../services/organizationPurge').purge(org.organization_id));
    for (const model of [m.PayrollOrganizationSettings, m.PayrollPerson, m.PayrollBankAccount]) assert.equal(await model.count({ where: { organization_id: org.organization_id } }), 0, model.name);
    assert.equal(await m.PayrollPerson.count(), 1); assert.equal(await m.PayrollOrganizationSettings.count(), 1);
  });
}
