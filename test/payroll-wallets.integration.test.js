// HR Payroll slice 3 over HTTP and PostgreSQL, with a local stand-in for Fairsure that keeps wallets and, like the
// real one, answers with the director's full BVN and NIN: applications, their documents, STECHAD's review, opening
// a wallet exactly once whatever goes wrong, what the organization sees, freezing, and who may do any of it.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll wallets HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `payroll_wallets_${randomUUID().replaceAll('-', '')}`;
  // One connection (production has two): a query left out of its transaction, or a transaction held open while
  // Fairsure, storage or email is called, hangs here.
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 1, min: 0, acquire: 15000 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const stub = (name, exports) => { const file = require.resolve(name); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  stub('../config/database', db);
  process.env.NODE_ENV = 'test';
  for (const flag of ['BILLING', 'PRODUCT_ACCESS', 'TENANCY']) process.env[`${flag}_ENFORCED`] = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.BILLING_PAYMENT_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  process.env.FAIRSURE_WALLET_API_KEY = 'test-wallet-key';
  process.env.FAIRSURE_TEST_TIMEOUT_MS = '1000';
  const sent = [], files = new Map(), links = [];
  let duringSave = null;
  stub('../utils/sendEmail', async (mail) => { sent.push(mail); });
  stub('../config/gcpStorage', {
    bucket: { file: (name) => ({
      save: async (data, options) => { files.set(name, { data, options }); await duringSave?.(); },
      delete: async () => { files.delete(name); },
      getSignedUrl: async (options) => { links.push({ name, options }); return [`https://storage.example.test/${name}?signed`]; },
    }) },
    getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}`,
  });
  const m = require('../models');
  const root = require('node:path').resolve(__dirname, '..');
  const BVN = '22212345678', NIN = '33398765432', BORN = '1985-01-31', ACCOUNT = '7012345601', BVN2 = '99988877766', NIN2 = '99988877755';
  const answers = [], logged = [], people = {}, spoken = {};
  let server, origin, bank, operator, second, viewer, org, studio, free;

  // ---- Fairsure ----
  const wallets = new Map(), calls = [];
  let intercept = null; // (call, open) => { status, payload } | 'drop' | undefined for the usual answer
  const director = { bvn: BVN, nin: NIN, dob: '31-Jan-1985', emailAddress: 'director@kora.example.test', phoneNumber: '08012345678' };
  function open(ref, body = {}) {
    wallets.set(ref, { walletId: `W-${wallets.size + 1}`, externalUserRef: ref, accountNumber: String(9000000001 + wallets.size), bankName: 'Fairsure MFB', status: 'ACTIVE', kycTier: 'TIER_1', isSpendRestricted: false, balance: 0, transactions: [], ...director, bvn: body.bvn || BVN, nin: body.nin || NIN, businessName: body.businessName });
    return wallets.get(ref);
  }
  const success = (data) => ({ status: 200, payload: { success: true, message: 'ok', data } });
  const failure = (status, message) => ({ status, payload: { success: false, message } });
  function usual({ method, path, query, body }) {
    if (path === '/api/v1/banks') return success([{ code: '000014', name: 'Access Bank' }]);
    if (path === '/api/v1/payouts/name-enquiry') return body.accountNumber === '0000000009' ? failure(400, 'none') : success({ accountName: body.accountNumber === '0000000002' ? 'ADA EZE' : 'KORA STUDIO & CO. LTD', valid: true });
    const ref = decodeURIComponent(path.split('/')[5] || '') || query.get('externalUserRef') || body?.externalUserRef, wallet = wallets.get(ref);
    if (method === 'POST') return wallet ? failure(409, `externalUserRef exists for ${body.bvn}`) : { ...success(open(ref, body)), status: 201 };
    if (!wallet) return failure(404, 'Not found');
    if (method === 'PATCH') { wallet.status = body.status; return success({ ...wallet }); }
    if (path.endsWith('/balance')) return success({ walletId: wallet.walletId, balance: wallet.balance, status: wallet.status, walletType: 'SUB_USER' });
    if (path.endsWith('/transactions')) return success({ transactions: wallet.transactions.slice(query.get('page') * query.get('size'), (Number(query.get('page')) + 1) * query.get('size')), totalCount: wallet.transactions.length });
    // As the real one: reading a wallet back says nothing about its tier or limit.
    const { kycTier, isSpendRestricted, ...read } = wallet;
    return success(read);
  }
  const creates = () => calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/wallet/sub-users');

  // ---- STECHAD ----
  async function call(path, { body, form, method = body || form ? 'POST' : 'GET', as, organization } = {}) {
    const response = await fetch(`${origin}/api${path}`, { method, headers: { ...(form ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${as.token}`, ...(organization ? { 'x-organization-id': organization.organization_id } : {}) }, ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text(); answers.push(text);
    return { status: response.status, cache: response.headers.get('cache-control'), ...JSON.parse(text) };
  }
  const platform = (path, options) => call(`/platform/payroll${path}`, { as: operator, ...options });
  async function ok(promise) { const response = await promise; assert.equal(response.status, 200, JSON.stringify(response)); return response.data; }
  async function refused(promise, status, code) { const response = await promise; assert.deepEqual([response.status, response.code], [status, code], JSON.stringify(response)); return response; }
  async function identity(email, first_name, last_name) {
    const row = await m.User.create({ email, first_name, last_name, is_verified: true, role_id: null });
    row.token = (await require('../services/authSessions').createSession(row)).token; return row;
  }
  async function hire(organization, owner, user, role, membership_role = 'member') {
    const membership = await m.OrganizationMembership.create({ organization_id: organization.organization_id, user_id: user.user_id, membership_role });
    await ok(call(`/organizations/${organization.organization_id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: role.role_id }, as: owner }));
    return membership;
  }
  const subscription = (organization, values) => m.BillingSubscription.update(values, { where: { organization_id: organization.organization_id } });
  const switchTo = (enabled) => ok(platform('', { method: 'PUT', body: { enabled, reason: 'Test' } }));
  async function found(name, owner) {
    const response = await call('/organizations/setup', { body: { name }, as: owner }); assert.equal(response.status, 201, JSON.stringify(response));
    const organization = await m.Organization.findByPk(response.data.organization.organization_id);
    await subscription(organization, { plan_id: studio.plan_id, seat_quantity: 50 }); return organization;
  }
  const company = (change = {}) => ({ legal_name: 'Kora Studio and Co Limited', rc_number: 'RC 123456', tin: '12345678-0001', address: '1 Marina, Lagos', expected_payroll_minor: 250000000, ...change });
  const chief = (change = {}) => ({ first_name: 'Ngozi', last_name: 'Okafor', phone: '08012345678', email: 'director@kora.example.test', date_of_birth: BORN, bvn: BVN, nin: NIN, consent: true, ...change });
  const PDF = Buffer.from('%PDF-1.7 certificate'), PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('photo')]), JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
  const document = (kind, data = PDF, name = 'file.pdf', type = 'application/pdf') => { const form = new FormData(); if (kind) form.append('kind', kind); if (data) form.append('file', new Blob([data], { type }), name); return form; };
  // One organization's own calls.
  const as = (user, organization) => {
    const at = (path, options) => call(`/payroll${path}`, { as: user, organization, ...options });
    return {
      at, view: () => at('/application'), put: (body) => at('/application', { method: 'PUT', body }), account: (account_number = ACCOUNT) => at('/application/withdrawal-account', { method: 'PUT', body: { bank_code: '000014', account_number } }),
      upload: (...parts) => at('/application/documents', { form: document(...parts) }), remove: (id) => at(`/application/documents/${id}`, { method: 'DELETE' }),
      submit: async (change = {}) => at('/application/submit', { body: { revision: (await m.PayrollApplication.findOne({ where: { organization_id: organization.organization_id } }))?.revision ?? 0, terms_version: 1, ...change } }),
      reopen: () => at('/application/reopen', { method: 'POST' }), wallet: (query = '') => at(`/wallet${query}`),
    };
  };
  let made = 0;
  // A new organization that has applied, ready to be decided.
  async function applied(name) {
    const owner = await identity(`owner${made += 1}@wallets.example.test`, 'Own', `Er${made}`), organization = await found(name, owner), client = as(owner, organization);
    await ok(client.put({ revision: 0, company: company({ legal_name: `${name} Limited` }), director: chief() })); await ok(client.account());
    for (const kind of ['cac_certificate', 'proof_of_address', 'director_id']) await ok(client.upload(kind));
    await ok(client.submit());
    const row = await application(organization);
    return { owner, organization, client, id: row.application_id, ref: `stechad-${organization.organization_id}` };
  }
  const application = (organization) => m.PayrollApplication.findOne({ where: { organization_id: organization.organization_id } });
  const walletOf = (organization) => m.PayrollWallet.findByPk(organization.organization_id);
  // Deciding on the application as it is now, unless a test gives the revision someone saw.
  const seen = async (id) => (await m.PayrollApplication.findByPk(id))?.revision;
  const approve = async (id, { revision, ...options } = {}) => platform(`/applications/${id}/approve`, { body: { revision: revision ?? await seen(id) }, ...options });
  const reject = async (id, reason = 'Documents unclear', { revision, ...options } = {}) => platform(`/applications/${id}/reject`, { body: { reason, revision: revision ?? await seen(id) }, ...options });
  async function opened(name) { const each = await applied(name); await ok(approve(each.id)); return each; }
  const mailTo = (user, from) => sent.slice(from).filter((mail) => mail.to === user.email).map((mail) => mail.subject);
  // Notices go out after the answer does.
  async function eventually(read, expected) { for (let i = 0; i < 100; i += 1) { try { assert.deepEqual(await read(), expected); return; } catch { await new Promise((resolve) => { setTimeout(resolve, 20); }); } } assert.deepEqual(await read(), expected); }

  before(async () => {
    for (const level of ['log', 'info', 'warn', 'error']) { spoken[level] = console[level]; console[level] = (...parts) => { logged.push(parts.map((part) => (part instanceof Error ? `${part.stack} ${JSON.stringify(part)}` : typeof part === 'string' ? part : JSON.stringify(part))).join(' ')); }; }
    bank = http.createServer((req, res) => {
      let text = ''; req.on('data', (part) => { text += part; }).on('end', async () => {
        const { pathname: path, searchParams: query } = new URL(req.url, 'http://bank');
        const one = { method: req.method, path, query, body: text ? JSON.parse(text) : null }; calls.push(one);
        const answer = await intercept?.(one, open) || usual(one);
        if (answer === 'drop') return req.socket.destroy();
        return res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.payload));
      });
    }).listen(0, '127.0.0.1');
    await once(bank, 'listening');
    process.env.FAIRSURE_WALLET_API_BASE_URL = `http://127.0.0.1:${bank.address().port}`;

    await db.createSchema(schema); await db.sync();
    const migrate = (name) => require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    const script = (name) => execute(process.execPath, [`scripts/${name}.js`, '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    // The tables as the migrations make them, with their checks and keys; they must be rerunnable.
    for (const tableName of ['payroll_wallets', 'payroll_application_documents', 'payroll_applications', 'payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await db.getQueryInterface().dropTable({ tableName, schema });
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await script('migrate-tenancy');
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await migrate(name);
    await script('migrate-product-access');
    await migrate('20261202120000-product-billing');
    await script('migrate-billing');
    await migrate('20261226100000-payroll-people');
    for (let run = 0; run < 2; run += 1) await migrate('20261226120000-payroll-wallets');
    await migrate('20261226140000-payroll-fee');

    const app = require('express')(); app.use(require('express').json());
    require('../utils/audit').installAuditing(m); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api/platform', require('../routes/platformRoutes')); app.use('/api', require('../routes/productRoutes'));
    app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/payroll', require('../routes/payrollRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;

    operator = await identity('operator@wallets.example.test', 'Ope', 'Rator'); second = await identity('second@wallets.example.test', 'Sec', 'Ond'); viewer = await identity('viewer@wallets.example.test', 'Vi', 'Ewer');
    await execute(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', operator.email, '--reason', 'Disposable payroll fixture', '--apply'], { cwd: root });
    for (const [user, role_key] of [[second, 'platform_super_admin'], [viewer, 'platform_viewer']]) await m.PlatformRoleGrant.create({ user_id: user.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key } })).role_id });

    for (const [key, first, last] of [['owner', 'Olu', 'Owner'], ['staff', 'Ada', 'Eze'], ['officer', 'Bola', 'Ade'], ['manager', 'Mina', 'Manager'], ['approver', 'Kemi', 'Cole'], ['admin', 'Hadiza', 'Admin'], ['rival', 'Rita', 'Rival']]) people[key] = await identity(`${key}@wallets.example.test`, first, last);
    studio = await m.BillingPlan.create({ product_key: 'hr', plan_key: 'studio', version: 1, name: 'Studio', currency: 'NGN', base_amount_minor: 100000, seat_amount_minor: 0, included_seats: 50, max_seats: 50, trial_days: 0, grace_days: 7, features: require('../services/billing/domain').defaultFeatures(), visibility: 'internal', available: true });
    free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } });
    org = await found('Kora Studio', people.owner); await found('Rival Works', people.rival);
    const role = (role_key) => m.Role.findOne({ where: { organization_id: org.organization_id, role_key } });
    const custom = (name, permission_keys) => m.Role.create({ organization_id: org.organization_id, product_key: 'hr', role_key: `custom_${name}`, name, is_system: false, permissions_managed: true, permission_keys });
    const officer = await custom('payroll_officer', ['hr.staff', 'hr.payroll.prepare']);
    await hire(org, people.owner, people.staff, await role('staff')); await hire(org, people.owner, people.admin, await role('admin'));
    await hire(org, people.owner, people.officer, officer); await hire(org, people.owner, people.manager, officer, 'admin');
    await hire(org, people.owner, people.approver, await custom('payroll_approver', ['hr.staff', 'hr.payroll.approve']));
  });
  beforeEach(() => { intercept = null; duringSave = null; });
  after(async () => {
    Object.assign(console, spoken);
    for (const each of [server, bank]) if (each) { each.closeAllConnections(); await new Promise((resolve) => each.close(resolve)); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });

  test('STECHAD needs MFA to see or decide anything, and applications wait for the switch', async () => {
    for (const path of ['/applications', `/applications/${randomUUID()}`, '/wallets']) await refused(platform(path), 403, 'MFA_SETUP_REQUIRED');
    for (const path of [`/applications/${randomUUID()}/approve`, `/applications/${randomUUID()}/reject`, `/wallets/${org.organization_id}/freeze`, `/wallets/${org.organization_id}/unfreeze`]) await refused(platform(path, { body: { reason: 'No MFA' } }), 403, 'MFA_SETUP_REQUIRED');
    for (const user of [operator, second, viewer]) {
      const { secret } = await ok(call('/platform/mfa/enroll', { method: 'POST', body: {}, as: user }));
      await ok(call('/platform/mfa/confirm', { body: { code: require('./support/platformAuthenticator')(secret) }, as: user }));
    }
    const officer = as(people.officer, org);
    for (const attempt of [officer.view(), officer.put({}), officer.account(), officer.upload('director_id'), officer.submit(), officer.wallet()]) await refused(attempt, 403, 'PAYROLL_OFF');
    await switchTo(true);
    assert.equal(files.size, 0); assert.equal(await m.PayrollApplication.count(), 0);
  });

  test('only people who prepare payroll reach the application, each for their own organization', async () => {
    for (const user of [people.staff, people.admin, people.approver]) {
      const client = as(user, org);
      for (const attempt of [client.view(), client.put({ revision: 0, company: company(), director: chief() }), client.account(), client.upload('director_id'), client.remove(randomUUID()), client.submit(), client.reopen()]) await refused(attempt, 403, 'PAYROLL_FORBIDDEN');
    }
    assert.equal((await as(people.rival, org).view()).status, 403, 'no way in from another organization');
    assert.equal(files.size, 0);
    // Customers have no way into the review either.
    for (const path of ['/applications', '/wallets']) await refused(platform(path, { as: people.owner }), 403, 'PLATFORM_ACCESS_DENIED');
    await refused(as(people.staff, org).wallet(), 403, 'PAYROLL_FORBIDDEN');
    await refused(as(people.approver, org).wallet(), 404, 'PAYROLL_WALLET_NOT_FOUND');
  });

  const EVERYTHING = ['legal_name', 'rc_number', 'tin', 'address', 'expected_payroll_minor', 'first_name', 'last_name', 'phone', 'email', 'date_of_birth', 'bvn', 'nin', 'consent', 'withdrawal_account', 'cac_certificate', 'proof_of_address', 'director_id'];
  test('a draft starts empty, keeps what is saved, and never gives BVN or NIN back', async () => {
    const officer = as(people.officer, org), response = await officer.view();
    assert.equal(response.cache, 'no-store');
    const none = { set: false, last4: null };
    assert.deepEqual(response.data, {
      status: 'draft', revision: 0, company: { legal_name: null, rc_number: null, tin: null, address: null, expected_payroll_minor: null }, director: { first_name: null, last_name: null, phone: null, email: null, date_of_birth: null, bvn: none, nin: none, consent: false },
      withdrawal_account: null, documents: [], missing: EVERYTHING, submitted_at: null, submitted_by: null, decided_at: null, rejection_reason: null, terms_version: 1, can_submit: false, paid_plan: true,
    });
    const blank = { legal_name: null, rc_number: '', tin: null, address: null, expected_payroll_minor: null }, nobody = { first_name: null, last_name: null, phone: null, email: null, date_of_birth: null, consent: false };
    const started = await ok(officer.put({ revision: 0, company: { ...blank, legal_name: ' Kora Studio and Co Limited ' }, director: { ...nobody, bvn: BVN } }));
    assert.equal(started.revision, 1); assert.equal(started.company.legal_name, 'Kora Studio and Co Limited'); assert.deepEqual(started.director.bvn, { set: true, last4: '5678' });
    assert.deepEqual(started.missing, EVERYTHING.filter((key) => !['legal_name', 'bvn'].includes(key)));
    await refused(officer.put({ revision: 0, company: company(), director: chief() }), 409, 'PAYROLL_CHANGED');
    const saved = await ok(officer.put({ revision: 1, company: company(), director: chief({ bvn: undefined }) }));
    assert.deepEqual(saved.director, { ...chief(), bvn: { set: true, last4: '5678' }, nin: { set: true, last4: '5432' } }); assert.deepEqual(saved.company, company());
    const row = await application(org);
    for (const value of [row.director_bvn_encrypted, row.director_nin_encrypted]) assert.doesNotMatch(value, new RegExp(`${BVN}|${NIN}`));
    assert.equal(require('../services/billing/providers').decrypt(row.director_bvn_encrypted), BVN, 'leaving it out kept it');
    const erased = await ok(officer.put({ revision: 2, company: company(), director: chief({ bvn: null, nin: '' }) }));
    assert.deepEqual([erased.director.bvn.set, erased.director.nin], [true, none]); assert.ok(erased.missing.includes('nin'));
    assert.deepEqual((await m.AuditLog.findAll({ where: { action: 'payroll.application_saved' }, order: [['occurred_at', 'ASC']] })).map((entry) => entry.changes.changed_fields).at(-1), ['director_nin']);
    // Consent belongs to the person the numbers belong to: other numbers start it again, other edits don't.
    const long_ago = new Date('2026-01-05T09:00:00Z'); await (await application(org)).update({ director_consented_at: long_ago });
    await ok(officer.put({ revision: 3, company: company(), director: chief({ bvn: undefined, nin: undefined, phone: '08099999999' }) }));
    assert.equal(+(await application(org)).director_consented_at, +long_ago);
    await ok(officer.put({ revision: 4, company: company(), director: chief({ nin: undefined }) }));
    assert.ok(+(await application(org)).director_consented_at > +long_ago);
  });

  test('bad values are refused and never repeated', async () => {
    const officer = as(people.officer, org), { revision } = await ok(officer.view());
    // Turns 18 in two days, not one, so a run that crosses midnight still sends someone too young.
    const soon = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), young = `${soon.slice(0, 4) - 18}${soon.slice(4)}`;
    const wrong = [
      ...[{ legal_name: 'x'.repeat(201) }, { legal_name: 7 }, { legal_name: undefined }, { rc_number: 'RC_1' }, { rc_number: '1'.repeat(21) }, { tin: '1234567' }, { tin: 'ABCDEFGHI' }, { address: 'x'.repeat(501) }, { expected_payroll_minor: 0 }, { expected_payroll_minor: 1.5 }, { expected_payroll_minor: '100' }, { expected_payroll_minor: 1000000000001 }].map((change) => ({ company: company(change) })),
      ...[{ first_name: 'x'.repeat(101) }, { phone: '0801234567' }, { phone: '+2348012345678' }, { email: 'nobody' }, { date_of_birth: '1985-02-30' }, { date_of_birth: '31/01/1985' }, { date_of_birth: young }, { bvn: '2221234567' }, { bvn: 22212345678 }, { nin: '3339876543a' }, { consent: 'yes' }].map((change) => ({ director: chief(change) })),
      { company: null }, { director: 'x' },
      // Characters the database can't store, or that don't belong in a name.
      ...['Kora\u0000Ltd', 'Kora\ud800', 'Kora\u0007', 'Kora\nLtd'].map((legal_name) => ({ company: company({ legal_name }) })), { company: company({ address: '1 Marina\u0000' }) }, { director: chief({ email: 'a\u0000@kora.example.test' }) }, { director: chief({ last_name: '\udc00' }) },
    ];
    for (const change of wrong) await refused(officer.put({ revision, company: company(), director: chief(), ...change }), 400, 'PAYROLL_APPLICATION_INVALID');
    assert.equal((await ok(officer.view())).revision, revision);
    const key = process.env.BILLING_PAYMENT_ENCRYPTION_KEY; delete process.env.BILLING_PAYMENT_ENCRYPTION_KEY;
    try { await refused(officer.put({ revision, company: company(), director: chief() }), 503, 'PAYROLL_ENCRYPTION_UNAVAILABLE'); } finally { process.env.BILLING_PAYMENT_ENCRYPTION_KEY = key; }
    assert.equal((await ok(officer.put({ revision, company: company({ address: '1 Marina\nLagos' }), director: chief() }))).company.address, '1 Marina\nLagos');
  });

  test("the withdrawal account carries the bank's own name for it, looked up here", async () => {
    const officer = as(people.officer, org);
    await refused(officer.account('123'), 400, 'PAYROLL_ACCOUNT_INVALID'); await refused(officer.account('0000000009'), 422, 'PAYROLL_ACCOUNT_NOT_FOUND');
    intercept = () => 'drop'; await refused(officer.account(), 502, 'PAYROLL_PROVIDER_UNAVAILABLE'); intercept = null;
    const forged = await ok(officer.at('/application/withdrawal-account', { method: 'PUT', body: { bank_code: '000014', account_number: ACCOUNT, account_name: 'SOMEONE ELSE', bank_name: 'Other' } }));
    assert.deepEqual(forged.withdrawal_account, { bank_code: '000014', bank_name: 'Access Bank', account_number: ACCOUNT, account_name: 'KORA STUDIO & CO. LTD' });
    // Losing the permission while the bank answers saves nothing.
    const role = await m.Role.findOne({ where: { organization_id: org.organization_id, role_key: 'custom_payroll_officer' } });
    intercept = async (one) => { if (one.path.endsWith('name-enquiry')) await role.update({ permission_keys: ['hr.staff'] }); };
    await refused(officer.account('0000000002'), 403, 'PAYROLL_FORBIDDEN');
    await role.update({ permission_keys: ['hr.staff', 'hr.payroll.prepare'] });
    assert.equal((await ok(officer.view())).withdrawal_account.account_number, ACCOUNT);
  });

  test('documents are told by their content, kept privately, one of each kind, and leave no file behind', async () => {
    const officer = as(people.officer, org);
    for (const parts of [[null], ['passport'], ['director_id', null], ['director_id', Buffer.alloc(0)]]) await refused(officer.upload(...parts), 400, 'PAYROLL_DOCUMENT_INVALID');
    const two = document('director_id'); two.append('file', new Blob([PDF]), 'again.pdf');
    await refused(officer.at('/application/documents', { form: two }), 400, 'PAYROLL_DOCUMENT_INVALID');
    for (const data of [Buffer.from('<html><script>'), Buffer.from('MZ program'), Buffer.from('RIFF1234WEBP')]) await refused(officer.upload('director_id', data, 'id.pdf', 'application/pdf'), 415, 'PAYROLL_DOCUMENT_TYPE');
    await refused(officer.upload('director_id', Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)])), 413, 'PAYROLL_DOCUMENT_TOO_LARGE');
    assert.equal(files.size, 0);

    await ok(officer.upload('director_id', PNG, 'id.pdf', 'application/pdf')); await ok(officer.upload('cac_certificate'));
    const both = await ok(officer.upload('proof_of_address', JPG, 'x.exe', 'application/octet-stream'));
    assert.deepEqual(both.documents.map(({ kind, type, size_bytes }) => [kind, type, size_bytes]), [['cac_certificate', 'application/pdf', PDF.length], ['proof_of_address', 'image/jpeg', JPG.length], ['director_id', 'image/png', PNG.length]]);
    assert.deepEqual(Object.keys(both.documents[0]).sort(), ['id', 'kind', 'size_bytes', 'type', 'uploaded_at'], 'no file name or storage path');
    assert.deepEqual(both.missing, []);
    for (const [name, { options }] of files) { assert.match(name, new RegExp(`^organizations/${org.organization_id}/payroll-application/[0-9a-f-]{36}\\.(pdf|jpg|png)$`)); assert.equal(options.metadata.cacheControl, 'private, no-store'); }

    const old = [...files.keys()].find((name) => name.endsWith('.png'));
    const replaced = await ok(officer.upload('director_id', JPG));
    assert.equal(replaced.documents.length, 3); await eventually(() => [files.has(old), files.size], [false, 3]);
    const [certificate] = replaced.documents;
    const rival = as(people.rival, await m.Organization.findOne({ where: { name: 'Rival Works' } }));
    await refused(rival.remove(certificate.id), 404, 'PAYROLL_DOCUMENT_NOT_FOUND'); await refused(officer.remove('nonsense'), 404, 'PAYROLL_DOCUMENT_NOT_FOUND');
    assert.deepEqual((await ok(officer.remove(certificate.id))).missing, ['cac_certificate']); await eventually(() => files.size, 2);
    // A file whose application was sent while it uploaded is removed again.
    duringSave = () => m.PayrollApplication.update({ status: 'submitted', submitted_by_user_id: people.owner.user_id, submitted_at: new Date(), terms_version: 1 }, { where: { organization_id: org.organization_id } });
    await refused(officer.upload('cac_certificate'), 409, 'PAYROLL_APPLICATION_LOCKED'); duringSave = null;
    assert.equal(files.size, 2);
    await m.PayrollApplication.update({ status: 'draft', submitted_by_user_id: null, submitted_at: null, terms_version: null }, { where: { organization_id: org.organization_id } });
  });

  test('submitting takes an owner or admin, the current terms, a paid plan and a complete application', async () => {
    const officer = as(people.officer, org), manager = as(people.manager, org), owner = as(people.owner, org), from = sent.length;
    await refused(officer.submit(), 403, 'PAYROLL_SUBMIT_FORBIDDEN');
    for (const terms_version of [undefined, 0, 2, '1']) await refused(manager.submit({ terms_version }), 400, 'PAYROLL_TERMS_OUTDATED');
    // Free and trial organizations keep filling in the draft.
    await subscription(org, { plan_id: free.plan_id });
    await refused(manager.submit(), 409, 'PAYROLL_PAID_PLAN_REQUIRED'); assert.equal((await ok(officer.view())).paid_plan, false);
    await ok(officer.upload('cac_certificate'));
    await subscription(org, { plan_id: studio.plan_id, status: 'trialing', trial_end: new Date(Date.now() + 86400000) });
    await refused(manager.submit(), 409, 'PAYROLL_PAID_PLAN_REQUIRED'); assert.equal((await ok(officer.view())).paid_plan, false);
    await subscription(org, { status: 'active', trial_end: null });
    await switchTo(false); await refused(manager.submit(), 403, 'PAYROLL_OFF'); await switchTo(true);
    await refused(manager.submit({ revision: 1 }), 409, 'PAYROLL_CHANGED');
    const { documents } = await ok(officer.view());
    await ok(officer.remove(documents[0].id)); await refused(manager.submit(), 422, 'PAYROLL_APPLICATION_INCOMPLETE'); await ok(officer.upload('cac_certificate'));
    assert.deepEqual(sent.slice(from), [], 'nothing was announced');

    const done = await ok(manager.submit());
    assert.deepEqual([done.status, done.submitted_by, done.can_submit, done.missing], ['submitted', 'Mina Manager', true, []]);
    const row = await application(org);
    assert.deepEqual([row.terms_version, row.submitted_by_user_id], [1, people.manager.user_id]); assert.ok(row.submitted_at);
    await eventually(() => sent.slice(from).map((mail) => mail.to).sort(), [operator.email, second.email].sort());
    assert.match(sent.at(-1).replacements.link, new RegExp(`view=payroll&amp;application=${row.application_id}$`));

    for (const attempt of [officer.put({ revision: row.revision, company: company(), director: chief() }), officer.account(), officer.upload('director_id'), officer.remove(done.documents[0].id), owner.submit()]) await refused(attempt, 409, 'PAYROLL_APPLICATION_LOCKED');
    assert.equal(files.size, 3);
    assert.equal((await ok(officer.reopen())).status, 'draft'); assert.equal((await ok(officer.reopen())).status, 'draft');
    await refused(platform(`/applications/${row.application_id}`), 404, 'PAYROLL_APPLICATION_NOT_FOUND');
    await refused(approve(row.application_id), 404, 'PAYROLL_APPLICATION_NOT_FOUND');
    await ok(owner.submit());
  });

  test('STECHAD lists and opens applications; documents open for a minute and each opening is recorded', async () => {
    const other = await applied('Lagoon Foods'), { application_id: id } = await application(org);
    await m.PayrollApplication.update({ withdrawal_account_name: 'ADA EZE' }, { where: { organization_id: other.organization.organization_id } });
    const page = await ok(platform('/applications', { as: viewer }));
    assert.deepEqual([page.total, page.counts, page.applications.map((row) => row.organization.name)], [2, { submitted: 2, approved: 0, rejected: 0 }, ['Kora Studio', 'Lagoon Foods']], 'oldest first');
    assert.deepEqual(Object.keys(page.applications[0]).sort(), ['approval_unfinished', 'decided_at', 'expected_payroll_minor', 'id', 'legal_name', 'organization', 'status', 'submitted_at']);
    assert.deepEqual((await ok(platform('/applications?page=2&size=1'))).applications.map((row) => row.id), [other.id]);
    assert.equal((await ok(platform('/applications?status=approved'))).total, 0); await refused(platform('/applications?status=draft'), 400, 'PAYROLL_STATUS_INVALID');

    const detail = await ok(platform(`/applications/${id}`, { as: viewer }));
    assert.deepEqual(detail.director.bvn, { set: true, last4: '5678' }); assert.deepEqual(detail.withdrawal_account, { bank_code: '000014', bank_name: 'Access Bank', account_number: ACCOUNT, account_name: 'KORA STUDIO & CO. LTD', name_differs: false });
    assert.deepEqual([detail.submitted_by, detail.terms.version, detail.paid_plan, detail.decided_by, detail.problem, detail.wallet, detail.approval_unfinished], [{ name: 'Olu Owner', email: people.owner.email }, 1, true, null, null, null, false]);
    assert.equal((await ok(platform(`/applications/${other.id}`))).withdrawal_account.name_differs, true);
    for (const missing of [randomUUID(), 'nonsense']) await refused(platform(`/applications/${missing}`), 404, 'PAYROLL_APPLICATION_NOT_FOUND');

    const [first] = detail.documents;
    const link = await ok(platform(`/applications/${id}/documents/${first.id}`));
    assert.deepEqual([link.type, link.expires_in], ['application/pdf', 60]); assert.match(link.url, /signed$/);
    const { options } = links.at(-1); assert.equal(options.action, 'read'); assert.ok(options.expires <= Date.now() + 60000);
    assert.deepEqual((await m.IdentityAuditLog.findOne({ where: { action: 'platform.payroll.document_opened' } })).changes, { application_id: id, kind: 'cac_certificate' });
    assert.equal((await platform(`/applications/${id}/documents/${first.id}`, { as: viewer })).status, 403, 'identity documents are not for viewers');
    for (const path of [`/applications/${other.id}/documents/${first.id}`, `/applications/${id}/documents/${randomUUID()}`, `/applications/${id}/documents/nonsense`]) await refused(platform(path), 404, 'PAYROLL_DOCUMENT_NOT_FOUND');
    assert.equal(links.length, 1);
    // Reading isn't deciding.
    for (const attempt of [approve(id, { as: viewer }), reject(id, 'No', { as: viewer }), approve(id, { as: people.owner })]) await refused(attempt, 403, 'PLATFORM_ACCESS_DENIED');
  });

  test('a rejection needs a reason, reaches the submitter and owners, and can be corrected and sent again', async () => {
    const { application_id: id } = await application(org), officer = as(people.officer, org), manager = as(people.manager, org);
    await ok(officer.reopen()); await ok(manager.submit());
    for (const reason of ['', '  ', 'x'.repeat(1001), undefined, 'No\u0000', 'No\ud800']) await refused(platform(`/applications/${id}/reject`, { body: { reason } }), 400, 'AUDIT_REASON_REQUIRED');
    const from = sent.length, done = await ok(reject(id, `The BVN ${BVN} is not the director's. <b>Check it</b>`));
    const reason = "The BVN (hidden) is not the director's. <b>Check it</b>";
    assert.deepEqual([done.status, done.rejection_reason, done.decided_by.name], ['rejected', reason, 'Ope Rator']);
    await refused(reject(id), 409, 'PAYROLL_APPLICATION_NOT_SUBMITTED'); await refused(approve(id), 409, 'PAYROLL_APPLICATION_NOT_SUBMITTED');
    await eventually(() => sent.slice(from).map((mail) => mail.to).sort(), [people.manager.email, people.owner.email].sort());
    assert.match(sent.at(-1).replacements.detail, /&lt;b&gt;Check it/);
    await eventually(async () => (await m.Notification.findAll({ where: { organization_id: org.organization_id, title: 'Wallet application not approved' } })).map((row) => row.user_id).sort(), [people.manager.user_id, people.owner.user_id].sort());
    const seen = await ok(officer.view());
    assert.deepEqual([seen.status, seen.rejection_reason, seen.director.bvn.set], ['rejected', reason, true]); assert.ok(seen.decided_at);
    const fixed = await ok(officer.put({ revision: seen.revision, company: company(), director: chief({ bvn: BVN }) }));
    assert.equal(fixed.status, 'rejected', 'still rejected until it is sent again');
    const again = await ok(manager.submit()); assert.deepEqual([again.status, again.rejection_reason, again.decided_at], ['submitted', null, null]);
    assert.deepEqual((await m.AuditLog.findOne({ where: { action: 'payroll.application_rejected' } })).changes.reason, reason);
  });

  test('only the application the reviewer saw is decided', async () => {
    const each = await applied('Swap Ltd'), before = creates().length, { revision } = await ok(platform(`/applications/${each.id}`, { as: viewer }));
    assert.equal(revision, (await ok(each.client.view())).revision);
    await ok(each.client.reopen()); await ok(each.client.put({ revision: revision + 1, company: company({ legal_name: 'Other Company Ltd' }), director: chief({ first_name: 'Someone', last_name: 'Else', bvn: BVN2, nin: NIN2 }) })); await ok(each.client.submit());
    await refused(approve(each.id, { revision }), 409, 'PAYROLL_CHANGED'); await refused(reject(each.id, 'No', { revision }), 409, 'PAYROLL_CHANGED');
    for (const body of [{}, { revision: null }, { revision: String(await seen(each.id)) }]) { await refused(platform(`/applications/${each.id}/approve`, { body }), 409, 'PAYROLL_CHANGED'); await refused(platform(`/applications/${each.id}/reject`, { body: { reason: 'No', ...body } }), 409, 'PAYROLL_CHANGED'); }
    assert.deepEqual([(await application(each.organization)).status, await walletOf(each.organization), creates().length], ['submitted', null, before]);
    // An approval that didn't finish is repeated with the revision it was started with.
    const now = (await ok(platform(`/applications/${each.id}`))).revision;
    intercept = (one) => (one.path.includes('sub-users') ? 'drop' : undefined); await refused(approve(each.id, { revision: now }), 502, 'PAYROLL_WALLET_UNCONFIRMED'); intercept = null;
    await refused(approve(each.id, { revision }), 409, 'PAYROLL_CHANGED');
    assert.equal((await ok(approve(each.id, { revision: now }))).status, 'approved'); assert.equal((await ok(approve(each.id, { revision: now }))).status, 'approved');
  });

  test('approving opens one wallet, erases BVN and NIN, and is safe to repeat', async () => {
    const { application_id: id } = await application(org), from = sent.length, before = creates().length;
    const done = await ok(approve(id)), ref = `stechad-${org.organization_id}`;
    assert.deepEqual(creates().at(-1).body, { firstName: 'Ngozi', lastName: 'Okafor', emailAddress: 'director@kora.example.test', phoneNumber: '08012345678', bvn: BVN, nin: NIN, dob: '31-Jan-1985', externalUserRef: ref, businessName: 'Kora Studio and Co Limited', customerType: 'CORPORATE' });
    assert.deepEqual([done.status, done.approval_unfinished, done.director.bvn, done.director.nin], ['approved', false, { set: false, last4: '5678' }, { set: false, last4: '5432' }]);
    assert.deepEqual([done.wallet.status, done.wallet.external_ref, done.wallet.account_last4, done.wallet.tier, done.wallet.bank_side_pending], ['active', ref, wallets.get(ref).accountNumber.slice(-4), 'TIER_1', false]);
    const row = await application(org); assert.deepEqual([row.director_bvn_encrypted, row.director_nin_encrypted], [null, null]);
    assert.equal((await ok(approve(id, { as: second }))).decided_by.name, 'Ope Rator', 'the first decision stands'); assert.equal(creates().length, before + 1);
    await refused(reject(id), 409, 'PAYROLL_APPLICATION_NOT_SUBMITTED');
    await eventually(() => sent.slice(from).map((mail) => mail.to).sort(), [people.manager.email, people.owner.email].sort());
    const seen = await ok(as(people.officer, org).view()); assert.deepEqual([seen.status, seen.missing], ['approved', []]);
    for (const attempt of [as(people.owner, org).submit(), as(people.officer, org).reopen(), as(people.officer, org).upload('director_id')]) await refused(attempt, 409, 'PAYROLL_APPLICATION_LOCKED');
    assert.deepEqual((await ok(as(people.staff, org).at('/status'))).wallet, { status: 'active' });
    // The database refuses what the code must never do.
    await assert.rejects(m.PayrollApplication.update({ director_bvn_encrypted: 'x' }, { where: { organization_id: org.organization_id } }));
    await assert.rejects(m.PayrollWallet.create({ organization_id: org.organization_id, external_ref: 'second' }));
  });

  test('two people approving at once open one wallet', async () => {
    const each = await applied('Twin Labs'), before = creates().length;
    let release; const held = new Promise((resolve) => { release = resolve; });
    intercept = async (one) => { if (one.method === 'POST') await held; };
    const first = approve(each.id); await eventually(() => creates().length, before + 1);
    await refused(approve(each.id, { as: second }), 409, 'PAYROLL_APPROVAL_RUNNING'); await refused(reject(each.id, 'No', { as: second }), 409, 'PAYROLL_APPROVAL_RUNNING');
    await refused(each.client.reopen(), 409, 'PAYROLL_APPLICATION_LOCKED');
    assert.deepEqual((await ok(each.client.at('/status'))).wallet, { status: 'creating' }); await refused(each.client.wallet(), 404, 'PAYROLL_WALLET_NOT_FOUND');
    release(); await ok(first); intercept = null;
    const race = await applied('Race Labs');
    const results = await Promise.all([approve(race.id), approve(race.id, { as: second }), approve(race.id)]);
    assert.ok(results.some((result) => result.status === 200)); for (const result of results) assert.ok(result.status === 200 || result.code === 'PAYROLL_APPROVAL_RUNNING', JSON.stringify(result));
    assert.equal(creates().length, before + 2); assert.equal((await walletOf(race.organization)).status, 'active');
  });

  test('no answer, a dropped answer and a repeated reference are read back, never opened twice', async () => {
    // Opened, but the answer never came: the same approval finds it.
    const dropped = await applied('Dropped Ltd'), before = creates().length;
    intercept = (one, open) => { if (one.method === 'POST') { open(one.body.externalUserRef, one.body); return 'drop'; } return undefined; };
    assert.equal((await ok(approve(dropped.id))).wallet.status, 'active');
    intercept = null;
    // Too slow to answer, and the read-back is down too: unfinished, then finished by approving again.
    const slow = await applied('Slow Ltd');
    intercept = async (one, open) => { if (one.method === 'POST') { open(one.body.externalUserRef, one.body); await new Promise((resolve) => { setTimeout(resolve, 1500); }); } return one.path.includes('sub-users') ? failure(500, 'down') : undefined; };
    await refused(approve(slow.id), 502, 'PAYROLL_WALLET_UNCONFIRMED');
    const waiting = await ok(platform(`/applications/${slow.id}`));
    assert.deepEqual([waiting.status, waiting.approval_unfinished, waiting.wallet.status, waiting.director.bvn.set], ['submitted', true, 'creating', true]);
    assert.equal((await ok(platform('/applications'))).applications.find((row) => row.id === slow.id).approval_unfinished, true);
    await refused(slow.client.reopen(), 409, 'PAYROLL_APPLICATION_LOCKED');
    intercept = null; await switchTo(false); await subscription(slow.organization, { plan_id: free.plan_id });
    assert.equal((await ok(approve(slow.id))).status, 'approved', 'a wallet that exists is recorded whatever changed since'); await switchTo(true);
    // Fairsure already knows the reference.
    const known = await applied('Known Ltd'); open(known.ref, { businessName: 'Known Ltd' });
    assert.equal((await ok(approve(known.id))).wallet.external_ref, known.ref);
    assert.equal(creates().length, before + 3); assert.equal([...wallets.keys()].filter((ref) => [dropped.ref, slow.ref, known.ref].includes(ref)).length, 3);
    // An answer about another wallet is never taken for this one.
    const mixed = await applied('Mixed Ltd');
    intercept = (one) => (one.path.includes('sub-users') ? success({ ...wallets.get(known.ref) }) : undefined);
    await refused(approve(mixed.id), 502, 'PAYROLL_WALLET_UNCONFIRMED'); intercept = null;
    assert.equal((await walletOf(mixed.organization)).account_number, null); await ok(approve(mixed.id));
  });

  test("a wallet that opened late for a rejected director is never taken for the next one's", async () => {
    const each = await applied('Late Swap Ltd'); let late;
    intercept = (one) => { if (one.method === 'POST' && one.path.endsWith('sub-users')) { late = one.body; return 'drop'; } return undefined; };
    await refused(approve(each.id), 502, 'PAYROLL_WALLET_UNCONFIRMED'); intercept = null;
    await ok(reject(each.id, 'Wrong director')); open(each.ref, late);
    const change = async (director) => { await ok(each.client.put({ revision: await seen(each.id), company: company(), director })); await ok(each.client.submit()); };
    await change(chief({ first_name: 'Second', last_name: 'Person', bvn: BVN2, nin: NIN2 }));
    for (let run = 0; run < 2; run += 1) {
      const { message } = await refused(approve(each.id), 409, 'PAYROLL_WALLET_MISMATCH'); assert.match(message, /have FairsurePay remove that wallet.*reject this application/); assert.ok(message.includes(each.ref));
      const detail = await ok(platform(`/applications/${each.id}`)); assert.deepEqual([detail.status, detail.problem, detail.wallet, detail.director.bvn.set], ['submitted', message, null, true]);
    }
    // The same when only one of the numbers differs, and on an approval that was started before.
    await ok(reject(each.id)); await change(chief({ nin: NIN2 }));
    await m.PayrollWallet.create({ organization_id: each.organization.organization_id, external_ref: each.ref }); await refused(approve(each.id), 409, 'PAYROLL_WALLET_MISMATCH');
    // An answer without the full numbers is no match: it stays unfinished.
    await ok(reject(each.id)); await change(chief());
    for (const held of [{ bvn: undefined }, { nin: null }, { bvn: '222****5678' }]) {
      intercept = (one) => (one.method === 'GET' && one.path.includes('/sub-users/') ? success({ ...wallets.get(each.ref), ...held }) : undefined);
      await refused(approve(each.id), 502, 'PAYROLL_WALLET_UNCONFIRMED');
    }
    intercept = null; assert.equal((await walletOf(each.organization)).status, 'creating');
    assert.equal((await ok(approve(each.id))).status, 'approved', 'the first director again: this is their wallet');
  });

  test('a crash after Fairsure opened the wallet is finished by approving again', async () => {
    const each = await applied('Crash Ltd'), before = creates().length;
    // What a crash leaves: our committed row, still claimed, and the wallet at Fairsure.
    await m.PayrollWallet.create({ organization_id: each.organization.organization_id, external_ref: each.ref, approving_until: new Date(Date.now() + 60000) }); open(each.ref);
    await refused(approve(each.id), 409, 'PAYROLL_APPROVAL_RUNNING');
    await m.PayrollWallet.update({ approving_until: new Date(Date.now() - 1) }, { where: { organization_id: each.organization.organization_id } });
    assert.deepEqual((await ok(approve(each.id))).wallet.status, 'active'); assert.equal(creates().length, before);
    // A crash before the call reached Fairsure opens it now, once.
    const early = await applied('Early Ltd');
    await m.PayrollWallet.create({ organization_id: early.organization.organization_id, external_ref: early.ref, approving_until: new Date(Date.now() - 1) });
    await ok(approve(early.id)); assert.equal(creates().length, before + 1);
  });

  test('a refusal by Fairsure leaves the application waiting, with a message that names fields but no values', async () => {
    const each = await applied('Refused Ltd');
    intercept = (one) => (one.method === 'POST' && one.path.includes('sub-users') ? failure(400, `bvn ${BVN} does not match dateOfBirth ${BORN} for Ngozi Okafor`) : undefined);
    const { message } = await refused(approve(each.id), 422, 'PAYROLL_WALLET_REFUSED');
    assert.equal(message, 'FairsurePay refused these details. Check the BVN, date of birth.');
    const detail = await ok(platform(`/applications/${each.id}`));
    assert.deepEqual([detail.status, detail.problem, detail.wallet, detail.approval_unfinished, detail.director.bvn.set], ['submitted', message, null, false, true]);
    assert.equal((await m.IdentityAuditLog.findOne({ where: { action: 'platform.payroll.application_approval_refused', target_id: each.organization.organization_id } })).outcome, 'failed');
    assert.equal((await ok(reject(each.id, 'Check the BVN'))).problem, null);
    intercept = null; await ok(each.client.submit()); assert.equal((await ok(approve(each.id))).status, 'approved');
    // Refused on the retry only because the first attempt got through: it is read back, not dropped.
    const late = await applied('Late Ltd');
    await m.PayrollWallet.create({ organization_id: late.organization.organization_id, external_ref: late.ref });
    intercept = (one, open) => { if (one.method === 'POST' && one.path.includes('sub-users')) { open(late.ref); return failure(400, 'BVN already used'); } return undefined; };
    assert.equal((await ok(approve(late.id))).status, 'approved');
  });

  test('nothing is opened with payroll off, without a paid plan, or for an organization that is not active', async () => {
    const each = await applied('Paused Ltd'), before = creates().length, where = { organization_id: each.organization.organization_id };
    await switchTo(false); await refused(approve(each.id), 403, 'PAYROLL_OFF'); await switchTo(true);
    await subscription(each.organization, { plan_id: free.plan_id }); await refused(approve(each.id), 409, 'PAYROLL_PAID_PLAN_REQUIRED');
    assert.equal((await ok(platform(`/applications/${each.id}`))).paid_plan, false);
    await subscription(each.organization, { plan_id: studio.plan_id, status: 'trialing', trial_end: new Date(Date.now() + 86400000) }); await refused(approve(each.id), 409, 'PAYROLL_PAID_PLAN_REQUIRED');
    await subscription(each.organization, { status: 'active', trial_end: null });
    for (const status of ['deactivated', 'suspended', 'archived']) { await m.Organization.update({ status }, { where }); await refused(approve(each.id), 409, 'PAYROLL_ORGANIZATION_INACTIVE'); }
    // The same rules hold for an unfinished approval whose wallet doesn't exist.
    await m.PayrollWallet.create({ ...where, external_ref: each.ref }); await refused(approve(each.id), 409, 'PAYROLL_ORGANIZATION_INACTIVE'); assert.equal(await walletOf(each.organization), null);
    await m.Organization.update({ status: 'active' }, { where });
    const { director_bvn_encrypted } = await application(each.organization);
    await m.PayrollApplication.update({ director_bvn_encrypted: 'damaged' }, { where }); await refused(approve(each.id), 409, 'PAYROLL_IDENTITY_UNREADABLE');
    await m.PayrollApplication.update({ director_bvn_encrypted }, { where });
    assert.equal(creates().length, before); assert.equal(await walletOf(each.organization), null);
    await ok(approve(each.id));
  });

  test('turning down an unfinished approval asks Fairsure first', async () => {
    const each = await applied('Halfway Ltd'), where = { organization_id: each.organization.organization_id };
    await m.PayrollWallet.create({ ...where, external_ref: each.ref });
    intercept = () => 'drop'; await refused(reject(each.id), 502, 'PAYROLL_WALLET_UNCONFIRMED'); intercept = null;
    open(each.ref); await refused(reject(each.id), 409, 'PAYROLL_WALLET_EXISTS');
    assert.equal((await application(each.organization)).status, 'submitted');
    wallets.delete(each.ref); assert.equal((await ok(reject(each.id))).status, 'rejected'); assert.equal(await walletOf(each.organization), null);
    // Fairsure opened it after all, late: the next approval finds it under the same reference.
    open(each.ref); await ok(each.client.submit()); assert.equal((await ok(approve(each.id))).wallet.account_last4, wallets.get(each.ref).accountNumber.slice(-4));
  });

  test('the organization sees its live wallet, and what we stored when Fairsure is down', async () => {
    const { client, organization, ref } = await opened('Wallet Ltd'), { state } = require('../services/payroll/wallets');
    const row = (change) => ({ transactionId: randomUUID(), type: 'FUNDING', status: 'SUCCESS', amount: 100000, fee: 0, balanceBefore: 0, balanceAfter: 99650, reference: 'r', narration: 'From Kora', createdAt: '2026-12-20T10:00:00.123456', walletType: 'SUB_USER', externalUserRef: ref, ...change });
    Object.assign(wallets.get(ref), { balance: 98650.55, transactions: [row({ type: 'PAYOUT', status: 'PENDING', amount: 1000, fee: 25, balanceBefore: 99650, balanceAfter: null, narration: null }), row()] });
    const seen = await ok(client.wallet());
    const { transactions, opened_at, ...rest } = seen; assert.ok(opened_at);
    assert.deepEqual(rest, { status: 'active', frozen_at: null, account: { bank_name: 'Fairsure MFB', account_number: wallets.get(ref).accountNumber }, withdrawal_account: { bank_name: 'Access Bank', account_number: ACCOUNT, account_name: 'KORA STUDIO & CO. LTD' }, tier: 'TIER_1', live: true, balance_minor: 9865055, spending: { restricted: false, limit_minor: 30000000, explanation: 'Keep no more than ₦300,000 in this wallet. Above that, FairsurePay stops payments from it.' }, deposit_charge: { rate_bp: 100, cap_minor: 35000 }, total: 2 });
    assert.deepEqual(transactions.map(({ id, ...each }) => each), [
      { type: 'payment', status: 'pending', amount_minor: 100000, charge_minor: 2500, balance_after_minor: null, narration: null, created_at: '2026-12-20T09:00:00.123Z' },
      { type: 'deposit', status: 'successful', amount_minor: 10000000, charge_minor: 35000, balance_after_minor: 9965000, narration: 'From Kora', created_at: '2026-12-20T09:00:00.123Z' }]);
    assert.deepEqual((await ok(client.wallet('?page=2&size=1'))).transactions.map((each) => each.type), ['deposit']);

    Object.assign(wallets.get(ref), { balance: 400000 });
    const over = await ok(client.wallet()); assert.equal(over.spending.restricted, true); assert.match(over.spending.explanation, /more than ₦300,000/);
    assert.deepEqual(await state(organization.organization_id), { status: 'active', external_ref: ref, tier: 'TIER_1', restricted: true, live: true, balance_minor: 40000000 });
    // The limit follows the setting: exactly at it is fine, one kobo over is not, and 0 means no limit.
    for (const [limit, balance, restricted, limit_minor] of [['400000', 400000, false, 40000000], ['400000', 400000.01, true, 40000000], ['0', 9000000, false, null], ['nonsense', 300000.01, true, 30000000]]) {
      process.env.FAIRSURE_WALLET_LIMIT_NAIRA = limit; wallets.get(ref).balance = balance;
      const { spending } = await ok(client.wallet()); assert.deepEqual([spending.restricted, spending.limit_minor], [restricted, limit_minor], limit);
      if (limit_minor === null) assert.equal(spending.explanation, null);
    }
    delete process.env.FAIRSURE_WALLET_LIMIT_NAIRA;
    // Fairsure suspended it on its own side.
    Object.assign(wallets.get(ref), { balance: 100, status: 'SUSPENDED' }); assert.match((await ok(client.wallet())).spending.explanation, /Contact STECHAD support/);

    intercept = () => 'drop';
    const down = await ok(client.wallet());
    assert.deepEqual([down.live, down.balance_minor, down.transactions, down.total, down.spending.restricted, down.account.account_number], [false, null, null, null, true, wallets.get(ref).accountNumber]);
    assert.deepEqual(await state(organization.organization_id), { status: 'active', external_ref: ref, tier: 'TIER_1', restricted: true, live: false, balance_minor: null });
    // STECHAD's own main wallet, or another wallet's rows, are never shown as this one's.
    intercept = (one) => (one.path.endsWith('/balance') ? success({ balance: 5000000, walletType: 'MERCHANT_MAIN' }) : one.path.endsWith('/transactions') ? success({ transactions: [row({ externalUserRef: 'someone-else' })], totalCount: 1 }) : undefined);
    const foreign = await ok(client.wallet()); assert.deepEqual([foreign.live, foreign.balance_minor, foreign.transactions], [false, null, null]);
    intercept = null; wallets.get(ref).status = 'ACTIVE';
    assert.equal((await ok(client.wallet())).spending.restricted, false);

    // An open wallet stays visible with payroll off and without the plan; before that the usual checks apply.
    await subscription(organization, { plan_id: free.plan_id }); await ok(client.wallet()); await switchTo(false); await ok(client.wallet());
    await refused(as(people.rival, await m.Organization.findOne({ where: { name: 'Rival Works' } })).wallet(), 403, 'PAYROLL_OFF'); await switchTo(true);
    assert.equal(await state(randomUUID()), null);
    await ok(as(people.approver, org).wallet()); await refused(as(people.staff, org).wallet(), 403, 'PAYROLL_FORBIDDEN'); assert.equal((await as(people.rival, organization).wallet()).status, 403);
  });

  test('freezing stops our side first and is finished by repeating it; unfreezing opens Fairsure first', async () => {
    const { organization, owner, client, ref } = await opened('Frost Ltd'), id = organization.organization_id, from = sent.length;
    const freeze = (reason = 'Court order', options) => platform(`/wallets/${id}/freeze`, { body: { reason }, ...options }), unfreeze = (reason = 'Cleared', options) => platform(`/wallets/${id}/unfreeze`, { body: { reason }, ...options });
    for (const act of [freeze, unfreeze]) { await refused(act(''), 400, 'AUDIT_REASON_REQUIRED'); await refused(act('No', { as: viewer }), 403, 'PLATFORM_ACCESS_DENIED'); await refused(act('No', { as: owner }), 403, 'PLATFORM_ACCESS_DENIED'); }
    for (const unknown of [randomUUID(), 'nonsense', (await applied('Unopened Ltd')).organization.organization_id]) await refused(platform(`/wallets/${unknown}/freeze`, { body: { reason: 'x' } }), 404, 'PAYROLL_WALLET_NOT_FOUND');
    assert.equal((await ok(unfreeze())).status, 'active', 'nothing to do');

    let during; intercept = async (one) => { if (one.method !== 'PATCH') return undefined; during = (await walletOf(organization)).status; return 'drop'; };
    const half = await ok(freeze()); assert.equal(during, 'frozen', 'committed before Fairsure is asked');
    assert.deepEqual([half.status, half.bank_side_pending, half.freeze_reason, wallets.get(ref).status], ['frozen', true, 'Court order', 'ACTIVE']);
    assert.equal((await ok(client.wallet())).status, 'frozen'); assert.equal((await require('../services/payroll/wallets').state(id)).status, 'frozen');
    intercept = null;
    const whole = await ok(freeze('Again', { as: second })); assert.deepEqual([whole.status, whole.bank_side_pending, whole.freeze_reason, wallets.get(ref).status], ['frozen', false, 'Court order', 'SUSPENDED']);
    const patches = () => calls.filter((one) => one.method === 'PATCH').length, asked = patches(); await ok(freeze()); assert.equal(patches(), asked, 'confirmed: nothing left to do');
    await eventually(() => mailTo(owner, from), ["Frost Ltd's payroll wallet is frozen"]);
    assert.doesNotMatch(JSON.stringify(sent.slice(from)), /Court order/, 'the reason stays with STECHAD');

    intercept = (one) => (one.method === 'PATCH' ? failure(500, 'down') : undefined);
    await refused(unfreeze(), 502, 'PAYROLL_PROVIDER_UNAVAILABLE'); assert.equal((await walletOf(organization)).status, 'frozen');
    assert.equal((await ok(platform('/wallets?status=frozen'))).wallets[0].bank_side_pending, true, "Fairsure's side is unknown now");
    // Someone freezes it again while Fairsure is opening it: it stays frozen, and says the bank side needs doing.
    intercept = async (one) => { if (one.method === 'PATCH' && one.body.status === 'ACTIVE') { intercept = null; await ok(freeze('Still', { as: second })); } return undefined; };
    await refused(unfreeze(), 409, 'PAYROLL_CHANGED');
    const row = await walletOf(organization); assert.deepEqual([row.status, row.provider_frozen], ['frozen', false]);
    assert.deepEqual(mailTo(owner, from).length, 1);
    const back = await ok(unfreeze()); assert.deepEqual([back.status, back.frozen_at, back.freeze_reason, back.bank_side_pending, wallets.get(ref).status], ['active', null, null, false, 'ACTIVE']);
    await eventually(() => mailTo(owner, from), ["Frost Ltd's payroll wallet is frozen", "Frost Ltd's payroll wallet works again"]);
    const trail = (await m.IdentityAuditLog.findAll({ where: { target_id: id }, order: [['occurred_at', 'ASC']] })).map((entry) => entry.action).filter((action) => action.includes('.wallet_'));
    assert.deepEqual(trail, ['platform.payroll.wallet_frozen', 'platform.payroll.wallet_freeze_retried', 'platform.payroll.wallet_freeze_retried', 'platform.payroll.wallet_unfrozen']);
  });

  test("a freeze or unfreeze that crosses another, or gets no clear answer, never leaves us wrong about Fairsure's side", async () => {
    const { organization, client, ref } = await opened('Crossed Ltd'), id = organization.organization_id;
    const freeze = (options) => platform(`/wallets/${id}/freeze`, { body: { reason: 'Check' }, ...options }), unfreeze = (options) => platform(`/wallets/${id}/unfreeze`, { body: { reason: 'Clear' }, ...options });
    // Only Fairsure's own word that it is suspended counts.
    for (const payload of [{ success: false, message: 'Not allowed' }, { success: true }, { success: true, data: { status: 'ACTIVE' } }]) {
      intercept = (one) => (one.method === 'PATCH' ? { status: 200, payload } : undefined); assert.equal((await ok(freeze())).bank_side_pending, true);
    }
    intercept = null; assert.equal((await ok(freeze())).bank_side_pending, false);
    // Frozen, with Fairsure down: nothing says it holds too much.
    const live = await ok(client.wallet()); intercept = () => 'drop'; const down = await ok(client.wallet()); intercept = null;
    assert.equal(down.spending.explanation, live.spending.explanation); assert.match(down.spending.explanation, /has stopped payments/);
    // Another freeze is confirmed while an unfreeze opens Fairsure's side and gets no answer.
    intercept = async (one) => { if (one.method === 'PATCH' && one.body.status === 'ACTIVE') { intercept = null; await ok(freeze({ as: second })); wallets.get(ref).status = 'ACTIVE'; return 'drop'; } return undefined; };
    await refused(unfreeze(), 502, 'PAYROLL_PROVIDER_UNAVAILABLE');
    assert.deepEqual([(await walletOf(organization)).status, (await walletOf(organization)).provider_frozen], ['frozen', false]);
    assert.equal((await ok(freeze())).bank_side_pending, false); assert.equal(wallets.get(ref).status, 'SUSPENDED', 'freezing again finished it');
    const back = await ok(unfreeze()); assert.deepEqual([back.status, back.restricted], ['active', false], 'no longer stored as restricted');
    // A freeze reaches Fairsure only after the unfreeze: unfreezing again opens it, once.
    intercept = async (one) => { if (one.method === 'PATCH' && one.body.status === 'SUSPENDED') { intercept = null; await ok(unfreeze({ as: second })); } return undefined; };
    assert.equal((await ok(freeze())).status, 'active'); assert.equal(wallets.get(ref).status, 'SUSPENDED');
    assert.equal((await require('../services/payroll/wallets').state(id)).restricted, true, 'nothing is paid from it meanwhile');
    intercept = () => 'drop'; await refused(unfreeze(), 502, 'PAYROLL_PROVIDER_UNAVAILABLE'); intercept = null;
    const mails = sent.length, open = await ok(unfreeze()); assert.deepEqual([open.status, open.restricted, wallets.get(ref).status], ['active', false, 'ACTIVE']);
    const patches = calls.filter((one) => one.method === 'PATCH').length; await ok(unfreeze()); assert.equal(calls.filter((one) => one.method === 'PATCH').length, patches);
    await (await walletOf(organization)).update({ spend_restricted: true }); assert.equal((await ok(unfreeze())).restricted, false, 'what we stored is out of date');
    assert.equal(sent.length, mails, 'owners already know it works');
    assert.equal(await m.IdentityAuditLog.count({ where: { target_id: id, action: 'platform.payroll.wallet_unfreeze_retried' } }), 1);
  });

  test('STECHAD lists wallets by status from what is stored', async () => {
    const asked = calls.length, all = await ok(platform('/wallets?size=2', { as: viewer }));
    assert.equal(all.total, await m.PayrollWallet.count()); assert.equal(all.wallets.length, 2);
    assert.deepEqual(Object.keys(all.wallets[0]).sort(), ['account_last4', 'bank_name', 'bank_side_pending', 'external_ref', 'freeze_reason', 'frozen_at', 'legal_name', 'opened_at', 'organization', 'restricted', 'status', 'tier', 'withdrawal_account']);
    assert.equal((await ok(platform('/wallets?status=creating'))).total, 0); await refused(platform('/wallets?status=open'), 400, 'PAYROLL_STATUS_INVALID');
    assert.equal(calls.length, asked);
  });

  test('account checks for the withdrawal account share the 10-a-minute limit', async () => {
    const manager = as(people.manager, org); let last;
    for (let i = 0; i < 11; i += 1) last = await manager.account('123');
    assert.deepEqual([last.status, last.code], [429, 'PAYROLL_LOOKUP_LIMITED']);
  });

  test('BVN, NIN and date of birth are in no answer, log line, audit, notice or email', async () => {
    const audits = JSON.stringify([await m.AuditLog.findAll(), await m.IdentityAuditLog.findAll()]), notices = JSON.stringify([sent, await m.Notification.findAll()]), logs = logged.join('\n');
    for (const [where, text] of Object.entries({ answers: answers.join('\n'), audits, notices, logs, stored: JSON.stringify([await m.PayrollApplication.findAll(), await m.PayrollWallet.findAll()]) })) {
      assert.ok(text.length > 100 || where === 'logs', where); for (const secret of [BVN, NIN, BVN2, NIN2]) assert.equal(text.includes(secret), false, `${where} holds a BVN or NIN`);
    }
    for (const [where, text] of Object.entries({ audits, notices, logs })) assert.doesNotMatch(text, new RegExp(`${BORN}|31-Jan-1985|${ACCOUNT}`), where);
    assert.deepEqual((await m.AuditLog.findAll()).filter((row) => /^payroll(?!\.)/.test(row.action)), [], 'the generic model audits skip payroll');
    assert.deepEqual(logged.filter((line) => /Payroll (request|wallet|document)|Platform request failed/.test(line)), [], 'nothing failed on the way');
  });

  test('startup accepts the new tables, and purging an organization erases its application and files but keeps its wallet', async () => {
    const report = await require('../services/tenancyReadiness').assertTenancyReady(db);
    assert.equal(report.ok, true); assert.deepEqual(report.unclassifiedTables, []);
    const mine = (name) => name.startsWith(`organizations/${org.organization_id}/`), others = [...files.keys()].filter((name) => !mine(name)).length;
    assert.equal([...files.keys()].filter(mine).length, 3); const [applications, open] = [await m.PayrollApplication.count(), await m.PayrollWallet.count()];
    await ok(platform(`/wallets/${org.organization_id}/freeze`, { body: { reason: 'Owner Olu under review' } })); const held = await walletOf(org);
    await m.Organization.update({ status: 'archived', purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: org.organization_id } });
    assert.ok(await require('../services/organizationPurge').purge(org.organization_id));
    for (const model of [m.PayrollApplication, m.PayrollApplicationDocument]) assert.equal(await model.count({ where: { organization_id: org.organization_id } }), 0, model.name);
    assert.deepEqual([[...files.keys()].filter(mine).length, files.size], [0, others]);
    assert.deepEqual([await m.PayrollApplication.count(), await m.PayrollWallet.count()], [applications - 1, open]);
    // What finds the money stays, and STECHAD still sees whose it was; who froze it and why is only in its own audit log.
    const kept = await walletOf(org); for (const key of ['external_ref', 'provider_wallet_id', 'account_number', 'bank_name', 'status', 'provider_frozen']) assert.equal(kept[key], held[key], key);
    assert.deepEqual([kept.freeze_reason, kept.frozen_by_user_id], [null, null]);
    const row = (await ok(platform('/wallets?status=frozen'))).wallets.find((one) => one.external_ref === held.external_ref); assert.deepEqual([row.organization.name, row.organization.status], ['Kora Studio', 'archived']);
    await assert.rejects(m.Organization.destroy({ where: { organization_id: org.organization_id } }), 'the wallet still points at its organization');
  });
}
