// HR Payroll slice 2 over HTTP and PostgreSQL: a month's payroll from draft to submitted, its frozen payslips
// and their PDFs, people who left, permissions, races, tenant isolation, and 500 people at once.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll runs HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `payroll_runs_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const stub = (name, exports) => { const file = require.resolve(name); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  stub('../config/database', db);
  process.env.NODE_ENV = 'test';
  for (const flag of ['BILLING', 'PRODUCT_ACCESS', 'TENANCY']) process.env[`${flag}_ENFORCED`] = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  stub('../utils/sendEmail', async () => {});
  stub('../config/gcpStorage', { bucket: { file: () => ({ delete: async () => {} }) }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` });
  const m = require('../models');
  const pdfPages = require('./support/pdfText');
  const { getWorkforceMoment } = require('../utils/attendanceScheduler');
  const root = require('node:path').resolve(__dirname, '..');
  const month = (offset) => getWorkforceMoment().startOf('month').add(offset, 'months').format('YYYY-MM');
  const PERIOD = '2026-12'; // 31 days, and always allowed: the figures below are docs/payroll-examples.md
  let server, origin, org, other, big, studio, free, mine;
  const people = {};

  async function call(path, { body, method = body ? 'POST' : 'GET', as, organization = org } = {}) {
    const response = await fetch(`${origin}/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${as.token}`, ...(organization && !/^\/organizations/.test(path) ? { 'x-organization-id': organization.organization_id } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.headers.get('content-type') === 'application/pdf') return { status: response.status, disposition: response.headers.get('content-disposition'), cache: response.headers.get('cache-control'), text: pdfPages(Buffer.from(await response.arrayBuffer())).join('\n') };
    return { status: response.status, ...await response.json() };
  }
  const payroll = (path, options) => call(`/payroll${path}`, options);
  async function ok(promise) { const response = await promise; assert.equal(response.status, 200, JSON.stringify(response)); return response.data ?? response; }
  async function refused(promise, status, code) { const response = await promise; assert.deepEqual([response.status, response.code], [status, code], JSON.stringify(response)); return response; }
  async function identity(email, first_name, last_name) {
    const row = await m.User.create({ email, first_name, last_name, is_verified: true, role_id: null });
    row.token = (await require('../services/authSessions').createSession(row)).token; return row;
  }
  async function hire(organization, owner, user, role, profile = {}) {
    const membership = await m.OrganizationMembership.create({ organization_id: organization.organization_id, user_id: user.user_id, membership_role: 'member' });
    if (role.role_key === 'talent') await m.Talent.create({ organization_id: organization.organization_id, user_id: user.user_id });
    await ok(call(`/organizations/${organization.organization_id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: role.role_id }, as: owner }));
    await m.HRProfile.update(profile, { where: { membership_id: membership.membership_id } });
    return membership;
  }
  const roles = async (organization) => Object.fromEntries((await m.Role.findAll({ where: { organization_id: organization.organization_id } })).map((role) => [role.role_key, role]));
  const movePlan = (organization, plan) => m.BillingSubscription.update({ plan_id: plan.plan_id, seat_quantity: 50 }, { where: { organization_id: organization.organization_id } });
  const switchTo = (enabled) => m.PayrollSettings.upsert({ settings_key: 'platform', enabled });
  // Saved pay for someone, on top of whatever is there.
  async function pay(user, values, organization = org) {
    const key = { organization_id: organization.organization_id, user_id: user.user_id };
    await m.PayrollPerson.findOrCreate({ where: key, defaults: key }); await m.PayrollPerson.update(values, { where: key });
  }
  async function account(user, number, organization = org) {
    const owner = { organization_id: organization.organization_id, user_id: user.user_id };
    await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { ...owner, status: 'active' } });
    await m.PayrollBankAccount.create({ ...owner, bank_code: '000014', bank_name: 'Access Bank', account_number: number, account_name: `${user.first_name} ${user.last_name}`.toUpperCase(), status: 'active', requested_by_user_id: user.user_id });
  }
  const start = (period, as = people.bola, organization = org) => ok(payroll('/runs', { body: { period }, as, organization }));
  const open = (id, as = people.bola, query = '') => ok(payroll(`/runs/${id}${query}`, { as }));
  const act = (run, action, body = {}, as = people.bola, organization = org) => payroll(`/runs/${run.id}/${action}`, { body: { revision: run.revision, ...body }, as, organization });
  const slipOf = (opened, user) => opened.payslips.find((slip) => slip.user_id === user.user_id);
  const edit = (run, slip, body = {}, as = people.bola) => payroll(`/runs/${run.id}/payslips/${slip.id}`, { method: 'PUT', body: { one_off_items: slip.one_off_items, days_override: slip.days_override, paid_outside: slip.paid_outside, revision: slip.revision, ...body }, as });
  const audits = (where = {}) => m.AuditLog.findAll({ where, order: [['occurred_at', 'ASC']] });
  const notices = async (kind) => (await m.Notification.findAll({ order: [['created_at', 'ASC']] })).filter((row) => row.metadata.kind === kind);
  const problems = (opened) => opened.problems.map((problem) => [problem.name, problem.code]);
  // Leave the month free for the next test.
  const clear = async () => { await m.PayrollRun.update({ status: 'cancelled' }, { where: { organization_id: org.organization_id } }); };

  before(async () => {
    await db.createSchema(schema); await db.sync();
    const migrate = (name) => require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    const script = (name) => execute(process.execPath, [`scripts/${name}.js`, '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const tableName of ['payroll_payments', 'payroll_payslips', 'payroll_runs', 'payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await db.getQueryInterface().dropTable({ tableName, schema });
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await script('migrate-tenancy');
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await migrate(name);
    await script('migrate-product-access');
    await migrate('20261202120000-product-billing');
    await script('migrate-billing');
    await migrate('20261226100000-payroll-people');
    for (let run = 0; run < 2; run += 1) await migrate('20261226110000-payroll-payslips'); // rerunnable
    await migrate('20261226130000-payroll-payments'); await migrate('20261226140000-payroll-fee');

    const app = require('express')(); app.use(require('express').json());
    require('../utils/audit').installAuditing(m); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/payroll', require('../routes/payrollRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;

    for (const [key, first, last] of [['owner', 'Olu', 'Owner'], ['ada', 'Ada', 'Eze'], ['bola', 'Bola', 'Ade'], ['admin', 'Hadiza', 'Admin'], ['approver', 'Kemi', 'Cole'], ['second', 'Sade', 'Second'], ['talent', 'Tolu', 'Talent'], ['rival', 'Rita', 'Rival'], ['rivalStaff', 'Remi', 'Rival'], ['chief', 'Chidi', 'Chief']]) people[key] = await identity(`${key.toLowerCase()}@runs.example.test`, first, last);
    studio = await m.BillingPlan.create({ product_key: 'hr', plan_key: 'studio', version: 1, name: 'Studio', currency: 'NGN', base_amount_minor: 100000, seat_amount_minor: 0, included_seats: 50, max_seats: 50, trial_days: 0, grace_days: 7, features: require('../services/billing/domain').defaultFeatures(), visibility: 'internal', available: true });
    free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } });
    const found = async (name, owner) => { const response = await call('/organizations/setup', { body: { name }, as: owner }); assert.equal(response.status, 201, JSON.stringify(response)); return m.Organization.findByPk(response.data.organization.organization_id); };
    org = await found('Kora Studio', people.owner); other = await found('Rival Works', people.rival); big = await found('Big Works', people.chief);
    for (const each of [org, other, big]) await movePlan(each, studio);
    mine = await roles(org);
    const custom = (name, permission_keys) => m.Role.create({ organization_id: org.organization_id, product_key: 'hr', role_key: `custom_${name}`, name, is_system: false, permissions_managed: true, permission_keys });
    const officer = await custom('payroll_officer', ['hr.staff', 'hr.payroll.prepare']);
    await hire(org, people.owner, people.ada, mine.staff, { employee_id: 'KS-002', job_title: 'Designer' });
    await hire(org, people.owner, people.bola, officer, { employee_id: 'KS-003' }); await hire(org, people.owner, people.second, officer);
    await hire(org, people.owner, people.approver, await custom('payroll_approver', ['hr.staff', 'hr.payroll.approve']));
    await hire(org, people.owner, people.admin, mine.admin); await hire(org, people.owner, people.talent, mine.talent);
    await hire(other, people.rival, people.rivalStaff, (await roles(other)).staff);
    await switchTo(true);
    // Ada and Bola are paid; everyone else is left out until a test needs them.
    await pay(people.ada, { gross_minor: 30000000, tax_state: 'Lagos', tax_id: 'TIN-7788', pension_provider: 'Stanbic IBTC', pension_pin: 'PEN100200300' }); await account(people.ada, '0123456789');
    await pay(people.bola, { gross_minor: 100000000, annual_rent_minor: 300000000, nhf_enabled: true }); await account(people.bola, '1111111111');
    for (const key of ['owner', 'admin', 'approver', 'second']) await pay(people[key], { included: false });
  });
  after(async () => {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });

  test('a payroll starts as a draft with everyone included, worked out to the kobo from their saved pay', async () => {
    const run = await start(PERIOD);
    const { created_at, ...rest } = run;
    assert.ok(created_at);
    // Examples A and B of docs/payroll-examples.md.
    assert.deepEqual(rest, { id: run.id, period: PERIOD, status: 'draft', revision: 0, totals: { people: 2, gross_minor: 130000000, paye_minor: 3261200 + 13979000, pension_employee_minor: 2160000 + 7200000, pension_employer_minor: 2700000 + 9000000, nhf_minor: 1250000, net_minor: 24578800 + 77571000, wallet_people: 2, wallet_net_minor: 24578800 + 77571000 }, created_by: { user_id: people.bola.user_id, name: 'Bola Ade' }, preparer: null, submitted_at: null, returned: null, approver: null, approved_at: null, hold: null, payments: null, pay_again: null });
    const opened = await open(run.id);
    assert.deepEqual(opened.run, run);
    assert.deepEqual([opened.payslips.map((slip) => slip.name), opened.total, opened.problems, opened.out_of_date], [['Ada Eze', 'Bola Ade'], 2, [], false]);
    const { id, ...ada } = opened.payslips[0];
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(ada, {
      user_id: people.ada.user_id, name: 'Ada Eze', employee_id: 'KS-002', job_title: 'Designer', left: false, tax_state: 'Lagos', tax_id: 'TIN-7788', pension_provider: 'Stanbic IBTC', pension_pin: 'PEN100200300',
      monthly_gross_minor: 30000000, bank: { bank_name: 'Access Bank', last4: '6789', account_name: 'ADA EZE' }, paid_outside: false, one_off_items: [], days_override: null, days: { employed: 31, in_month: 31 },
      earnings: [['basic', 'Basic salary', 15000000], ['housing', 'Housing allowance', 6000000], ['transport', 'Transport allowance', 6000000], ['other', 'Other allowance', 3000000]].map(([key, label, amount_minor]) => ({ key, label, amount_minor, taxable: true })),
      deductions: [{ key: 'paye', label: 'PAYE tax', amount_minor: 3261200 }, { key: 'pension', label: 'Pension (your 8%)', amount_minor: 2160000 }],
      gross_minor: 30000000, paye_minor: 3261200, pension_employee_minor: 2160000, pension_employer_minor: 2700000, nhf_minor: 0, net_minor: 24578800,
      tax: { effective_from: '2026-01', taxable_minor: 30000000, rent_relief_minor: 0, annual_chargeable_minor: 334080000, annual_tax_minor: 39134400, monthly_tax_minor: 3261200, one_off_tax_minor: 0, minimum_wage_exempt: false, bands: [{ rate: 0, amount_minor: 80000000, tax_minor: 0 }, { rate: 15, amount_minor: 220000000, tax_minor: 33000000 }, { rate: 18, amount_minor: 34080000, tax_minor: 6134400 }] },
      paid_at: null, payment: null, revision: 0,
    });
    assert.doesNotMatch(JSON.stringify(opened), /0123456789|1111111111/, 'no whole account numbers');
    assert.equal((await m.PayrollPayslip.findByPk(id)).bank.account_number, '0123456789', 'the payslip itself keeps the number it will pay');
    // Search and pages.
    for (const [query, names, total] of [['?search=ks-003', ['Bola Ade'], 1], ['?search=EZE', ['Ada Eze'], 1], ['?page=2&size=1', ['Bola Ade'], 2], ['?search=nobody', [], 0]]) { const page = await open(run.id, people.approver, query); assert.deepEqual([page.payslips.map((slip) => slip.name), page.total], [names, total], query); }
    await refused(payroll(`/runs/${run.id}?search=${'x'.repeat(101)}`, { as: people.bola }), 400, 'PAYROLL_SEARCH_INVALID');
    assert.equal((await payroll(`/runs/${run.id}?size=101`, { as: people.bola })).status, 400);
  });

  test('one payroll a month, from the oldest tax rates to next month', async () => {
    await refused(payroll('/runs', { body: { period: PERIOD }, as: people.owner }), 409, 'PAYROLL_RUN_EXISTS');
    for (const period of ['2025-12', month(2), '2026-13', '2026-1', 202612, null, '']) await refused(payroll('/runs', { body: { period }, as: people.bola }), 400, 'PAYROLL_PERIOD_INVALID');
    // Two people press Start together: one payroll.
    const race = await Promise.all([people.bola, people.owner, people.second].map((as) => payroll('/runs', { body: { period: '2026-01' }, as })));
    assert.deepEqual(race.map((response) => response.code || response.status).sort(), [200, 'PAYROLL_RUN_EXISTS', 'PAYROLL_RUN_EXISTS']);
    const next = await start(month(1));
    const listed = await ok(payroll('/runs', { as: people.approver }));
    assert.equal(listed.total, 3); assert.deepEqual(listed.runs.map((run) => run.period), [...new Set([month(1), PERIOD, '2026-01'])].sort().reverse());
    assert.deepEqual(listed.runs.find((run) => run.id === next.id), next);
    const second = await ok(payroll('/runs?page=2&size=2', { as: people.approver }));
    assert.deepEqual([second.runs.length, second.total], [1, 3]);
    await clear();
  });

  test('preparers change payrolls, approvers read them, and nobody else sees them, here or elsewhere', async () => {
    const run = await start(PERIOD), slip = slipOf(await open(run.id), people.ada);
    const changes = [['/runs', 'POST', { period: PERIOD }], [`/runs/${run.id}/payslips/${slip.id}`, 'PUT', { ...slip }], ...['refresh', 'submit', 'cancel'].map((action) => [`/runs/${run.id}/${action}`, 'POST', { revision: 0 }])];
    const reads = ['/runs', `/runs/${run.id}`, `/payslips/${slip.id}/pdf`];
    for (const [path, method, body] of changes) for (const as of [people.approver, people.admin, people.ada, people.talent]) await refused(payroll(path, { method, body, as }), 403, 'PAYROLL_FORBIDDEN');
    for (const path of reads) { await ok(payroll(path, { as: people.approver })); for (const as of [people.admin, people.ada, people.talent]) await refused(payroll(path, { as }), 403, 'PAYROLL_FORBIDDEN'); }
    for (const as of [people.admin, people.ada]) await refused(act(run, 'return', { reason: 'x' }, as), 403, 'PAYROLL_FORBIDDEN');
    for (const path of ['/me/payslips', `/me/payslips/${slip.id}/pdf`]) await refused(payroll(path, { as: people.talent }), 403, 'PAYROLL_FORBIDDEN');
    // Another organization's super admin: its own list is empty, and every ID here is unknown there.
    assert.deepEqual(await ok(payroll('/runs', { as: people.rival, organization: other })), { runs: [], total: 0 });
    await refused(payroll(`/runs/${run.id}`, { as: people.rival, organization: other }), 404, 'PAYROLL_RUN_NOT_FOUND');
    for (const action of ['refresh', 'submit', 'return', 'cancel']) await refused(act(run, action, { reason: 'x' }, people.rival, other), 404, 'PAYROLL_RUN_NOT_FOUND');
    await refused(payroll(`/payslips/${slip.id}/pdf`, { as: people.rival, organization: other }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    const theirs = await start(PERIOD, people.rival, other);
    await refused(payroll(`/runs/${theirs.id}/payslips/${slip.id}`, { method: 'PUT', body: slip, as: people.rival, organization: other }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    await refused(payroll(`/runs/${run.id}/payslips/${slip.id}`, { method: 'PUT', body: slip, as: people.rival, organization: other }), 404, 'PAYROLL_RUN_NOT_FOUND');
    for (const id of [randomUUID(), 'nothing']) { await refused(payroll(`/runs/${id}`, { as: people.bola }), 404, 'PAYROLL_RUN_NOT_FOUND'); await refused(edit(run, { ...slip, id }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND'); await refused(payroll(`/payslips/${id}/pdf`, { as: people.bola }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND'); }
    assert.equal((await payroll('/runs', { as: people.rival, organization: org })).status, 403);
    await clear();
  });

  test('a payslip takes one-off items, other days and paid outside, and only the version the person saw', async () => {
    const run = await start(PERIOD), slip = slipOf(await open(run.id), people.ada);
    const bonus = { kind: 'allowance', label: ' Bonus ', amount_minor: 30000000, taxable: true };
    const { payslip, run: after } = await ok(edit(run, slip, { one_off_items: [bonus] }));
    // Example E.
    assert.deepEqual([payslip.gross_minor, payslip.paye_minor, payslip.net_minor, payslip.tax.one_off_tax_minor, payslip.revision], [60000000, 8661200, 49178800, 5400000, 1]);
    assert.deepEqual(payslip.one_off_items, [{ id: payslip.one_off_items[0].id, ...bonus, label: 'Bonus' }]);
    assert.equal(after.revision, 1); assert.equal(after.totals.net_minor, run.totals.net_minor + 24600000);
    assert.deepEqual(slipOf(await open(run.id), people.ada), payslip);
    await refused(edit(run, slip, {}), 409, 'PAYROLL_CHANGED'); await refused(edit(run, payslip, { revision: undefined }), 409, 'PAYROLL_CHANGED');
    for (const bad of [{ days_override: 32 }, { days_override: -1 }, { days_override: 1.5 }, { days_override: undefined }, { paid_outside: 'yes' }, { one_off_items: null }, { one_off_items: [{ ...bonus, amount_minor: 0 }] }, { one_off_items: [{ ...bonus, amount_minor: 1.5 }] }, { one_off_items: [{ ...bonus, label: 'x'.repeat(81) }] }, { one_off_items: [{ ...bonus, kind: 'gift' }] }, { one_off_items: Array(21).fill(bonus) }]) await refused(edit(run, payslip, bad), 400, 'PAYROLL_PAYSLIP_INVALID');
    const outside = await ok(edit(run, payslip, { one_off_items: [], days_override: 0, paid_outside: true }));
    assert.deepEqual([outside.payslip.gross_minor, outside.payslip.days, outside.run.totals.wallet_people, outside.run.totals.wallet_net_minor], [0, { employed: 0, in_month: 31 }, 1, 77571000]);
    // Two people save the same payslip together: one wins. Different payslips don't get in each other's way.
    const same = await Promise.all([edit(run, outside.payslip, { days_override: 10 }), edit(run, outside.payslip, { days_override: 20 }, people.second)]);
    assert.deepEqual(same.map((response) => response.status).sort(), [200, 409]);
    const now = await open(run.id);
    for (const response of await Promise.all([edit(run, slipOf(now, people.ada), { days_override: null, paid_outside: false }), edit(run, slipOf(now, people.bola), { days_override: 31 }, people.second)])) assert.equal(response.status, 200);
    const end = await open(run.id);
    assert.equal(end.run.totals.net_minor, run.totals.net_minor); assert.equal(end.run.revision, now.run.revision + 2);
    assert.deepEqual((await audits({ action: 'payroll.payslip_updated' })).slice(0, 2).map((row) => [row.target_id, row.changes]), [[slip.id, { period: PERIOD, user_id: people.ada.user_id, changed_fields: ['one_off_items'] }], [slip.id, { period: PERIOD, user_id: people.ada.user_id, changed_fields: ['one_off_items', 'days_override', 'paid_outside'] }]]);
    await clear();
  });

  test('someone who joins or leaves part-way is paid their days; someone not employed that month is not there', async () => {
    await pay(people.ada, { pay_from: '2026-12-16' }); await pay(people.bola, { pay_until: '2026-12-10' });
    const run = await start(PERIOD), opened = await open(run.id);
    // Example F.
    const ada = slipOf(opened, people.ada);
    assert.deepEqual([ada.days, ada.gross_minor, ada.pension_employee_minor, ada.paye_minor, ada.net_minor], [{ employed: 16, in_month: 31 }, 15483871, 1114839, 1155355, 13213677]);
    assert.deepEqual(slipOf(opened, people.bola).days, { employed: 10, in_month: 31 });
    assert.deepEqual((await open((await start('2026-11')).id)).payslips.map((slip) => slip.name), ['Bola Ade'], 'Ada had not started');
    if (month(1) > PERIOD) assert.deepEqual((await open((await start(month(1))).id)).payslips.map((slip) => slip.name), ['Ada Eze'], 'Bola had finished');
    await pay(people.ada, { pay_from: null }); await pay(people.bola, { pay_until: null });
    await clear();
  });

  test('a draft keeps what it was made with until a refresh, which keeps the edits', async () => {
    const run = await start(PERIOD); let opened = await open(run.id);
    const [ada, bola] = [people.ada, people.bola].map((user) => slipOf(opened, user));
    const item = { kind: 'deduction', label: 'Loan', amount_minor: 500000, taxable: false };
    await ok(edit(run, ada, { one_off_items: [item], days_override: 30 })); await ok(edit(run, bola, { paid_outside: true }));
    // Everything live moves on.
    await pay(people.ada, { gross_minor: 31000000 }); await account(people.ada, '2222222222'); await pay(people.second, { included: true, gross_minor: 7000000 });
    await m.PayrollOrganizationSettings.create({ organization_id: org.organization_id, basic_bp: 6000, housing_bp: 2000, transport_bp: 2000, other_bp: 0, pension_enabled: false });
    opened = await open(run.id);
    assert.equal(opened.out_of_date, true); assert.equal(opened.total, 2);
    assert.deepEqual([slipOf(opened, people.ada).monthly_gross_minor, slipOf(opened, people.ada).bank.last4], [30000000, '6789']);
    // An edit works from the draft's own salary, not the live one.
    const edited = (await ok(edit(run, slipOf(opened, people.ada), { days_override: 31 }))).payslip;
    assert.equal(edited.gross_minor, 30000000);
    await ok(edit(run, edited, { days_override: 30 }));
    const { run: current } = await open(run.id);
    await refused(act(current, 'submit'), 409, 'PAYROLL_OUT_OF_DATE');
    await refused(act(run, 'refresh'), 409, 'PAYROLL_CHANGED');
    const refreshed = await ok(act(current, 'refresh'));
    opened = await open(run.id);
    assert.deepEqual([opened.run, opened.out_of_date, opened.payslips.map((slip) => slip.name)], [refreshed, false, ['Sade Second', 'Ada Eze', 'Bola Ade']], 'whoever has a problem comes first');
    assert.deepEqual(problems(opened), [['Sade Second', 'missing_bank']]);
    const fresh = slipOf(opened, people.ada);
    assert.deepEqual([fresh.id, fresh.monthly_gross_minor, fresh.gross_minor, fresh.bank.last4, fresh.days_override, fresh.one_off_items.map(({ label }) => label), fresh.pension_employee_minor], [ada.id, 31000000, 30000000, '2222', 30, ['Loan'], 0]);
    assert.equal(slipOf(opened, people.bola).paid_outside, true, "the preparer's choice stays");
    // Someone left out drops out of the draft; an edited payslip saved against the old version is refused.
    await pay(people.second, { included: false });
    const again = await ok(act(refreshed, 'refresh'));
    assert.deepEqual([again.totals.people, (await open(run.id)).total], [2, 2]);
    await refused(edit(run, ada, {}), 409, 'PAYROLL_CHANGED');
    // Clearing the choice follows the person's saved setting again.
    await pay(people.bola, { paid_outside: true });
    const followed = await ok(act(again, 'refresh')); await pay(people.bola, { paid_outside: false });
    await ok(act(followed, 'refresh'));
    assert.equal(slipOf(await open(run.id), people.bola).paid_outside, false);
    assert.deepEqual((await audits({ action: 'payroll.run_refreshed' })).map((row) => row.changes)[0], { period: PERIOD, added: 1, changed: 2, removed: 0 });
    await m.PayrollOrganizationSettings.destroy({ where: { organization_id: org.organization_id } });
    await pay(people.ada, { gross_minor: 30000000 }); await account(people.ada, '0123456789');
    await clear();
  });

  test('problems name each person and block submitting until they are fixed', async () => {
    const { problemsOf, PAYOUT_LIMIT_MINOR } = require('../services/payroll/runs');
    const at = (net_minor, change = {}) => problemsOf({ person: { name: 'X', gross_minor: 1 }, bank: {}, paid_outside: false, net_minor: String(net_minor), ...change }).map(({ code }) => code);
    assert.equal(PAYOUT_LIMIT_MINOR, 100000000);
    assert.deepEqual([at(100000000), at(100000001), at(100000001, { paid_outside: true }), at(0), at(-1)], [[], ['over_limit'], [], [], ['negative_net']]);

    await pay(people.owner, { included: true, gross_minor: 200000000, paid_outside: false }); await account(people.owner, '3333333333'); // net over ₦1,000,000
    await pay(people.second, { included: true, gross_minor: 5000000, recurring_items: [{ id: 'loan', kind: 'deduction', label: 'Loan', amount_minor: 9000000, taxable: false }] }); await account(people.second, '4444444444');
    await m.PayrollPerson.destroy({ where: { user_id: people.admin.user_id } }); // nothing saved: on the payroll, without pay or bank
    let run = await start(PERIOD); let opened = await open(run.id);
    assert.deepEqual(problems(opened).sort(), [['Hadiza Admin', 'missing_bank'], ['Hadiza Admin', 'missing_pay'], ['Olu Owner', 'over_limit'], ['Sade Second', 'negative_net']]);
    assert.deepEqual(opened.payslips.map((slip) => slip.name), ['Hadiza Admin', 'Olu Owner', 'Sade Second', 'Ada Eze', 'Bola Ade']);
    for (const problem of opened.problems) { assert.ok(problem.message.startsWith(problem.name)); assert.equal(problem.payslip_id, opened.payslips.find((slip) => slip.user_id === problem.user_id).id); }
    assert.deepEqual((await refused(act(run, 'submit'), 422, 'PAYROLL_HAS_PROBLEMS')).problems, opened.problems);
    run = (await ok(edit(run, slipOf(opened, people.owner), { paid_outside: true }))).run;
    run = (await ok(edit(run, slipOf(opened, people.second), { one_off_items: [{ kind: 'allowance', label: 'Refund', amount_minor: 9000000, taxable: false }] }))).run;
    assert.deepEqual(problems(await open(run.id)).map(([name]) => name), ['Hadiza Admin', 'Hadiza Admin']);
    await pay(people.admin, { included: false });
    run = await ok(act(run, 'refresh'));
    assert.equal((await ok(act(run, 'submit'))).status, 'submitted');
    for (const key of ['owner', 'second']) await pay(people[key], { included: false, recurring_items: [] });
    await clear();
    // Nobody at all.
    for (const key of ['ada', 'bola']) await pay(people[key], { included: false });
    const empty = await start(PERIOD);
    assert.equal(empty.totals.people, 0); assert.equal(empty.totals.net_minor, 0);
    await refused(act(empty, 'submit'), 422, 'PAYROLL_EMPTY');
    for (const key of ['ada', 'bola']) await pay(people[key], { included: true });
    await clear();
  });

  test('submitting freezes the payroll, tells the approvers and records the preparer', async () => {
    const run = await start(PERIOD);
    await refused(act(run, 'submit', { revision: undefined }), 409, 'PAYROLL_CHANGED');
    // Submitted twice at once: once.
    const race = await Promise.all([act(run, 'submit'), act(run, 'submit', {}, people.owner)]);
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
    const submitted = race.find((response) => response.status === 200).data;
    const preparer = submitted.preparer.user_id === people.owner.user_id ? people.owner : people.bola;
    assert.equal(submitted.status, 'submitted'); assert.ok(submitted.submitted_at); assert.equal(submitted.revision, 1);
    const told = await notices('payroll.submitted');
    const last = told.filter((row) => row.action_url.endsWith(run.id));
    assert.deepEqual(last.map((row) => row.user_id).sort(), [people.owner, people.approver].filter((user) => user !== preparer).map((user) => user.user_id).sort());
    assert.deepEqual([last[0].organization_id, last[0].message, last[0].action_url], [org.organization_id, 'The payroll for December 2026 is waiting for approval.', `/admin/payroll/runs/${run.id}`]);
    const before = await open(run.id);
    // Everything live changes afterwards; the payroll doesn't.
    await pay(people.ada, { gross_minor: 99900000, tax_id: 'NEW' }); await account(people.ada, '2222222222'); await m.HRProfile.update({ job_title: 'Director' }, { where: { user_id: people.ada.user_id } });
    assert.deepEqual(await open(run.id), before); assert.equal(before.out_of_date, false);
    assert.equal((await m.PayrollPayslip.findByPk(slipOf(before, people.ada).id)).bank.account_number, '0123456789');
    await refused(edit(run, slipOf(before, people.ada), { days_override: 1 }), 409, 'PAYROLL_WRONG_STATUS');
    for (const action of ['refresh', 'submit']) await refused(act(submitted, action), 409, 'PAYROLL_WRONG_STATUS');
    await pay(people.ada, { gross_minor: 30000000, tax_id: 'TIN-7788' }); await account(people.ada, '0123456789'); await m.HRProfile.update({ job_title: 'Designer' }, { where: { user_id: people.ada.user_id } });
    await clear();
    // An edit and a submit at once: whichever is first, the other is told to reload, and what is frozen adds up.
    const next = await start(PERIOD), slip = slipOf(await open(next.id), people.ada);
    const [edited, sent] = await Promise.all([edit(next, slip, { days_override: 1 }), act(next, 'submit')]);
    assert.deepEqual([edited.status, sent.status].sort(), [200, 409]);
    const { run: after, payslips } = await open(next.id);
    assert.equal(after.totals.net_minor, payslips.reduce((sum, row) => sum + row.net_minor, 0));
    await clear();
  });

  test('an approver returns a payroll with a reason; its preparer pulls it back without one', async () => {
    const run = await ok(act(await start(PERIOD), 'submit'));
    await refused(act(run, 'return', { reason: 'Mine to fix' }, people.second), 403, 'PAYROLL_FORBIDDEN');
    for (const reason of [undefined, '  ', 7, 'x'.repeat(501)]) await refused(act(run, 'return', { reason }, people.approver), 400, 'PAYROLL_REASON_INVALID');
    await refused(act(run, 'return', { reason: 'x', revision: 0 }, people.approver), 409, 'PAYROLL_CHANGED');
    const returned = await ok(act(run, 'return', { reason: ' Ada is owed 5,000 more ' }, people.approver));
    assert.equal(returned.status, 'draft'); assert.equal(returned.preparer.name, 'Bola Ade');
    assert.deepEqual({ ...returned.returned, at: null }, { by: { user_id: people.approver.user_id, name: 'Kemi Cole' }, at: null, reason: 'Ada is owed 5,000 more' });
    const [told, ...rest] = await notices('payroll.returned');
    assert.deepEqual([told.user_id, told.action_url, rest.length], [people.bola.user_id, `/admin/payroll/runs/${run.id}`, 0]); assert.doesNotMatch(told.message, /5,000/);
    await refused(act(returned, 'return', { reason: 'Again' }, people.approver), 409, 'PAYROLL_WRONG_STATUS');
    // Someone else submits it: they are the preparer now.
    const again = await ok(act(returned, 'submit', {}, people.second));
    assert.deepEqual([again.preparer.name, again.returned], ['Sade Second', null]);
    await refused(act(again, 'return', {}, people.bola), 403, 'PAYROLL_FORBIDDEN');
    const pulled = await ok(act(again, 'return', {}, people.second));
    assert.deepEqual([pulled.status, pulled.returned.by.name, pulled.returned.reason], ['draft', 'Sade Second', null]);
    assert.equal((await notices('payroll.returned')).length, 1, 'nobody is told about their own change');
    // Cancelling is final, and frees the month.
    const cancelled = await ok(act(await ok(act(pulled, 'submit')), 'cancel'));
    assert.equal(cancelled.status, 'cancelled');
    for (const action of ['submit', 'return', 'cancel', 'refresh']) await refused(act(cancelled, action, { reason: 'x' }), 409, 'PAYROLL_WRONG_STATUS');
    assert.notEqual((await start(PERIOD)).id, run.id);
    // Nothing moves once money does.
    await m.PayrollRun.update({ status: 'cancelled' }, { where: { status: 'draft' } });
    const paying = await ok(act(await start(PERIOD), 'submit')); await m.PayrollRun.update({ status: 'paying' }, { where: { run_id: paying.id } });
    for (const action of ['submit', 'return', 'cancel', 'refresh']) await refused(act(paying, action, { reason: 'x' }), 409, 'PAYROLL_WRONG_STATUS');
    await clear();
  });

  test('someone who left is still paid their last month, and only that', async () => {
    const leave = async (first, setup, how = 'removed', organization = org, owner = people.owner) => {
      const user = await identity(`${first.toLowerCase()}@leavers.example.test`, first, 'Leaver');
      const membership = await hire(organization, owner, user, (await roles(organization)).staff);
      if (setup) { await pay(user, { gross_minor: 30000000, ...setup }, organization); await account(user, '5555555555', organization); }
      if (how === 'revoked') await m.ProductAssignment.update({ status: 'revoked' }, { where: { organization_id: organization.organization_id, membership_id: membership.membership_id } });
      else if (how === 'hr') await membership.update({ status: 'removed' }).then(() => m.HRProfile.update({ archived_at: new Date(), deleted_at: new Date() }, { where: { membership_id: membership.membership_id } }));
      else if (how) await ok(call(`/organizations/${organization.organization_id}/members/${membership.membership_id}`, { method: 'PATCH', body: { status: how }, as: owner }));
      return Object.assign(user, { membership });
    };
    const thisMonth = month(0), lastMonth = month(-1), earlier = (await ok(payroll('/people', { as: people.bola }))).summary;
    const done = await leave('Dan', { pay_until: `${thisMonth}-10` }); const open_ended = await leave('Femi', {}, 'hr'); await leave('Gina', { pay_until: `${lastMonth}-01` }, 'suspended');
    await leave('Hana', { pay_until: `${month(-2)}-28` }); const ike = await leave('Ike', { included: false }); await leave('Jide', null);
    const active = await leave('Kola', { pay_until: `${lastMonth}-20` }, null);
    const erased = await leave('Lola', {}); await m.User.unscoped().update({ purge_after: new Date(Date.now() + 1e9) }, { where: { user_id: erased.user_id } });
    await leave('Rema', {}, 'removed', other, people.rival);

    const listed = await ok(payroll('/people?search=leaver', { as: people.bola }));
    assert.deepEqual(listed.people.map((row) => [row.name, row.left]), [['Dan Leaver', true], ['Femi Leaver', true], ['Gina Leaver', true], ['Ike Leaver', true], ['Kola Leaver', false]], 'saved and not long gone; Ike is left out of payrolls, and HR can undo that');
    assert.equal((await ok(payroll('/people?search=ada', { as: people.bola }))).people[0].left, false);
    assert.equal(listed.summary.ready, earlier.ready + 1, 'only Dan can be paid this month: Femi has no last day, Gina and Kola finished last month');
    assert.equal(listed.summary.monthly_gross_minor, earlier.monthly_gross_minor + 30000000);
    // A bank change they asked for before leaving can still be decided, and is where their last pay goes.
    const waiting = await m.PayrollBankAccount.create({ organization_id: org.organization_id, user_id: done.user_id, bank_code: '000014', bank_name: 'Access Bank', account_number: '7777777777', account_name: 'DAN LEAVER', status: 'pending', requested_by_user_id: done.user_id });
    assert.deepEqual((await ok(payroll('/bank-changes', { as: people.approver }))).map((change) => [change.id, change.name]), [[waiting.account_id, 'Dan Leaver']]);
    await ok(payroll(`/bank-changes/${waiting.account_id}`, { body: { action: 'approve' }, as: people.approver }));

    // Losing HR access is leaving too: nobody without it is paid a full month unnoticed.
    const revoked = await leave('Musa', {}, 'revoked');
    assert.equal((await ok(payroll('/people?search=musa', { as: people.bola }))).people[0].left, true);
    await pay(revoked, { included: false });
    // Once left out for a month or more, they go for good.
    for (const [table, key] of [['organization_memberships', 'user_id'], ['payroll_people', 'user_id']]) await db.query(`UPDATE "${schema}".${table} SET updated_at = now() - interval '70 days' WHERE ${key} = :id`, { replacements: { id: ike.user_id } });
    assert.equal((await ok(payroll('/people?search=ike', { as: people.bola }))).total, 0);

    let run = await start(thisMonth), opened = await open(run.id);
    assert.deepEqual(opened.payslips.map((slip) => [slip.name, slip.left]), [['Femi Leaver', true], ['Ada Eze', false], ['Bola Ade', false], ['Dan Leaver', true]], 'Gina and Kola finished last month');
    assert.equal(slipOf(opened, done).days.employed, 10); assert.equal(slipOf(opened, done).bank.last4, '7777');
    assert.deepEqual(opened.problems.map(({ name, code, message }) => [name, code, message.includes('last day of pay')]), [['Femi Leaver', 'missing_last_day', true]]);
    await refused(act(run, 'submit'), 422, 'PAYROLL_HAS_PROBLEMS');
    if (lastMonth >= '2026-01') assert.deepEqual((await open((await start(lastMonth)).id)).payslips.map((slip) => slip.name).sort(), ['Ada Eze', 'Bola Ade', 'Dan Leaver', 'Femi Leaver', 'Gina Leaver', 'Kola Leaver']);
    // HR sets the last day after removing them.
    const { people: [row] } = await ok(payroll('/people?search=femi', { as: people.bola }));
    await ok(payroll(`/people/${open_ended.user_id}`, { method: 'PUT', body: { ...row.setup, pay_until: `${thisMonth}-05` }, as: people.bola }));
    run = await ok(act(run, 'refresh')); opened = await open(run.id);
    assert.deepEqual([opened.problems, slipOf(opened, open_ended).days.employed], [[], 5]);
    run = await ok(act(run, 'submit'));
    // They have no way in themselves; HR can open their payslip.
    for (const path of ['/me/payslips', `/me/payslips/${slipOf(opened, done).id}/pdf`, '/me/bank-account']) assert.equal((await payroll(path, { as: done })).status, 403);
    assert.match((await payroll(`/payslips/${slipOf(opened, done).id}/pdf`, { as: people.approver })).text, /Dan Leaver/);
    // Leaving after the payroll was submitted changes nothing in it; leaving a draft asks for a refresh.
    const before = await open(run.id);
    await ok(call(`/organizations/${org.organization_id}/members/${(await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: people.ada.user_id } })).membership_id}`, { method: 'PATCH', body: { status: 'suspended' }, as: people.owner }));
    assert.deepEqual(await open(run.id), before);
    const next = await start(month(1));
    assert.deepEqual(problems(await open(next.id)), [['Ada Eze', 'missing_last_day']]);
    // Or HR leaves them out.
    await pay(people.ada, { included: false });
    assert.equal((await open(next.id)).out_of_date, true);
    assert.deepEqual((await open((await ok(act(next, 'refresh'))).id)).payslips.map((slip) => slip.name), ['Bola Ade']);
    // Leaving out someone who has left can be undone.
    const { people: [dan] } = await ok(payroll('/people?search=dan', { as: people.bola }));
    const change = (setup) => ok(payroll(`/people/${done.user_id}`, { method: 'PUT', body: setup, as: people.bola }));
    const out = await change({ ...dan.setup, included: false });
    assert.equal((await ok(payroll('/people?search=dan', { as: people.bola }))).people[0].setup.included, false);
    await change({ ...out, included: true });
    // People with a payroll role who left are told nothing.
    const theirs = await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: people.approver.user_id } });
    await pay(people.approver, { included: true, gross_minor: 30000000, pay_until: `${thisMonth}-01` }); await theirs.update({ status: 'suspended' });
    await clear();
    const kemi = (await notices('payroll.submitted')).filter((notice) => notice.user_id === people.approver.user_id).length;
    await pay(people.ada, { included: true, pay_until: `${month(0)}-15` });
    await account(people.approver, '6666666666');
    await ok(act(await start(thisMonth), 'submit'));
    assert.equal((await notices('payroll.submitted')).filter((notice) => notice.user_id === people.approver.user_id).length, kemi);
    // Back to where the other tests expect things.
    await theirs.update({ status: 'active' }); await pay(people.approver, { included: false, pay_until: null }); await pay(people.ada, { pay_until: null });
    await m.OrganizationMembership.update({ status: 'active' }, { where: { organization_id: org.organization_id, user_id: people.ada.user_id } });
    for (const user of [done, open_ended, active]) await pay(user, { included: false });
    await m.PayrollPerson.update({ included: false }, { where: { user_id: (await m.User.findAll({ where: { last_name: 'Leaver' } })).map((user) => user.user_id) } });
    await clear();
  });

  test('payslip PDFs: HR opens any of its own organization; a person only their own, once settled', async () => {
    const run = await start(PERIOD), slips = await open(run.id), ada = slipOf(slips, people.ada), bola = slipOf(slips, people.bola);
    const pdf = (slip, as) => payroll(`/payslips/${slip.id}/pdf`, { as }), own = (slip, as = people.ada) => payroll(`/me/payslips/${slip.id}/pdf`, { as });
    const file = await pdf(ada, people.approver);
    assert.deepEqual([file.status, file.disposition, file.cache], [200, 'inline; filename="Payslip 2026-12 Ada Eze.pdf"', 'no-store']);
    for (const text of ['Kora Studio', 'Payslip, December 2026', 'Ada Eze', '₦245,788.00', 'account ending 6789', 'Draft']) assert.ok(file.text.includes(text), text);
    assert.doesNotMatch(file.text, /0123456789/);
    const listOf = (as) => ok(payroll('/me/payslips', { as }));
    const settle = (status, paid = []) => Promise.all([m.PayrollRun.update({ status, preparer_user_id: people.bola.user_id }, { where: { run_id: run.id } }), m.PayrollPayslip.update({ paid_at: null }, { where: { run_id: run.id } }).then(() => m.PayrollPayslip.update({ paid_at: new Date('2026-12-28T09:00:00Z') }, { where: { payslip_id: paid.map((slip) => slip.id) } }))]);
    for (const [status, paid] of [['draft', []], ['submitted', []], ['paying', [ada]], ['part_paid', [bola]], ['cancelled', [ada]]]) {
      await settle(status, paid);
      assert.deepEqual(await listOf(people.ada), [], status); await refused(own(ada), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    }
    await settle('part_paid', [ada]);
    assert.deepEqual(await listOf(people.ada), [{ id: ada.id, period: PERIOD, gross_minor: 30000000, net_minor: 24578800, paid_outside: false, paid_at: '2026-12-28T09:00:00.000Z' }]);
    assert.deepEqual(await listOf(people.bola), [], 'his transfer failed');
    assert.ok((await own(ada)).text.includes('Paid on 28 December 2026'));
    // Nobody opens anyone else's as their own, not even HR; other organizations see nothing.
    for (const as of [people.owner, people.bola, people.admin]) await refused(own(ada, as), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    await refused(own(bola), 404, 'PAYROLL_PAYSLIP_NOT_FOUND'); await refused(own({ id: 'nothing' }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    await refused(payroll(`/me/payslips/${ada.id}/pdf`, { as: people.rivalStaff, organization: other }), 404, 'PAYROLL_PAYSLIP_NOT_FOUND');
    // Paid outside: settled with the payroll.
    await m.PayrollPayslip.update({ paid_outside: true }, { where: { payslip_id: bola.id } });
    assert.deepEqual((await listOf(people.bola)).map((row) => [row.id, row.paid_outside, row.paid_at]), [[bola.id, true, null]]);
    assert.ok((await own(bola, people.bola)).text.includes('Paid outside STECHAD'));
    // Without the plan or the switch, people keep their own payslips and HR's pages close.
    await movePlan(org, free);
    await refused(payroll('/runs', { as: people.bola }), 403, 'FEATURE_NOT_ENTITLED'); await refused(pdf(ada, people.bola), 403, 'FEATURE_NOT_ENTITLED');
    assert.equal((await listOf(people.ada)).length, 1); assert.equal((await own(ada)).status, 200);
    await movePlan(org, studio); await switchTo(false);
    for (const path of ['/runs', `/runs/${run.id}`]) await refused(payroll(path, { as: people.bola }), 403, 'PAYROLL_OFF');
    assert.equal((await listOf(people.ada)).length, 1); assert.equal((await own(ada)).status, 200);
    await switchTo(true);
    await clear();
  });

  test('the database itself keeps one payroll a month, whole kobo, members only and a known preparer', async () => {
    const run = await start(PERIOD), { payslips: [slip] } = await open(run.id);
    const base = { organization_id: org.organization_id, period: PERIOD, created_by_user_id: people.bola.user_id };
    await assert.rejects(m.PayrollRun.create(base), { name: 'SequelizeUniqueConstraintError' });
    await assert.rejects(m.PayrollRun.create({ ...base, period: '2026-05', created_by_user_id: people.rivalStaff.user_id }), { name: 'SequelizeForeignKeyConstraintError' });
    for (const bad of [{ status: 'submitted' }, { status: 'lost' }, { period: '2026-5' }, { period: '2026-13' }]) await assert.rejects(m.PayrollRun.create({ ...base, period: '2026-05', ...bad }), JSON.stringify(bad));
    const row = (await m.PayrollPayslip.findByPk(slip.id)).get();
    await assert.rejects(m.PayrollPayslip.create({ ...row, payslip_id: randomUUID() }), { name: 'SequelizeUniqueConstraintError' });
    await assert.rejects(m.PayrollPayslip.create({ ...row, payslip_id: randomUUID(), user_id: people.rivalStaff.user_id }), { name: 'SequelizeForeignKeyConstraintError' });
    const theirs = await m.PayrollRun.create({ organization_id: other.organization_id, period: '2026-05', created_by_user_id: people.rival.user_id });
    await assert.rejects(m.PayrollPayslip.create({ ...row, payslip_id: randomUUID(), run_id: theirs.run_id, user_id: people.admin.user_id }), { name: 'SequelizeForeignKeyConstraintError' });
    await clear();
  });

  test('500 people are started, refreshed and submitted in a few seconds, with no query per person', async () => {
    const inside = { bind: [big.organization_id, (await roles(big)).staff.role_id] };
    const t = (name) => `"${schema}"."${name}"`;
    await db.query(`WITH made AS (INSERT INTO ${t('users')} (user_id, email, first_name, last_name, is_active, is_verified, created_at, updated_at) SELECT gen_random_uuid(), 'person' || n || '@big.example.test', 'Person', LPAD(n::text, 3, '0'), true, true, now(), now() FROM generate_series(1, 499) n RETURNING user_id),
      members AS (INSERT INTO ${t('organization_memberships')} (membership_id, organization_id, user_id, membership_role, status, created_at, updated_at) SELECT gen_random_uuid(), $1, user_id, 'member', 'active', now(), now() FROM made RETURNING membership_id, user_id),
      profiles AS (INSERT INTO ${t('hr_profiles')} (hr_profile_id, organization_id, membership_id, user_id, role_id, created_at, updated_at) SELECT gen_random_uuid(), $1, membership_id, user_id, $2, now(), now() FROM members RETURNING membership_id, user_id)
      INSERT INTO ${t('product_assignments')} (assignment_id, organization_id, product_key, activation_id, membership_id, user_id, role_id, status, created_at, updated_at) SELECT gen_random_uuid(), $1, 'hr', (SELECT activation_id FROM ${t('organization_products')} WHERE organization_id = $1 AND product_key = 'hr'), membership_id, user_id, $2, 'active', now(), now() FROM profiles`, inside);
    await db.query(`INSERT INTO ${t('payroll_people')} (organization_id, user_id, gross_minor, recurring_items) SELECT organization_id, user_id, 30000000, '[{"id":"data","kind":"allowance","label":"Data","amount_minor":500000,"taxable":true}]' FROM ${t('hr_profiles')} WHERE organization_id = $1`, { bind: [big.organization_id] });
    await db.query(`INSERT INTO ${t('payroll_bank_accounts')} (account_id, organization_id, user_id, bank_code, bank_name, account_number, account_name, status, requested_by_user_id) SELECT gen_random_uuid(), organization_id, user_id, '000014', 'Access Bank', '0123456789', 'PERSON', 'active', user_id FROM ${t('hr_profiles')} WHERE organization_id = $1`, { bind: [big.organization_id] });
    const measured = async (name, work) => {
      let queries = 0; const began = Date.now(); db.options.logging = () => { queries += 1; };
      const result = await work(); db.options.logging = false;
      assert.ok(queries < 80, `${name} ran ${queries} queries`); assert.ok(Date.now() - began < 5000, `${name} took ${Date.now() - began} ms`);
      return result;
    };
    const as = people.chief;
    let run = await measured('create', () => start(PERIOD, as, big));
    assert.equal(run.totals.people, 500); assert.equal(run.totals.gross_minor, 500 * 30500000);
    await m.PayrollPerson.update({ gross_minor: 31000000 }, { where: { organization_id: big.organization_id } });
    run = await measured('refresh', () => ok(act(run, 'refresh', {}, as, big)));
    assert.equal(run.totals.gross_minor, 500 * 31500000); assert.equal(await m.PayrollPayslip.count({ where: { run_id: run.id } }), 500);
    const page = await measured('open', () => ok(payroll(`/runs/${run.id}?page=5&size=100`, { as, organization: big })));
    assert.deepEqual([page.payslips.length, page.total, page.out_of_date], [100, 500, false]);
    run = await measured('submit', () => ok(act(run, 'submit', {}, as, big)));
    assert.equal(run.status, 'submitted');
  });

  test('audits and notices say what happened, never pay, reasons or bank details', async () => {
    const rows = await audits({ organization_id: org.organization_id });
    for (const action of ['run_created', 'payslip_updated', 'run_refreshed', 'run_submitted', 'run_returned', 'run_cancelled']) assert.ok(rows.some((row) => row.action === `payroll.${action}`), action);
    assert.deepEqual(rows.filter((row) => /^payroll(?!\.)/.test(row.action)), [], 'the generic model audits skip payroll');
    const recorded = JSON.stringify([rows.filter((row) => row.action.startsWith('payroll.')).map((row) => row.changes), (await m.Notification.findAll()).map((row) => [row.title, row.message, row.metadata])]);
    assert.doesNotMatch(recorded.replace(/[0-9a-f-]{36}/g, ''), /\d{5,}|5,000|TIN-|PEN1|Bonus|Loan|Access Bank/);
  });

  test('startup accepts the new tables, and purging an organization erases its payrolls only', async () => {
    const report = await require('../services/tenancyReadiness').assertTenancyReady(db);
    assert.equal(report.ok, true); assert.deepEqual(report.unclassifiedTables, []);
    const theirs = await m.PayrollRun.count({ where: { organization_id: big.organization_id } });
    assert.ok(await m.PayrollPayslip.count({ where: { organization_id: org.organization_id } }) > 0);
    await m.Organization.update({ status: 'archived', purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: org.organization_id } });
    assert.ok(await require('../services/organizationPurge').purge(org.organization_id));
    for (const model of [m.PayrollRun, m.PayrollPayslip]) assert.equal(await model.count({ where: { organization_id: org.organization_id } }), 0, model.name);
    assert.equal(await m.PayrollRun.count({ where: { organization_id: big.organization_id } }), theirs); assert.equal(await m.PayrollPayslip.count({ where: { organization_id: big.organization_id } }), 500);
  });
}
