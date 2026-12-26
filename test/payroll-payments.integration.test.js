// HR Payroll slice 4 over HTTP and PostgreSQL, with a local stand-in for Fairsure that counts the money it really
// moves: approving with a code and a second person, paying every payslip once or not at all whatever Fairsure, the
// network, a crash or another server process does, holds, paying again, returned payments and the webhook.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID, createHmac } = require('node:crypto');
const { once } = require('node:events');
const { spawn, execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll payments HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize, Op } = require('sequelize');
  const schema = `payroll_payments_${randomUUID().replaceAll('-', '')}`;
  // Two connections, as in production: a transaction held open while Fairsure is called, or a query outside its
  // transaction, stalls here.
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 2, min: 0, acquire: 15000 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const stub = (name, exports) => { const file = require.resolve(name); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  stub('../config/database', db);
  const KEY = 'fairsure-private-key';
  Object.assign(process.env, { NODE_ENV: 'test', BILLING_ENFORCED: 'true', PRODUCT_ACCESS_ENFORCED: 'true', TENANCY_ENFORCED: 'true', JWT_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(), FAIRSURE_WALLET_API_KEY: 'test-wallet-key', FAIRSURE_PRIVATE_KEY: KEY, FAIRSURE_TEST_TIMEOUT_MS: '700', FAIRSURE_WALLET_LIMIT_NAIRA: '0' });
  const sent = [], logged = [], spoken = {};
  let mailDown = false;
  stub('../utils/sendEmail', async (mail) => { if (mailDown) throw new Error('mail is down'); sent.push(mail); });
  stub('../config/gcpStorage', { bucket: { file: () => ({ delete: async () => {} }) }, getV4ReadSignedUrl: async (name) => name });
  const m = require('../models');
  const payments = require('../services/payroll/payments');
  const root = require('node:path').resolve(__dirname, '..');
  const PERIOD = '2026-12', NET = 24578800, FEE = 5000; // ₦300,000 a month: docs/payroll-examples.md, example A
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  let server, bank, origin, studio, free, operator;

  // ---- Fairsure ----
  // Each account number can be given what happens to its next transfers and lookups; the rest go through.
  const wallets = new Map(), records = new Map(), posts = [], transfers = new Map(), lookups = new Map();
  let onLookup = null;
  // Records that aren't ours.
  const LIES = { 'wrong amount': { amount: 1 }, 'wrong wallet': { externalUserRef: 'stechad-someone-else' }, 'main wallet': { walletType: 'MERCHANT_MAIN' }, 'main wallet, no name': { walletType: 'MERCHANT_MAIN', externalUserRef: null }, 'no wallet': { walletType: undefined, externalUserRef: undefined } };
  const BROKEN = ['drop', 'silent', '500', '429', 'garbage'];
  const failure = (status, message) => ({ status, payload: { success: false, message } });
  const success = (data, status = 200) => ({ status, payload: { success: true, message: 'ok', data } });
  const broken = (how) => (['drop', 'silent'].includes(how) ? how : how === 'garbage' ? { status: 200, text: '<html>' } : failure(Number(how), 'Something went wrong'));
  const facts = (record) => success({ transactionId: record.id, type: 'PAYOUT', status: record.status, amount: record.minor / 100, fee: record.fee / 100, reference: record.reference, gatewayResponse: record.said, walletType: 'MERCHANT_SUB_USER', externalUserRef: record.wallet, ...record.lies });
  // Money leaves with the record and comes back when it fails.
  function become(record, status) {
    const moving = (each) => each !== 'FAILED' && each !== 'REVERSED', wallet = wallets.get(record.wallet);
    if (moving(record.status) !== moving(status)) wallet.balance += (moving(status) ? -1 : 1) * (record.minor + record.fee);
    record.status = status;
  }
  function transfer(body) {
    const known = records.get(body.merchantReference), wallet = wallets.get(body.externalUserRef), account = body.recipientAccountNumber;
    const how = transfers.get(account)?.shift() || 'SUCCESS', [first, then] = how.split(' then '), minor = Math.round(body.amount * 100);
    posts.push({ reference: body.merchantReference, account, minor, repeated: Boolean(known), narration: body.narration, exact: body.amount === minor / 100 });
    if (BROKEN.includes(how)) return broken(how);
    // In the order and the words of the real one: only the request's format comes before a repeated reference.
    if (how === 'bad account') return failure(400, 'Validation failed: recipientAccountNumber recipientAccountNumber must be 10 digits');
    if (known) return failure(409, `Transaction with reference '${body.merchantReference}' already processed.`);
    if (how === 'puzzling') return failure(400, 'Compliance review required');
    if (how === 'too much') return failure(422, 'Single payout amount 1000001 exceeds maximum permitted limit of 1000000.00');
    if (!wallet) return failure(404, `Sub-user wallet not found for externalUserRef '${body.externalUserRef}' under merchant 'M-1'`);
    const fee = body.amount <= 20000 ? 1000 : body.amount < 50000 ? 2500 : 5000;
    if (wallet.status !== 'ACTIVE') return failure(400, `Sub-user '${body.externalUserRef}' is SUSPENDED. Outgoing payouts are suspended.`);
    if (wallet.balance > wallet.limit) return failure(403, `Wallet is spend-restricted: Balance of ₦${wallet.balance / 100}.00 exceeds TIER_1 limit of ₦${wallet.limit / 100}.00. Upgrade KYC to unlock spend.`);
    if (wallet.balance < minor + fee) return failure(422, `Insufficient balance in wallet W-1. Available: ${wallet.balance / 100}, Required: ${(minor + fee) / 100} (Transfer: ${minor / 100} + Fee: ${fee / 100})`);
    const status = ['FAILED', 'PENDING', 'PENDING_APPROVAL'].includes(first) ? first : 'SUCCESS';
    const record = { id: `T-${records.size + 1}`, reference: body.merchantReference, wallet: body.externalUserRef, account, minor, fee, status: 'FAILED', said: status === 'FAILED' ? '57 | Beneficiary account 7012345601 cannot receive' : 'Approved', turnsInto: status === 'PENDING' && then };
    records.set(record.reference, record); become(record, status);
    record.lies = LIES[first];
    return BROKEN.includes(then) ? broken(then) : { ...facts(record), status: 201 };
  }
  function answer({ method, path, query, body }) {
    if (method === 'POST' && path === '/api/v1/payouts/single') return transfer(body);
    const [, , , group, name] = path.split('/');
    if (group === 'payouts') {
      const record = records.get(name), account = record?.account ?? posts.find((post) => post.reference === name)?.account, how = lookups.get(account)?.shift();
      onLookup?.(name);
      if (how === 'none') return failure(404, `Payout transaction not found for reference: ${name}`);
      if (how) return broken(how);
      if (!record) return failure(404, `Payout transaction not found for reference: ${name}`);
      const reply = facts(record);
      if (record.turnsInto) { become(record, record.turnsInto); record.turnsInto = null; }
      return reply;
    }
    const wallet = wallets.get(decodeURIComponent(path.split('/')[5] || '') || query.get('externalUserRef'));
    if (!wallet || wallet.down) return wallet ? 'drop' : failure(404, 'Not found');
    if (path.endsWith('/balance')) return success({ balance: wallet.balance / 100, status: wallet.status, walletType: 'SUB_USER' });
    return success({ walletId: 'W-1', accountNumber: '9000000001', bankName: 'Fairsure MFB', status: wallet.status });
  }
  // What each account really received, in how many transfers.
  const received = (account) => { const kept = [...records.values()].filter((record) => record.account === account && !['FAILED', 'REVERSED'].includes(record.status)); return [kept.length, kept.reduce((sum, record) => sum + record.minor, 0)]; };
  const ONCE = [1, NET], NEVER = [0, 0];

  // ---- STECHAD ----
  async function call(path, { body, method = body ? 'POST' : 'GET', as, organization } = {}) {
    const response = await fetch(`${origin}/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${as.token}`, ...(organization ? { 'x-organization-id': organization.organization_id } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  async function ok(promise) { const response = await promise; assert.equal(response.status, 200, JSON.stringify(response)); return response.data ?? response; }
  async function refused(promise, status, code) { const response = await promise; assert.deepEqual([response.status, response.code], [status, code], JSON.stringify(response)); return response; }
  let made = 0;
  async function identity(first_name, last_name) {
    const row = await m.User.create({ email: `${first_name.toLowerCase()}${made += 1}@pay.example.test`, first_name, last_name, is_verified: true, role_id: null });
    row.token = (await require('../services/authSessions').createSession(row)).token; return row;
  }
  async function hire(c, user, role, membership_role = 'member') {
    const membership = await m.OrganizationMembership.create({ organization_id: c.id, user_id: user.user_id, membership_role });
    await ok(call(`/organizations/${c.id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: role.role_id }, as: c.owner }));
    return membership;
  }
  let numbers = 1000000000;
  async function account(c, user, number = String(numbers += 1)) {
    const owner = { organization_id: c.id, user_id: user.user_id };
    await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { ...owner, status: 'active' } });
    await m.PayrollBankAccount.create({ ...owner, bank_code: '000014', bank_name: 'Access Bank', account_number: number, account_name: 'THE PERSON', status: 'active', requested_by_user_id: user.user_id });
    user.account = number;
  }
  const payOf = (c, user, values) => m.PayrollPerson.upsert({ organization_id: c.id, user_id: user.user_id, gross_minor: 30000000, tax_state: 'Lagos', pension_provider: 'Stanbic', pension_pin: 'PEN1', ...values });
  const custom = (c, name, permission_keys) => m.Role.create({ organization_id: c.id, product_key: 'hr', role_key: `custom_${name}`, name, is_system: false, permissions_managed: true, permission_keys });
  const NAMES = ['Ada', 'Ben', 'Chi', 'Dan', 'Efe', 'Fay', 'Gus', 'Hal', 'Ify', 'Jon', 'Kay', 'Lea'];
  // An organization with an open wallet, someone who prepares, someone who approves, and people to pay ₦245,788 each.
  async function company({ staff = 3, balance = 1000000000, managers = true } = {}) {
    const c = { owner: await identity('Olu', 'Owner') };
    const response = await call('/organizations/setup', { body: { name: `Kora ${made}` }, as: c.owner }); assert.equal(response.status, 201, JSON.stringify(response));
    c.id = response.data.organization.organization_id; c.organization = await m.Organization.findByPk(c.id); c.ref = `stechad-${c.id}`;
    await m.BillingSubscription.update({ plan_id: studio.plan_id, seat_quantity: 50 }, { where: { organization_id: c.id } });
    c.roles = Object.fromEntries((await m.Role.findAll({ where: { organization_id: c.id } })).map((role) => [role.role_key, role]));
    if (managers) {
      c.preparer = await identity('Bola', 'Ade'); await hire(c, c.preparer, await custom(c, 'officer', ['hr.staff', 'hr.payroll.prepare']));
      c.approver = await identity('Kemi', 'Cole'); await hire(c, c.approver, await custom(c, 'approver', ['hr.staff', 'hr.payroll.approve']));
    }
    for (const user of [c.owner, c.preparer, c.approver].filter(Boolean)) await payOf(c, user, { included: false });
    c.staff = [];
    for (const name of NAMES.slice(0, staff)) { const user = await identity(name, 'Eze'); await hire(c, user, c.roles.staff); await payOf(c, user); await account(c, user); c.staff.push(user); }
    await m.PayrollWallet.create({ organization_id: c.id, external_ref: c.ref, status: 'active', provider_wallet_id: c.ref, account_number: String(9000000000 + made), bank_name: 'Fairsure MFB', opened_at: new Date() });
    c.wallet = { status: 'ACTIVE', balance, limit: Infinity }; wallets.set(c.ref, c.wallet);
    c.at = (path, as, body) => call(`/payroll${path}`, { as, body, organization: c.organization });
    return c;
  }
  async function submitted(c, as = c.preparer, period = PERIOD) {
    const run = await ok(c.at('/runs', as, { period }));
    return ok(c.at(`/runs/${run.id}/submit`, as, { revision: run.revision }));
  }
  const open = (c, run, as = c.approver) => ok(c.at(`/runs/${run.id}`, as));
  const page = (c, run, as = c.approver) => ok(c.at(`/runs/${run.id}/approval`, as));
  const minuteLater = () => db.query(`UPDATE "${schema}".confirmation_codes SET created_at = created_at - interval '2 minutes'`);
  async function codeFor(c, run, as = c.approver) {
    await minuteLater(); await ok(c.at(`/runs/${run.id}/approval-code`, as, { revision: run.revision }));
    return sent.findLast((mail) => mail.to === as.email && mail.replacements.code).replacements.code;
  }
  const approve = async (c, run, as = c.approver) => c.at(`/runs/${run.id}/approve`, as, { revision: run.revision, code: await codeFor(c, run, as) });
  // Everything unfinished is due now; `died` also ends the claims of workers that are gone.
  const pass = (died) => db.query(`UPDATE "${schema}".payroll_payments SET next_check_at = now() - interval '1 second'${died ? ", claimed_until = now() - interval '1 second'" : ''} WHERE status IN ('queued', 'sending', 'pending')`);
  const rowOf = (run) => m.PayrollRun.findByPk(run.id);
  // Rounds of paying, with time passing between them, until nothing is unfinished.
  async function finish(run, died) {
    await payments.kick();
    for (let round = 0; round < 15 && (await rowOf(run)).status === 'paying'; round += 1) { await pass(died); await payments.kick(); }
    return (await rowOf(run)).status;
  }
  const paymentsOf = (run, user) => m.PayrollPayment.findAll({ where: { run_id: run.id, ...(user ? { user_id: user.user_id } : {}) }, order: [['attempt', 'ASC']] });
  const slipOf = (run, user) => m.PayrollPayslip.findOne({ where: { run_id: run.id, user_id: user.user_id } });
  async function paidUp(c, run) { const response = await approve(c, run); await ok(response); return finish(run); }
  const again = async (c, run, users, as = c.preparer) => c.at(`/runs/${run.id}/pay-again`, as, { payslip_ids: await Promise.all(users.map(async (user) => (await slipOf(run, user)).payslip_id)), revision: (await rowOf(run)).revision });
  const notices = async (c, kind) => (await m.Notification.findAll({ where: { organization_id: c.id }, order: [['created_at', 'ASC']] })).filter((row) => row.metadata.kind === `payroll.${kind}`);
  const told = async (c, kind) => (await notices(c, kind)).map((row) => row.user_id).sort();
  const ids = (...users) => users.map((user) => user.user_id).sort();
  const actions = async (c) => (await m.AuditLog.findAll({ where: { organization_id: c.id, action: { [Op.like]: 'payroll.%' } }, order: [['occurred_at', 'ASC']] })).map((row) => row.action.slice(8));
  const mailTo = (user) => sent.filter((mail) => mail.to === user.email).map((mail) => mail.subject);
  async function eventually(read, expected) { for (let i = 0; i < 150; i += 1) { try { assert.deepEqual(await read(), expected); return; } catch { await wait(20); } } assert.deepEqual(await read(), expected); }
  // What must hold after anything at all: money moved once for every payslip that says paid, and never for the others.
  async function honest(c, run) {
    for (const user of c.staff) {
      const slip = await slipOf(run, user), rows = await paymentsOf(run, user), moved = received(slip.bank.account_number);
      assert.deepEqual(moved, slip.paid_at ? [1, Number(slip.net_minor)] : NEVER, `${user.first_name} ${JSON.stringify(rows.map((row) => [row.status, row.failure_reason]))}`);
      assert.equal(rows.filter((row) => row.status === 'succeeded').length, slip.paid_at ? 1 : 0);
    }
  }
  const worker = (die) => { const child = spawn(process.execPath, ['test/support/payrollWorker.js', url, schema, ...(die ? [die] : [])], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] }); return once(child, 'exit'); };
  const webhook = (body, signature) => { const raw = typeof body === 'string' ? body : JSON.stringify(body); return fetch(`${origin}/api/payroll-webhooks/fairsure`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-paysure-signature': signature ?? createHmac('sha512', KEY).update(raw).digest('hex') }) }, body: raw }).then(async (response) => [response.status, (await response.json().catch(() => ({}))).code]); };

  before(async () => {
    for (const level of ['log', 'info', 'warn', 'error']) { spoken[level] = console[level]; console[level] = (...parts) => { logged.push(parts.map((part) => (part instanceof Error ? `${part.stack} ${JSON.stringify(part)}` : typeof part === 'string' ? part : JSON.stringify(part))).join(' ')); }; }
    bank = http.createServer((req, res) => {
      let text = ''; req.on('data', (part) => { text += part; }).on('end', () => {
        const { pathname: path, searchParams: query } = new URL(req.url, 'http://bank');
        const reply = answer({ method: req.method, path, query, body: text ? JSON.parse(text) : null });
        if (reply === 'drop') req.socket.destroy();
        else if (reply !== 'silent') res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.text ?? JSON.stringify(reply.payload));
      });
    }).listen(0, '127.0.0.1');
    await once(bank, 'listening');
    process.env.FAIRSURE_WALLET_API_BASE_URL = `http://127.0.0.1:${bank.address().port}`;

    await db.createSchema(schema); await db.sync();
    const migrate = (name) => require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    const script = (name) => execute(process.execPath, [`scripts/${name}.js`, '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const tableName of ['payroll_payments', 'payroll_wallets', 'payroll_application_documents', 'payroll_applications', 'payroll_payslips', 'payroll_runs', 'payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await db.getQueryInterface().dropTable({ tableName, schema });
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await script('migrate-tenancy');
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await migrate(name);
    await script('migrate-product-access');
    await migrate('20261202120000-product-billing');
    await script('migrate-billing');
    for (const name of ['20261226100000-payroll-people', '20261226110000-payroll-payslips', '20261226120000-payroll-wallets', '20261226130000-payroll-payments', '20261226130000-payroll-payments', '20261226140000-payroll-fee']) await migrate(name); // rerunnable

    const app = require('express')(); app.use('/api/payroll-webhooks', require('../routes/payrollWebhook')); app.use(require('express').json());
    require('../utils/audit').installAuditing(m); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/payroll', require('../routes/payrollRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
    studio = await m.BillingPlan.create({ product_key: 'hr', plan_key: 'studio', version: 1, name: 'Studio', currency: 'NGN', base_amount_minor: 100000, seat_amount_minor: 0, included_seats: 50, max_seats: 50, trial_days: 0, grace_days: 7, features: require('../services/billing/domain').defaultFeatures(), visibility: 'internal', available: true });
    free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } });
    operator = await identity('Ope', 'Rator'); await m.PlatformRoleGrant.create({ user_id: operator.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key: 'platform_super_admin' } })).role_id });
    await switchTo(true);
  });
  const switchTo = (enabled) => m.PayrollSettings.upsert({ settings_key: 'platform', enabled });
  beforeEach(() => { transfers.clear(); lookups.clear(); posts.length = 0; onLookup = null; mailDown = false; });
  after(async () => {
    Object.assign(console, spoken);
    for (const each of [server, bank]) if (each) { each.closeAllConnections(); await new Promise((resolve) => { each.close(resolve); }); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  });

  test('a payroll is approved with a code by someone else, and everyone is paid exactly once', async () => {
    const c = await company(), [ada, ben, chi] = c.staff;
    await payOf(c, chi, { paid_outside: true });
    const manager = await identity('Mina', 'Manager'); await hire(c, manager, c.roles.admin); await payOf(c, manager); await account(c, manager);
    const run = await submitted(c), first = await page(c, run);
    assert.deepEqual({ ...first, run: first.run.status }, { run: 'submitted', payslips: null, transfers: 3, net_minor: 3 * NET, fees_minor: 3 * FEE, total_minor: 3 * (NET + FEE), balance_minor: 1000000000, shortfall_minor: 0, blockers: [], may_approve: true, why_not: null });
    const answered = await ok(c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision }));
    assert.equal(answered.email, c.approver.email); assert.ok(+new Date(answered.expires_at) - Date.now() > 9 * 60000);
    const mail = sent.at(-1);
    assert.deepEqual([mail.to, mail.subject], [c.approver.email, 'Your code to approve payroll for December 2026']); assert.match(mail.replacements.message, /December 2026 payroll of Kora/);
    const begun = await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code: mail.replacements.code }));
    assert.deepEqual([begun.status, begun.approver.name, begun.revision, begun.hold, begun.pay_again], ['paying', 'Kemi Cole', run.revision + 1, null, null]); assert.ok(begun.approved_at);
    assert.equal(begun.payments.total, 3);
    assert.equal(await finish(run), 'paid');
    // One transfer each, to the account on the payslip, for the net pay to the kobo, from this organization's wallet.
    assert.deepEqual(posts.map((post) => [post.account, post.minor, post.repeated, post.exact, post.narration]).sort(), [ada, ben, manager].map((user) => [user.account, NET, false, true, 'Salary December 2026']).sort());
    assert.equal(c.wallet.balance, 1000000000 - 3 * (NET + FEE)); assert.deepEqual(received(chi.account), NEVER);
    const opened = await open(c, run), slip = opened.payslips.find((each) => each.user_id === ada.user_id);
    assert.deepEqual(opened.run.payments, { total: 3, paid: 3, failed: 0, unfinished: 0, paid_minor: 3 * NET, fees_minor: 3 * FEE });
    assert.deepEqual({ ...slip.payment, sent_at: null, settled_at: null }, { status: 'succeeded', attempt: 1, fee_minor: FEE, failure_reason: null, sent_at: null, settled_at: null });
    assert.ok(slip.payment.sent_at && slip.payment.settled_at && slip.paid_at); assert.equal(opened.payslips.find((each) => each.user_id === chi.user_id).payment, null);
    const [row] = await paymentsOf(run, ada);
    assert.deepEqual([Number(row.amount_minor), Number(row.fee_minor), row.bank.account_number, row.approved_by_user_id, row.kind, row.provider_transaction_id], [NET, FEE, ada.account, c.approver.user_id, 'salary', records.get(row.reference).id]);
    // Everyone hears about it once, where they can open it, without a word about how much.
    await eventually(async () => [ada, ben, chi, manager].map((user) => mailTo(user).length), [1, 1, 1, 1]);
    assert.deepEqual(await told(c, 'payslip_ready'), ids(ada, ben, chi, manager));
    assert.deepEqual((await notices(c, 'payslip_ready')).map((notice) => [notice.user_id === manager.user_id, notice.action_url]).sort(), [[false, '/dashboard/staff/payslips'], [false, '/dashboard/staff/payslips'], [false, '/dashboard/staff/payslips'], [true, '/admin/payslips']]);
    assert.deepEqual(await told(c, 'run_paid'), ids(c.preparer, c.approver));
    assert.equal((await ok(c.at('/me/payslips', ada))).length, 1);
    assert.deepEqual((await actions(c)).filter((action) => action.startsWith('run_') || action.startsWith('approval')), ['run_created', 'run_submitted', 'approval_code_sent', 'run_approved', 'run_paid']);
    assert.equal('alone' in (await m.AuditLog.findOne({ where: { organization_id: c.id, action: 'payroll.run_approved' } })).changes, false);
    // Nothing more happens, however often the worker runs.
    await payments.kick(); assert.equal(await finish(run), 'paid'); assert.equal(posts.length, 3); await honest(c, run);
  });

  test('money is refused to the kobo, and a blocked approval keeps its code', async () => {
    const c = await company({ balance: 3 * (NET + FEE) - 1 }), [ada] = c.staff, run = await submitted(c);
    const short = await page(c, run);
    assert.deepEqual([short.shortfall_minor, short.balance_minor, short.blockers.map((each) => each.code), short.may_approve], [1, 3 * (NET + FEE) - 1, ['wallet_short'], true]);
    assert.match(short.blockers[0].message, /^The wallet is ₦0\.01 short/);
    const code = await codeFor(c, run), attempt = () => c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code });
    const answer = await refused(attempt(), 409, 'PAYROLL_APPROVAL_BLOCKED'); assert.deepEqual(answer.blockers, short.blockers);
    const cases = [
      ['wallet_unreachable', async () => { c.wallet.down = true; }, async () => { c.wallet.down = false; }],
      ['wallet_frozen', () => m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }), () => m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } })],
      ['wallet_closed', () => m.PayrollWallet.update({ status: 'closed' }, { where: { organization_id: c.id } }), () => m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } })],
      ['wallet_missing', () => m.PayrollWallet.update({ status: 'creating' }, { where: { organization_id: c.id } }), () => m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } })],
      ['wallet_restricted', async () => { c.wallet.status = 'SUSPENDED'; }, async () => { c.wallet.status = 'ACTIVE'; }],
      ['wallet_restricted', async () => { process.env.FAIRSURE_WALLET_LIMIT_NAIRA = '700000'; }, async () => { process.env.FAIRSURE_WALLET_LIMIT_NAIRA = '0'; }],
      ['bank_changed', () => account(c, ada, '7000000001'), async () => {}],
    ];
    c.wallet.balance += 1;
    for (const [expected, breakIt, mendIt] of cases) {
      await breakIt();
      const seen = await page(c, run); assert.deepEqual(seen.blockers.map((each) => each.code), [expected]);
      if (expected === 'wallet_unreachable') assert.deepEqual([seen.balance_minor, seen.shortfall_minor], [null, null]);
      if (expected === 'bank_changed') assert.deepEqual(seen.blockers[0].people.map((each) => [each.user_id, each.name]), [[ada.user_id, 'Ada Eze']]);
      await refused(attempt(), 409, 'PAYROLL_APPROVAL_BLOCKED'); await mendIt();
    }
    assert.equal(await m.PayrollPayment.count({ where: { organization_id: c.id } }), 0);
    // Back to the account on the payslip: exactly enough money, and the same code still works.
    await account(c, ada, (await slipOf(run, ada)).bank.account_number);
    await ok(attempt()); assert.equal(await finish(run), 'paid'); assert.equal(c.wallet.balance, 0); await honest(c, run);
  });

  test('a second person approves; an owner may only when nobody else can', async () => {
    const c = await company({ staff: 1 }), rival = await company({ staff: 1 }), [ada] = c.staff;
    const boss = await identity('Bisi', 'Boss'); const seat = await hire(c, boss, c.roles.super_admin, 'admin'); await payOf(c, boss, { included: false });
    const post = (run, as, at = c) => [at.at(`/runs/${run.id}/approval-code`, as, { revision: run.revision }), at.at(`/runs/${run.id}/approve`, as, { revision: run.revision, code: '123456' })];
    let run = await submitted(c, boss);
    for (const attempt of post(run, boss)) await refused(attempt, 403, 'PAYROLL_OWN_RUN');
    for (const attempt of post(run, c.preparer)) await refused(attempt, 403, 'PAYROLL_FORBIDDEN');
    const seen = await page(c, run, boss); assert.deepEqual([seen.may_approve, seen.why_not.code], [false, 'PAYROLL_OWN_RUN']);
    assert.equal((await page(c, run, c.preparer)).why_not.code, 'PAYROLL_FORBIDDEN');
    for (const attempt of [...post(run, ada), c.at(`/runs/${run.id}/approval`, ada), c.at(`/runs/${run.id}/pay-again`, c.approver, { payslip_ids: [] })]) await refused(attempt, 403, 'PAYROLL_FORBIDDEN');
    // Another organization's payroll doesn't exist, whoever asks.
    for (const attempt of [...post(run, rival.approver, rival), rival.at(`/runs/${run.id}/approval`, rival.approver), rival.at(`/runs/${run.id}/pay-again`, rival.preparer, { payslip_ids: [randomUUID()], revision: run.revision })]) await refused(attempt, 404, 'PAYROLL_RUN_NOT_FOUND');
    for (const attempt of post(run, rival.approver)) assert.equal((await attempt).status, 403);
    await ok(c.at(`/runs/${run.id}/return`, boss, { revision: run.revision }));
    // The owner prepares: others can approve, so not alone. Then one is suspended and the other's rights go.
    run = await ok(c.at(`/runs/${run.id}/submit`, c.owner, { revision: run.revision + 1 }));
    for (const attempt of post(run, c.owner)) await refused(attempt, 403, 'PAYROLL_OWN_RUN');
    await seat.update({ status: 'suspended' });
    for (const attempt of post(run, c.owner)) await refused(attempt, 403, 'PAYROLL_OWN_RUN');
    await (await m.Role.findOne({ where: { organization_id: c.id, role_key: 'custom_approver' } })).update({ permission_keys: ['hr.staff'] });
    assert.equal((await page(c, run, c.owner)).may_approve, true);
    assert.equal(await finish((await ok(approve(c, run, c.owner)), run)), 'paid'); await honest(c, run);
    assert.deepEqual((await m.AuditLog.findOne({ where: { organization_id: c.id, action: 'payroll.run_approved' } })).changes, { period: PERIOD, pay_again: false, alone: true });
    // Alone but not an owner: still someone else's to approve.
    const lone = await company({ staff: 1, managers: false }), chief = await identity('Cy', 'Chief');
    await hire(lone, chief, lone.roles.super_admin, 'admin'); await payOf(lone, chief, { included: false });
    const own = await submitted(lone, chief); await m.OrganizationMembership.update({ status: 'suspended' }, { where: { organization_id: lone.id, user_id: lone.owner.user_id } });
    for (const attempt of post(own, chief, lone)) await refused(attempt, 403, 'PAYROLL_OWN_RUN');
  });

  test('a code works once, for the person and the exact payroll it was sent for', async () => {
    const c = await company({ staff: 1 }), second = await identity('Sade', 'Second'); await hire(c, second, await m.Role.findOne({ where: { organization_id: c.id, role_key: 'custom_approver' } })); await payOf(c, second, { included: false });
    let run = await submitted(c);
    const give = (code, as = c.approver, revision = run.revision) => c.at(`/runs/${run.id}/approve`, as, { revision, code });
    const code = await codeFor(c, run), recent = await refused(c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision }), 429, 'CONFIRMATION_CODE_RECENT');
    assert.ok(recent.retry_at);
    for (const wrong of [undefined, '', 'abcdef', 123456, code === '000000' ? '000001' : '000000']) await refused(give(wrong), 400, 'CONFIRMATION_CODE_INVALID');
    await refused(give(code, second), 400, 'CONFIRMATION_CODE_INVALID');
    for (const attempt of [give(code, c.approver, run.revision - 1), give(code, c.approver, null), c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision - 1 }), c.at(`/runs/${run.id}/approval-code`, c.approver, {})]) await refused(attempt, 409, 'PAYROLL_CHANGED');
    // Returned, changed and submitted again: the old code is for the old payroll.
    const draft = await ok(c.at(`/runs/${run.id}/return`, c.approver, { revision: run.revision, reason: 'Check Ada' }));
    for (const attempt of [give(code, c.approver, draft.revision), c.at(`/runs/${run.id}/approval`, c.approver), c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: draft.revision })]) await refused(attempt, 409, 'PAYROLL_WRONG_STATUS');
    run = await ok(c.at(`/runs/${run.id}/submit`, c.preparer, { revision: draft.revision }));
    await refused(give(code, c.approver, run.revision - 2), 409, 'PAYROLL_CHANGED'); await refused(give(code), 400, 'CONFIRMATION_CODE_INVALID');
    // Expired, and used up by wrong tries.
    const late = await codeFor(c, run); await db.query(`UPDATE "${schema}".confirmation_codes SET expires_at = now() WHERE consumed_at IS NULL`); await refused(give(late), 400, 'CONFIRMATION_CODE_INVALID');
    const worn = await codeFor(c, run); for (let i = 0; i < 5; i += 1) await refused(give(worn === '000000' ? '000001' : '000000'), 400, 'CONFIRMATION_CODE_INVALID'); await refused(give(worn), 400, 'CONFIRMATION_CODE_INVALID');
    // An email that can't be sent says so.
    await minuteLater(); mailDown = true; await refused(c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision }), 502, 'EMAIL_UNAVAILABLE'); mailDown = false;
    assert.equal(await m.PayrollPayment.count({ where: { organization_id: c.id } }), 0);
    const good = await codeFor(c, run); await ok(give(good)); await refused(give(good), 409, 'PAYROLL_WRONG_STATUS');
    assert.equal(await finish(run), 'paid'); await honest(c, run);
  });

  test('two approvals at once pay once, and two payrolls never spend the same money', async () => {
    const c = await company({ balance: 3 * (NET + FEE) }), second = await identity('Sade', 'Second'); await hire(c, second, await m.Role.findOne({ where: { organization_id: c.id, role_key: 'custom_approver' } })); await payOf(c, second, { included: false });
    const run = await submitted(c), codes = [await codeFor(c, run), await codeFor(c, run, second)];
    const both = await Promise.all([[c.approver, codes[0]], [second, codes[1]], [c.approver, codes[0]]].map(([as, code]) => c.at(`/runs/${run.id}/approve`, as, { revision: run.revision, code })));
    assert.equal(both.filter((each) => each.status === 200).length, 1, JSON.stringify(both.map((each) => [each.status, each.code])));
    assert.equal((await paymentsOf(run)).length, 3); assert.equal(await finish(run), 'paid'); await honest(c, run);
    // Enough for one of two months.
    const d = await company({ balance: 3 * (NET + FEE) }), other = await identity('Sade', 'Second'); await hire(d, other, await m.Role.findOne({ where: { organization_id: d.id, role_key: 'custom_approver' } })); await payOf(d, other, { included: false });
    for (const user of d.staff) transfers.set(user.account, ['PENDING then SUCCESS']);
    const months = [await submitted(d), await submitted(d, d.preparer, '2026-11')], pairs = [[months[0], d.approver, await codeFor(d, months[0])], [months[1], other, await codeFor(d, months[1], other)]];
    // Each takes a while after it saw that nothing is being paid.
    const { unfinished } = payments; payments.unfinished = async (...args) => { const count = await unfinished(...args); await wait(300); return count; };
    let answers; try { answers = await Promise.all(pairs.map(([each, as, code]) => d.at(`/runs/${each.id}/approve`, as, { revision: each.revision, code }))); } finally { payments.unfinished = unfinished; }
    assert.deepEqual(answers.map((each) => each.status).sort(), [200, 409], JSON.stringify(answers.map((each) => [each.status, each.code])));
    const winner = months[answers.findIndex((each) => each.status === 200)], loser = months[answers.findIndex((each) => each.status === 409)];
    assert.equal((await page(d, loser)).blockers.find((each) => each.code === 'payments_unfinished').message, `The payroll for ${winner === months[0] ? 'December' : 'November'} 2026 is still being paid. Wait until it is done, then try again.`);
    assert.equal(await finish(winner), 'paid');
    assert.deepEqual((await page(d, loser)).blockers.map((each) => each.code), ['wallet_short']); assert.equal((await paymentsOf(loser)).length, 0); assert.equal(d.wallet.balance, 0);
  });

  test('money spent after the balance was read is not spent again', async () => {
    const c = await company({ balance: 3 * (NET + FEE) }), other = await identity('Sade', 'Second'); await hire(c, other, await m.Role.findOne({ where: { organization_id: c.id, role_key: 'custom_approver' } })); await payOf(c, other, { included: false });
    const first = await submitted(c), second = await submitted(c, c.preparer, '2026-11'), code = await codeFor(c, second, other), service = require('../services/payroll/wallets'), { state } = service;
    // The second approval has just heard that the wallet is full when the first one is approved and paid completely.
    service.state = async (id) => { service.state = state; const now = await state(id); await ok(approve(c, first)); assert.equal(await finish(first), 'paid'); return now; };
    const answer = await refused(c.at(`/runs/${second.id}/approve`, other, { revision: second.revision, code }), 409, 'PAYROLL_APPROVAL_BLOCKED');
    assert.deepEqual([answer.blockers.map((each) => each.code), (await paymentsOf(second)).length, c.wallet.balance], [['payments_unfinished'], 0, 0]); assert.match(answer.blockers[0].message, /^Payments of this organization are still being made/, 'no payroll to name: it was paid a moment ago');
  });

  // [what happens to the transfer, what happens to the lookups after it, what the payroll ends as]
  const OUTCOMES = [
    ...BROKEN.map((how) => [[how], [], 'paid']), ...BROKEN.map((how) => [[`SUCCESS then ${how}`], [], 'paid']),
    [['drop', 'silent', '500', '429', 'garbage'], [], 'paid'], [['SUCCESS then silent'], BROKEN, 'paid'], [['500'], ['500', 'drop'], 'paid'],
    [['SUCCESS then drop'], ['none'], 'paid'], [['SUCCESS then drop'], ['none', 'none'], 'paid'], [['SUCCESS then drop'], ['none', 'none', 'none'], 'paid'], // its record shows up late, in the end so late that it is asked for again
    [['PENDING then SUCCESS'], [], 'paid'], [['PENDING then FAILED'], [], 'part_paid'], [['PENDING then SUCCESS'], ['500', 'silent', 'garbage'], 'paid'],
    [['FAILED'], [], 'part_paid'], [['FAILED then silent'], [], 'part_paid'], [['bad account'], [], 'part_paid'], [['bad account', 'bad account'], ['500'], 'part_paid'], [['too much'], [], 'part_paid'],
  ];
  test('whatever goes wrong with a transfer, its money moves once or not at all and the payroll ends right', async () => {
    const c = await company({ staff: 12, balance: 10000000000 });
    // Twelve people at a time, each with a different accident.
    for (let from = 0, month = 1; from < OUTCOMES.length; from += 12, month += 1) {
      const group = OUTCOMES.slice(from, from + 12);
      group.forEach(([how, looks], i) => { transfers.set(c.staff[i].account, [...how]); lookups.set(c.staff[i].account, [...looks]); });
      const run = await submitted(c, c.preparer, `2026-0${month}`), before = c.staff.map((user) => received(user.account)[0]);
      const status = await paidUp(c, run);
      assert.equal(status, group.some(([, , end]) => end === 'part_paid') ? 'part_paid' : 'paid');
      for (const [i, user] of c.staff.entries()) {
        const right = group[i]?.[2] ?? 'paid', [payment, ...more] = await paymentsOf(run, user), label = JSON.stringify(group[i]);
        assert.equal(more.length, 0, label);
        assert.deepEqual([payment.status, received(user.account)[0] - before[i], Boolean((await slipOf(run, user)).paid_at)], right === 'paid' ? ['succeeded', 1, true] : ['failed', 0, false], label);
        // Fairsure is only asked again for a transfer it said it doesn't have.
        const lied = group[i]?.[1].filter((look) => look === 'none').length === 3;
        assert.equal(posts.some((post) => post.reference === payment.reference && post.repeated), lied, label);
      }
      assert.equal(new Set(posts.map((post) => post.reference)).size, 12, 'one reference each, whatever happened'); posts.length = 0;
    }
  });

  test('a worker killed before, during or after a transfer: the next one finishes it without paying twice', async () => {
    for (const die of ['before', 'during', 'after']) {
      const c = await company({ staff: 2 }), run = await submitted(c), code = await codeFor(c, run);
      // Nothing is sent here until the other process has died.
      const { kick } = payments; payments.kick = async () => {};
      try { await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code })); } finally { payments.kick = kick; }
      if (die === 'during') for (const user of c.staff) transfers.set(user.account, ['SUCCESS then silent']);
      const [, signal] = await worker(die); assert.equal(signal, 'SIGKILL', die);
      const left = await paymentsOf(run); assert.ok(left.some((row) => row.status === 'sending'), `${die}: it died with a payment on its way`);
      // While its claim lasts nobody touches the payment; when it ends the next worker asks before it sends.
      await payments.kick(); assert.ok((await paymentsOf(run)).some((row) => row.status === 'sending'), die);
      assert.equal(await finish(run, true), 'paid', die);
      assert.deepEqual(posts.filter((post) => post.repeated), [], die); await honest(c, run); posts.length = 0;
    }
  });

  test('five server processes at once pay everyone once', async () => {
    const c = await company({ staff: 12 }), run = await submitted(c);
    c.staff.forEach((user, i) => { transfers.set(user.account, [['SUCCESS'], ['drop'], ['SUCCESS then 500'], ['PENDING then SUCCESS'], ['500', 'SUCCESS then garbage'], ['SUCCESS then silent']][i % 6]); });
    const code = await codeFor(c, run), { kick } = payments; payments.kick = async () => {};
    try { await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code })); } finally { payments.kick = kick; }
    for (let round = 0; round < 6 && (await rowOf(run)).status === 'paying'; round += 1) { await Promise.all([worker(), worker(), worker(), worker(), payments.kick()]); await pass(); }
    assert.equal((await rowOf(run)).status, 'paid'); assert.deepEqual(posts.filter((post) => post.repeated), []); await honest(c, run);
    assert.equal(c.wallet.balance, 1000000000 - 12 * (NET + FEE));
  });

  test('a worker that slept through its claim neither sends nor records anything', async () => {
    const c = await company({ staff: 1 }), [ada] = c.staff, run = await submitted(c), { now } = Date;
    transfers.set(ada.account, ['FAILED']); assert.equal(await paidUp(c, run), 'part_paid');
    // It sleeps while it asks about the first payment, just before it would send the second.
    await ok(again(c, run, [ada])); posts.length = 0;
    onLookup = () => { Date.now = () => now() + 90000; };
    try { await ok(approve(c, await open(c, run).then((each) => each.run))); await payments.kick(); } finally { Date.now = now; onLookup = null; }
    assert.deepEqual([posts.length, received(ada.account)], [0, NEVER]);
    // Another worker took over while this one waited for its answer: this one's answer changes nothing.
    await pass(); transfers.set(ada.account, ['PENDING']); onLookup = null;
    const taken = new Date(Date.now() + 600000), record = [];
    const { payout } = require('../services/payroll/fairsure'), adapter = require('../services/payroll/fairsure');
    adapter.payout = async (order) => { const answer = await payout(order); record.push(answer); await m.PayrollPayment.update({ claimed_until: taken }, { where: { reference: order.reference } }); return answer; };
    try { await payments.kick(); } finally { adapter.payout = payout; }
    const [, second] = await paymentsOf(run, ada);
    assert.deepEqual([record.length, second.status, +second.claimed_until, second.provider_transaction_id], [1, 'sending', +taken, null]);
    await m.PayrollPayment.update({ claimed_until: null }, { where: { payment_id: second.payment_id } });
    records.get(second.reference).turnsInto = 'SUCCESS';
    assert.equal(await finish(run), 'paid'); await honest(c, run); assert.equal(posts.length, 1);
  });

  test('switched off, frozen, closed down, held by Fairsure or out of money: the rest waits, is told once and goes on by itself', async () => {
    const holds = [
      ['payroll_off', () => switchTo(false), () => switchTo(true)],
      ['wallet_frozen', (c) => m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }), (c) => m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } })],
      ['organization_inactive', (c) => m.Organization.update({ status: 'suspended' }, { where: { organization_id: c.id } }), (c) => m.Organization.update({ status: 'active' }, { where: { organization_id: c.id } })],
      ['wallet_restricted', async (c) => { c.wallet.status = 'SUSPENDED'; }, async (c) => { c.wallet.status = 'ACTIVE'; }, true],
      ['wallet_restricted', async (c) => { c.wallet.limit = 100; }, async (c) => { c.wallet.limit = Infinity; }, true],
      ['wallet_short', async (c) => { c.wallet.taken = c.wallet.balance; c.wallet.balance = NET; }, async (c) => { c.wallet.balance = c.wallet.taken; }],
    ];
    for (const [code, stop, resume, operators] of holds) {
      const c = await company({ staff: 5 }), run = await submitted(c), mails = mailTo(operator).length;
      // It stops the moment the first transfer reaches Fairsure, with others already on their way.
      const adapter = require('../services/payroll/fairsure'), { payout } = adapter; let stopping = null;
      transfers.set(c.staff[0].account, ['PENDING then SUCCESS']);
      adapter.payout = async (order) => { const answer = await payout(order); await (stopping ||= stop(c)); return answer; };
      try { await ok(approve(c, run)); await payments.kick(); await payments.kick(); } finally { adapter.payout = payout; }
      const held = await rowOf(run), queued = (await paymentsOf(run)).filter((row) => row.status === 'queued').length;
      assert.deepEqual([held.status, held.hold_code], ['paying', code]); assert.ok(held.hold_reason && queued >= 1 && queued < 5, `${code} ${queued}`);
      assert.deepEqual((await require('../services/payroll/runs').get(c.id, run.id)).run.hold, { code, reason: held.hold_reason, since: held.held_at });
      // Hours later still nothing is sent, and nobody hears about it again. What was already sent is still looked up.
      const moved = records.size;
      for (let round = 0; round < 3; round += 1) { await pass(); await payments.kick(); }
      assert.equal(records.size, moved, code);
      assert.equal((await paymentsOf(run)).filter((row) => ['pending', 'sending'].includes(row.status)).length, 0, 'the ones on their way are finished');
      assert.deepEqual(await told(c, 'run_held'), ids(c.preparer, c.approver), code); assert.equal((await actions(c)).filter((action) => action === 'run_held').length, 1);
      await eventually(async () => mailTo(operator).length - mails, operators ? 1 : 0);
      await resume(c); assert.equal(await finish(run), 'paid', code); assert.equal((await rowOf(run)).hold_code, null); await honest(c, run);
    }
  });

  test('a freeze waits for the transfer being claimed, or the claim sees the freeze', async () => {
    const c = await company({ staff: 1 }), run = await submitted(c), code = await codeFor(c, run);
    const freezing = await db.transaction(); await m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id }, transaction: freezing });
    // A freeze that is not committed yet: approving waits for it, and is then refused.
    const attempt = c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code }); await wait(300); await freezing.commit();
    await refused(attempt, 409, 'PAYROLL_APPROVAL_BLOCKED'); assert.equal((await paymentsOf(run)).length, 0);
    await m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } });
    const { kick } = payments; payments.kick = async () => {};
    try { await ok(approve(c, run)); } finally { payments.kick = kick; }
    // The wallet looked fine a moment ago, and the freeze commits just as the payment is claimed.
    const { state } = require('../services/payroll/wallets'), service = require('../services/payroll/wallets');
    service.state = async (id) => { const now = await state(id); const again = await db.transaction(); await m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id }, transaction: again }); setTimeout(() => again.commit(), 300); return now; };
    try { await payments.kick(); } finally { service.state = state; }
    assert.deepEqual([posts.length, (await rowOf(run)).hold_code], [0, 'wallet_frozen']);
    await m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } }); assert.equal(await finish(run), 'paid'); await honest(c, run);
  });

  test('a refusal nobody understands is a hold for STECHAD, never a failed payment', async () => {
    const c = await company({ staff: 6 }), run = await submitted(c), mails = mailTo(operator).length;
    for (const user of c.staff) transfers.set(user.account, ['puzzling', 'puzzling']);
    await ok(approve(c, run)); await payments.kick();
    const tried = posts.length; assert.ok(tried >= 1 && tried <= 3, 'the others wait'); assert.deepEqual((await paymentsOf(run)).map((row) => row.status), Array(6).fill('queued'));
    assert.equal((await rowOf(run)).hold_code, 'refused'); await eventually(async () => mailTo(operator).length - mails, 1);
    await pass(); await payments.kick(); assert.equal(new Set(posts.map((post) => post.reference)).size, tried, 'only those are tried again');
    transfers.clear(); assert.equal(await finish(run), 'paid'); assert.equal((await rowOf(run)).hold_code, null); await honest(c, run);
  });

  test("a record that isn't ours is never a success: the payroll stops and STECHAD hears about it", async () => {
    for (const how of Object.keys(LIES)) {
      const c = await company({ staff: 5 }), [ada] = c.staff, run = await submitted(c), mails = mailTo(operator).length;
      transfers.set(ada.account, [how]); await ok(approve(c, run)); for (let round = 0; round < 3; round += 1) { await payments.kick(); await pass(); }
      const [row] = await paymentsOf(run, ada); assert.deepEqual([row.status, row.problem, (await rowOf(run)).status, (await slipOf(run, ada)).paid_at], ['sending', 'record_mismatch', 'paying', null], how);
      assert.equal((await rowOf(run)).hold_code, 'record_mismatch'); await eventually(async () => mailTo(operator).length - mails, 1);
      const record = records.get(row.reference), { length } = posts; delete record.lies;
      assert.equal(await finish(run), 'paid', how); assert.ok(posts.length >= length); assert.equal(posts.filter((post) => post.account === ada.account).length, 1); await honest(c, run);
    }
    // Accepted, then unknown: never sent again.
    posts.length = 0; const c = await company({ staff: 1 }), [ada] = c.staff, run = await submitted(c);
    transfers.set(ada.account, ['PENDING']); lookups.set(ada.account, Array(4).fill('none')); await ok(approve(c, run));
    for (let round = 0; round < 4; round += 1) { await payments.kick(); await pass(); }
    assert.deepEqual([posts.length, (await paymentsOf(run))[0].status, (await rowOf(run)).hold_code], [1, 'pending', 'record_mismatch']);
    [...records.values()].at(-1).turnsInto = 'SUCCESS'; assert.equal(await finish(run), 'paid'); assert.equal(posts.length, 1); await honest(c, run);
    // Fairsure says it already has the reference, and then that it doesn't.
    const d = await company({ staff: 1 }), [ben] = d.staff, other = await submitted(d);
    transfers.set(ben.account, ['SUCCESS then drop']); lookups.set(ben.account, Array(4).fill('none')); await ok(approve(d, other));
    for (let round = 0; round < 3; round += 1) { await payments.kick(); await pass(); }
    assert.equal((await rowOf(other)).hold_code, 'record_mismatch'); assert.equal(await finish(other), 'paid'); await honest(d, other);
  });

  test('a payment that may have gone out decides by its own record, before anything about an earlier one', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c), mails = mailTo(operator).length;
    for (const user of c.staff) transfers.set(user.account, ['FAILED']); assert.equal(await paidUp(c, run), 'part_paid');
    const old = [ada.account, ben.account]; for (const user of c.staff) await account(c, user);
    // Both second payments really go through, and the answers are lost. Ada's record shows up in time; Ben's doesn't.
    for (const user of c.staff) transfers.set(user.account, ['SUCCESS then drop']); lookups.set(ada.account, ['none', 'none']); lookups.set(ben.account, ['none', 'none', 'none']);
    await ok(approve(c, await ok(again(c, run, c.staff)))); await payments.kick(); await pass(); await payments.kick();
    assert.deepEqual((await paymentsOf(run)).filter((row) => row.attempt === 2).map((row) => [row.status, Boolean(row.sent_at)]), [['queued', true], ['queued', true]]);
    // Then someone presses Retry on both first payments.
    const firsts = await m.PayrollPayment.findAll({ where: { run_id: run.id, attempt: 1 } }); for (const row of firsts) become(records.get(row.reference), 'SUCCESS');
    assert.equal(await finish(run), 'paid');
    assert.deepEqual((await paymentsOf(run, ada)).map((row) => row.status), ['failed', 'succeeded'], 'hers went out');
    const [first, second] = await paymentsOf(run, ben); assert.deepEqual([first.status, second.status], ['succeeded', 'failed']);
    // His is looked at again like any other finished payment, and then STECHAD hears that both went through.
    assert.ok(Math.abs(+second.next_check_at - Date.now() - 86400000) < 60000); assert.ok(!(await actions(c)).includes('payment_doubled'));
    await m.PayrollPayment.update({ next_check_at: new Date() }, { where: { payment_id: second.payment_id } }); await payments.kick();
    assert.equal((await actions(c)).filter((action) => action === 'payment_doubled').length, 1); await eventually(async () => mailTo(operator).length - mails, 1);
    assert.deepEqual([...old, ada.account, ben.account].map((number) => received(number)[0]), [1, 1, 1, 1]);
  });

  test('a refusal says nothing about an earlier try that got no answer, so it is a hold', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c); transfers.set(ada.account, ['drop', 'bad account']); transfers.set(ben.account, ['500', 'too much']);
    await ok(approve(c, run)); for (let round = 0; round < 3; round += 1) { await payments.kick(); await pass(); }
    assert.deepEqual((await paymentsOf(run)).map((row) => [row.status, row.problem, Boolean(row.sent_at)]), Array(2).fill(['queued', 'refused', true])); assert.deepEqual([(await rowOf(run)).status, (await rowOf(run)).hold_code], ['paying', 'refused']);
    assert.equal(await finish(run), 'paid'); assert.equal(new Set(posts.map((post) => post.reference)).size, 2); await honest(c, run);
    // Refused for the whole wallet this time: it waits, asked about in between, and isn't tried over and over.
    const d = await company({ staff: 1 }), other = await submitted(d); transfers.set(d.staff[0].account, ['drop']); posts.length = 0;
    await ok(approve(d, other)); await payments.kick(); await pass(); await payments.kick(); d.wallet.limit = 100; await pass(); await payments.kick();
    const [row] = await paymentsOf(other); assert.deepEqual([posts.length, row.status, Boolean(row.sent_at), (await rowOf(other)).hold_code], [2, 'queued', true, 'wallet_restricted']); assert.ok(+row.next_check_at > Date.now() + 30000);
    d.wallet.limit = Infinity; assert.equal(await finish(other), 'paid'); assert.equal(posts.length, 3); await honest(d, other);
  });

  test('a payment that may have gone out is looked up while its payroll is on hold', async () => {
    const freeze = (c, status) => m.PayrollWallet.update({ status }, { where: { organization_id: c.id } });
    for (const [stop, go] of [[(c) => freeze(c, 'frozen'), (c) => freeze(c, 'active')], [async (c) => { c.wallet.status = 'SUSPENDED'; }, async (c) => { c.wallet.status = 'ACTIVE'; }]]) {
      const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c); posts.length = 0;
      transfers.set(ada.account, ['SUCCESS then drop']); lookups.set(ada.account, ['none', 'none']); transfers.set(ben.account, ['drop']);
      await ok(approve(c, run)); await payments.kick(); await pass(); await payments.kick(); assert.deepEqual((await paymentsOf(run)).map((row) => row.status), ['queued', 'queued']);
      await stop(c); await pass(); await payments.kick();
      assert.equal((await paymentsOf(run, ada))[0].status, 'succeeded'); assert.ok((await slipOf(run, ada)).paid_at);
      // Ben's never arrived: it is asked about after growing gaps, and sent once the wallet can pay again.
      const checks = async () => (await paymentsOf(run, ben))[0].checks, before = await checks(); await pass(); await payments.kick();
      const [row] = await paymentsOf(run, ben); assert.deepEqual([row.status, row.checks, posts.length], ['queued', before + 1, 2]); assert.ok(+row.next_check_at > Date.now() + 30000);
      await go(c); assert.equal(await finish(run), 'paid'); assert.equal(posts.length, 3); await honest(c, run);
    }
    // Nor is the wallet called short by what this very payment took out of it.
    const d = await company({ staff: 1, balance: NET + FEE }), [chi] = d.staff, other = await submitted(d);
    transfers.set(chi.account, ['SUCCESS then drop']); lookups.set(chi.account, ['none', 'none']); await ok(approve(d, other)); assert.equal(await finish(other), 'paid');
    assert.deepEqual(await told(d, 'run_held'), []); await honest(d, other);
  });

  test('a payroll still unfinished a day after approval is never silent, whatever the reason', async () => {
    const dayLater = (run) => m.PayrollPayment.update({ approved_at: new Date(Date.now() - 86400001) }, { where: { run_id: run.id } });
    const c = await company({ staff: 3 }), [ada, ben, chi] = c.staff, run = await submitted(c), code = await codeFor(c, run), { kick } = payments, mails = mailTo(operator).length;
    payments.kick = async () => {}; try { await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code })); } finally { payments.kick = kick; }
    // Fairsure can't be reached, so nothing is sent and there is no other reason to give.
    c.wallet.down = true; await payments.kick(); assert.deepEqual([(await rowOf(run)).hold_code, posts.length], [null, 0]);
    await dayLater(run); for (let round = 0; round < 3; round += 1) { await payments.kick(); await pass(); }
    assert.equal((await rowOf(run)).hold_code, 'unconfirmed'); assert.deepEqual(await told(c, 'run_held'), ids(c.preparer, c.approver)); await eventually(async () => mailTo(operator).length - mails, 1);
    const news = await notices(c, 'run_held'); assert.deepEqual([news[0].title, news[0].message], ['Some payments are not confirmed yet', 'A day after approval, some payments in the payroll for December 2026 are still not confirmed. Nothing is stopped, and STECHAD is looking into it.']);
    // It stops nothing: the rest is sent, and one that waits for a sign-off in the dashboard keeps it, without news every time.
    c.wallet.down = false; transfers.set(ada.account, ['PENDING_APPROVAL']); for (let round = 0; round < 6; round += 1) { await payments.kick(); await pass(); }
    assert.deepEqual([received(ben.account), received(chi.account), (await paymentsOf(run, ada))[0].status, (await rowOf(run)).hold_code], [ONCE, ONCE, 'pending', 'unconfirmed']);
    assert.equal((await told(c, 'run_held')).length, 2); assert.equal(mailTo(operator).length - mails, 1); assert.equal((await actions(c)).filter((action) => action === 'run_held').length, 1);
    become(records.get((await paymentsOf(run, ada))[0].reference), 'SUCCESS'); assert.equal(await finish(run), 'paid'); assert.deepEqual([(await rowOf(run)).hold_code, (await rowOf(run)).holds_told], [null, null]); await honest(c, run);
    // Another hold already says why.
    const d = await company({ staff: 1 }), other = await submitted(d); transfers.set(d.staff[0].account, ['puzzling', 'puzzling', 'puzzling']); await ok(approve(d, other)); await payments.kick(); await dayLater(other); await payments.kick();
    assert.equal((await rowOf(other)).hold_code, 'refused'); assert.equal(await finish(other), 'paid');
  });

  test('a hold that is over neither hides a day of silence nor turns an ordinary wait into an alarm', async () => {
    const frozen = async () => {
      const c = await company({ staff: 1 }), run = await submitted(c);
      const code = await codeFor(c, run), { kick } = payments; payments.kick = async () => {}; try { await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code })); } finally { payments.kick = kick; }
      await m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }); await payments.kick(); assert.equal((await rowOf(run)).hold_code, 'wallet_frozen');
      await m.PayrollPayment.update({ approved_at: new Date(Date.now() - 86400001) }, { where: { run_id: run.id } }); await m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } });
      return { c, run };
    };
    // Unfrozen, but now Fairsure can't be reached: the old reason goes, and the silence is news.
    const { c, run } = await frozen(), mails = mailTo(operator).length; c.wallet.down = true; await pass(); await payments.kick();
    assert.equal((await rowOf(run)).hold_code, 'unconfirmed'); await eventually(async () => mailTo(operator).length - mails, 1); assert.equal((await told(c, 'run_held')).length, 4);
    c.wallet.down = false; assert.equal(await finish(run), 'paid'); await honest(c, run);
    // Unfrozen and sent a moment ago: Fairsure gets its time before anyone is alarmed, but not for ever.
    const { c: d, run: other } = await frozen(), before = mailTo(operator).length; transfers.set(d.staff[0].account, ['PENDING_APPROVAL']); await pass(); await payments.kick();
    assert.deepEqual([(await paymentsOf(other))[0].status, (await rowOf(other)).hold_code], ['pending', null]);
    for (let round = 0; round < 6; round += 1) { await pass(); await payments.kick(); }
    assert.equal((await rowOf(other)).hold_code, 'unconfirmed'); await eventually(async () => mailTo(operator).length - before, 1);
    become(records.get((await paymentsOf(other))[0].reference), 'SUCCESS'); assert.equal(await finish(other), 'paid');
  });

  test('when one of two refused payments is solved, the other is news', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c), mails = mailTo(operator).length;
    transfers.set(ada.account, ['puzzling']); transfers.set(ben.account, Array(4).fill('puzzling')); await ok(approve(c, run)); await payments.kick();
    assert.deepEqual((await paymentsOf(run)).map((row) => row.problem), ['refused', 'refused']); await eventually(async () => mailTo(operator).length - mails, 1);
    for (let round = 0; round < 3; round += 1) { await pass(); await payments.kick(); }
    assert.ok((await slipOf(run, ada)).paid_at); assert.equal((await rowOf(run)).hold_code, 'refused'); await eventually(async () => mailTo(operator).length - mails, 2);
    const named = sent.filter((mail) => mail.to === operator.email).slice(-2).map((mail) => JSON.stringify(mail.replacements)), [stuck] = await paymentsOf(run, ben);
    assert.ok(named[1].includes(stuck.reference)); assert.equal(await finish(run), 'paid'); await wait(100); assert.equal(mailTo(operator).length - mails, 2); await honest(c, run);
  });

  test('two problems in one payroll are each told once, not at every look', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c), mails = mailTo(operator).length;
    transfers.set(ada.account, Array(9).fill('puzzling')); transfers.set(ben.account, ['wrong amount']); await ok(approve(c, run));
    for (let round = 0; round < 4; round += 1) { await payments.kick(); await pass(); }
    await m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }); for (let round = 0; round < 4; round += 1) { await payments.kick(); await pass(); }
    assert.deepEqual((await m.AuditLog.findAll({ where: { organization_id: c.id, action: 'payroll.run_held' } })).map((row) => row.changes.code).sort(), ['record_mismatch', 'refused', 'wallet_frozen']);
    assert.equal((await told(c, 'run_held')).length, 6); await wait(100); assert.equal(mailTo(operator).length - mails, 2);
    await m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } }); transfers.clear(); delete records.get((await paymentsOf(run, ben))[0].reference).lies; assert.equal(await finish(run), 'paid'); await honest(c, run);
  });

  test('nothing is sent for the first time to an account HR has replaced since approval', async () => {
    const c = await company({ staff: 4 }), [ada, ben, chi, dan] = c.staff, run = await submitted(c), { kick } = payments, old = c.staff.map((user) => user.account);
    transfers.set(dan.account, ['drop']);
    // Dan's goes out and gets no answer; the others are still waiting when the accounts change.
    const code = await codeFor(c, run); payments.kick = async () => {}; try { await ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code })); } finally { payments.kick = kick; }
    const later = (users, at) => m.PayrollPayment.update({ next_check_at: at }, { where: { run_id: run.id, user_id: ids(...users) } });
    await later([ada, ben, chi], new Date(Date.now() + 60000)); await payments.kick(); await account(c, ada); await account(c, dan);
    await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { organization_id: c.id, user_id: ben.user_id } });
    // Chi's is being replaced at this very moment: the payment waits for that, and nobody waits for ever.
    const deciding = await db.transaction(); await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { organization_id: c.id, user_id: chi.user_id }, transaction: deciding });
    await later([ada, ben, chi], new Date()); const paying = payments.kick(); await wait(300); await deciding.commit(); await paying;
    assert.equal(await finish(run), 'part_paid');
    for (const user of [ada, ben, chi]) { const [row] = await paymentsOf(run, user); assert.deepEqual([row.status, row.sent_at, row.failure_reason], ['failed', null, 'The bank account changed after this was approved. Pay them again to use the new one.'], user.first_name); }
    assert.deepEqual([...old, ada.account, dan.account].map((number) => received(number)[0]), [0, 0, 0, 1, 0, 0], "Dan's keeps its account");
    assert.deepEqual(posts.map((post) => [post.account, post.reference === posts[0].reference]), Array(2).fill([old[3], true])); await honest(c, run);
    // Pay again takes the new accounts, with a second approval.
    await account(c, ben); await account(c, chi); assert.equal(await finish((await ok(approve(c, await ok(again(c, run, [ada, ben, chi])))), run)), 'paid');
    assert.deepEqual([ada, ben, chi].map((user) => received(user.account)), [ONCE, ONCE, ONCE]); await honest(c, run);
  });

  test('unfinished payments are looked at after growing gaps, up to an hour, and never given up', async () => {
    const c = await company({ staff: 1 }), [ada] = c.staff, run = await submitted(c); transfers.set(ada.account, ['PENDING']); await ok(approve(c, run)); await payments.kick();
    const gaps = [];
    for (let round = 0; round < 10; round += 1) { const [row] = await paymentsOf(run); gaps.push(Math.round((+row.next_check_at - Date.now()) / 30000)); await pass(); await payments.kick(); }
    assert.deepEqual(gaps, [1, 2, 4, 8, 16, 32, 64, 120, 120, 120]);
    const { revision } = await rowOf(run); await pass(); await payments.kick(); assert.equal((await rowOf(run)).revision, revision, 'a look that finds nothing new changes nothing');
    [...records.values()].at(-1).turnsInto = 'SUCCESS'; assert.equal(await finish(run), 'paid'); assert.equal(posts.length, 1);
  });

  test('failed payments are paid again into the new account, for the same amount, with a second person and a new code', async () => {
    const c = await company(), [ada, ben, chi] = c.staff, run = await submitted(c), both = await identity('Bisi', 'Both');
    await hire(c, both, await custom(c, 'both', ['hr.staff', 'hr.payroll.prepare', 'hr.payroll.approve'])); await payOf(c, both, { included: false });
    transfers.set(ada.account, ['FAILED']); transfers.set(ben.account, ['bad account']);
    assert.equal(await paidUp(c, run), 'part_paid');
    const opened = await open(c, run);
    assert.deepEqual(opened.run.payments, { total: 3, paid: 1, failed: 2, unfinished: 0, paid_minor: NET, fees_minor: FEE });
    assert.deepEqual(opened.payslips.map((slip) => [slip.name, slip.payment.status, slip.payment.failure_reason]), [['Ada Eze', 'failed', 'The bank could not make this payment. It said: Beneficiary account (hidden) cannot receive'], ['Ben Eze', 'failed', 'FairsurePay refused these bank details. Check them with the person, then pay them again.'], ['Chi Eze', 'succeeded', null]], 'failed first');
    assert.deepEqual(await told(c, 'run_part_paid'), ids(c.preparer, c.approver)); assert.deepEqual(await told(c, 'payslip_ready'), ids(chi));
    // Asking.
    const ask = (payslip_ids, revision = opened.run.revision, as = c.preparer) => c.at(`/runs/${run.id}/pay-again`, as, { payslip_ids, revision }), slip = async (user) => (await slipOf(run, user)).payslip_id;
    await refused(c.at(`/runs/${run.id}/approval`, c.approver), 409, 'PAYROLL_WRONG_STATUS');
    for (const bad of [undefined, [], 'all', [1], [await slip(ada), await slip(ada)]]) await refused(ask(bad), 400, 'PAYROLL_PAY_AGAIN_INVALID');
    await refused(ask([randomUUID()]), 404, 'PAYROLL_PAYSLIP_NOT_FOUND'); await refused(ask([await slip(chi)]), 409, 'PAYROLL_PAYSLIP_NOT_FAILED'); await refused(ask([await slip(ada)], opened.run.revision - 1), 409, 'PAYROLL_CHANGED'); await refused(ask([await slip(ada)], opened.run.revision, c.approver), 403, 'PAYROLL_FORBIDDEN');
    await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { organization_id: c.id, user_id: ada.user_id } });
    assert.deepEqual((await refused(ask([await slip(ada)]), 422, 'PAYROLL_HAS_PROBLEMS')).problems.map((each) => [each.name, each.code]), [['Ada Eze', 'missing_bank']]);
    const old = ada.account; await account(c, ada, '7000000002');
    const asked = await ok(ask([await slip(ada), await slip(ben)], opened.run.revision, both));
    assert.deepEqual([asked.status, asked.pay_again.by.name, asked.pay_again.payslip_ids.length], ['part_paid', 'Bisi Both', 2]); assert.deepEqual(await told(c, 'pay_again_requested'), ids(c.owner, c.approver));
    // Approving: not whoever asked, and only for what is on the page now.
    for (const path of ['approval-code', 'approve']) await refused(c.at(`/runs/${run.id}/${path}`, both, { revision: asked.revision, code: '123456' }), 403, 'PAYROLL_OWN_RUN');
    const seen = await page(c, run);
    assert.deepEqual([seen.transfers, seen.net_minor, seen.payslips.map((each) => [each.name, each.bank.last4, each.payment.status])], [2, 2 * NET, [['Ada Eze', '0002', 'failed'], ['Ben Eze', ben.account.slice(-4), 'failed']]]);
    await account(c, ada, '7000000003'); assert.deepEqual((await page(c, run)).blockers.map((each) => each.code), ['bank_changed']); await refused(approve(c, asked), 409, 'PAYROLL_APPROVAL_BLOCKED');
    const stale = await codeFor(c, asked), renewed = await ok(ask([await slip(ada)], asked.revision));
    await refused(c.at(`/runs/${run.id}/approve`, c.approver, { revision: asked.revision, code: stale }), 409, 'PAYROLL_CHANGED'); await refused(c.at(`/runs/${run.id}/approve`, c.approver, { revision: renewed.revision, code: stale }), 400, 'CONFIRMATION_CODE_INVALID');
    posts.length = 0; assert.equal(await paidUp(c, renewed), 'part_paid', 'Ben is still not paid');
    assert.deepEqual(posts.map((post) => [post.account, post.minor]), [['7000000003', NET]]); assert.deepEqual([received(old), received('7000000002'), received('7000000003')], [NEVER, NEVER, ONCE]);
    const [first, next] = await paymentsOf(run, ada); assert.deepEqual([first.status, next.status, next.attempt, first.reference === next.reference, Number(next.amount_minor)], ['failed', 'succeeded', 2, false, NET]);
    assert.equal((await rowOf(run)).pay_again_payslips, null); assert.deepEqual(await told(c, 'payslip_ready'), ids(ada, chi));
    // The one who asked last time may approve when someone else asks.
    const last = await ok(again(c, run, [ben])); assert.equal(await finish((await ok(approve(c, last, both)), run)), 'paid'); await honest(c, run);
    assert.equal((await m.PayrollPayment.findAll({ where: { run_id: run.id } })).length, 5);
  });

  test('a payment that went through after all is not made a second time', async () => {
    for (const late of ['SUCCESS', 'PENDING']) {
      const c = await company({ staff: 2 }), [ada] = c.staff, run = await submitted(c); transfers.set(ada.account, ['FAILED']); assert.equal(await paidUp(c, run), 'part_paid');
      const old = ada.account; await account(c, ada); await ok(again(c, run, [ada]));
      // Someone presses Retry in Fairsure's dashboard before the second payment is sent.
      const [first] = await paymentsOf(run, ada); become(records.get(first.reference), late); if (late === 'PENDING') records.get(first.reference).turnsInto = 'SUCCESS';
      posts.length = 0; assert.equal(await paidUp(c, await rowOf(run).then((row) => ({ id: row.run_id, revision: row.revision }))), 'paid', late);
      assert.deepEqual([posts.length, received(old), received(ada.account)], [0, ONCE, NEVER], late);
      const rows = await paymentsOf(run, ada); assert.deepEqual(rows.map((row) => row.status), ['succeeded', 'failed']); assert.match(rows[1].failure_reason, /was not sent/); await honest(c, run);
    }
    // Nobody can say how the first one stands: the second waits.
    const c = await company({ staff: 1 }), [ada] = c.staff, run = await submitted(c); transfers.set(ada.account, ['FAILED']); assert.equal(await paidUp(c, run), 'part_paid');
    const again1 = await ok(again(c, run, [ada])); posts.length = 0; lookups.set(ada.account, ['500', 'silent', 'none']);
    await ok(approve(c, again1)); for (let round = 0; round < 3; round += 1) { await payments.kick(); assert.equal(posts.length, 0); await pass(); }
    assert.equal((await rowOf(run)).hold_code, 'record_mismatch', 'it was failed there, and now it is unknown'); assert.equal(await finish(run), 'paid'); assert.deepEqual(received(ada.account), ONCE);
    // It went through only after the second was sent: nothing can take it back, so STECHAD is told.
    const [first] = await paymentsOf(run, ada), mails = mailTo(operator).length; become(records.get(first.reference), 'SUCCESS');
    assert.deepEqual(await webhook({ event: 'payout.completed', data: { reference: first.reference } }), [200, undefined]); await payments.kick();
    await eventually(async () => mailTo(operator).length - mails, 1); assert.ok((await actions(c)).includes('payment_doubled')); assert.equal((await rowOf(run)).status, 'paid');
  });

  test('a paid transfer that comes back makes the payslip unpaid again, and people hear about it', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c); assert.equal(await paidUp(c, run), 'paid');
    const [row] = await paymentsOf(run, ada); assert.ok(Math.abs(+row.next_check_at - Date.now() - 86400000) < 60000, 'one more look a day later');
    become(records.get(row.reference), 'REVERSED');
    await m.PayrollPayment.update({ next_check_at: new Date(), settled_at: new Date(Date.now() - 86400001) }, { where: { run_id: run.id } }); await payments.kick();
    const [after1] = await paymentsOf(run, ada), [benRow] = await paymentsOf(run, ben);
    assert.deepEqual([after1.status, (await slipOf(run, ada)).paid_at, (await rowOf(run)).status, benRow.status, benRow.next_check_at], ['failed', null, 'part_paid', 'succeeded', null]); assert.match(after1.failure_reason, /^The bank returned this payment\./); await honest(c, run);
    assert.deepEqual(await told(c, 'payment_returned'), ids(ada, c.preparer, c.approver)); await eventually(async () => mailTo(ada).length, 2); assert.equal(mailTo(ben).length, 1);
    assert.equal((await ok(c.at('/me/payslips', ada))).length, 0);
    // Paid again, she hears that it is ready once more, and Ben's payslip never went away.
    await ok(approve(c, await ok(again(c, run, [ada])))); assert.equal((await ok(c.at('/me/payslips', ben))).length, 1); assert.equal(await finish(run), 'paid'); await honest(c, run);
    await eventually(async () => [mailTo(ada).length, mailTo(ben).length], [3, 1]);
  });

  test('the webhook is believed only about where to look', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c); transfers.set(ada.account, ['PENDING']); transfers.set(ben.account, ['PENDING']); await ok(approve(c, run)); await payments.kick();
    const [row] = await paymentsOf(run, ada), event = { event: 'payout.completed', data: { reference: row.reference, status: 'SUCCESS', amount: 245788 } }, raw = JSON.stringify(event), right = createHmac('sha512', KEY).update(raw).digest('hex');
    for (const signature of [null, '', 'x', right.slice(2), `${right}00`, createHmac('sha512', 'another key').update(raw).digest('hex'), createHmac('sha512', KEY).update(`${raw} `).digest('hex'), createHmac('sha256', KEY).update(raw).digest('hex')]) assert.deepEqual(await webhook(raw, signature), [401, 'PAYROLL_WEBHOOK_SIGNATURE_INVALID']);
    process.env.FAIRSURE_PRIVATE_KEY = ''; try { assert.equal((await webhook(raw, createHmac('sha512', '').update(raw).digest('hex')))[0], 401, 'no key, no webhook'); } finally { process.env.FAIRSURE_PRIVATE_KEY = KEY; }
    assert.equal((await webhook({ event: 'x', data: { pad: 'x'.repeat(70000) } }))[0], 413);
    // It says SUCCESS, Fairsure's record says PENDING: still pending.
    assert.deepEqual(await webhook(event), [200, undefined]); await payments.kick(); assert.equal((await paymentsOf(run, ada))[0].status, 'pending');
    become(records.get(row.reference), 'FAILED');
    // Repeats, unknown references and nonsense are fine.
    for (const body of [event, event, event, { event: 'payout.failed', data: { reference: 'SAL-unknown' } }, { event: 'wallet.funded' }, 'not json', '[]', 'null', '""']) assert.deepEqual(await webhook(body), [200, undefined]);
    await payments.kick(); assert.equal((await paymentsOf(run, ada))[0].status, 'failed'); assert.equal((await paymentsOf(run, ben))[0].status, 'pending', 'nobody asked about Ben');
    become(records.get((await paymentsOf(run, ben))[0].reference), 'SUCCESS'); assert.equal(await finish(run), 'part_paid'); await honest(c, run); assert.equal(posts.length, 2);
    // A look right after settling doesn't replace the one a day later.
    const [settled] = await paymentsOf(run, ben); await webhook({ event: 'payout.completed', data: { merchantReference: settled.reference } }); await payments.kick();
    assert.ok(+(await paymentsOf(run, ben))[0].next_check_at > Date.now() + 80000000);
    // A deposit wakes this wallet's payroll, not anyone else's.
    const d = await company({ staff: 2, balance: 2 * (NET + FEE) }), waiting = await submitted(d), code = await codeFor(d, waiting), { state } = require('../services/payroll/wallets'), service = require('../services/payroll/wallets');
    service.state = async (id) => { const now = await state(id); d.wallet.balance = 0; service.state = state; return now; };
    await ok(d.at(`/runs/${waiting.id}/approve`, d.approver, { revision: waiting.revision, code })); await payments.kick(); assert.equal((await rowOf(waiting)).hold_code, 'wallet_short'); await payments.kick(); assert.equal(posts.length, 2);
    d.wallet.balance = 2 * (NET + FEE); await webhook({ event: 'wallet.funded', data: { externalUserRef: c.ref, amount: 1 } }); await payments.kick(); assert.equal((await rowOf(waiting)).status, 'paying');
    await webhook({ event: 'wallet.funded', data: { externalUserRef: d.ref, paymentReference: 'x', amount: 1 } }); await payments.kick(); assert.equal((await rowOf(waiting)).status, 'paid'); await honest(d, waiting);
  });

  test('a payroll with nothing to send is finished by approving it, without a wallet', async () => {
    const c = await company({ staff: 2 }); for (const user of c.staff) await payOf(c, user, { paid_outside: true }); await m.PayrollWallet.destroy({ where: { organization_id: c.id } });
    const run = await submitted(c), seen = await page(c, run); assert.deepEqual([seen.transfers, seen.total_minor, seen.balance_minor, seen.blockers], [0, 0, null, []]);
    const done = await ok(approve(c, run)); assert.deepEqual([done.status, done.payments], ['paid', null]); assert.equal(posts.length, 0);
    assert.deepEqual(await told(c, 'payslip_ready'), ids(...c.staff)); assert.deepEqual(await told(c, 'run_paid'), ids(c.preparer, c.approver)); assert.equal((await ok(c.at('/me/payslips', c.staff[0]))).length, 1);
  });

  test('approving is refused when payroll is off, out of the plan or the numbers disagree', async () => {
    const c = await company(), run = await submitted(c), code = await codeFor(c, run), attempt = () => c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code });
    await switchTo(false); await refused(attempt(), 403, 'PAYROLL_OFF'); await switchTo(true);
    await m.BillingSubscription.update({ plan_id: free.plan_id }, { where: { organization_id: c.id } }); await refused(attempt(), 403, 'FEATURE_NOT_ENTITLED'); await m.BillingSubscription.update({ plan_id: studio.plan_id }, { where: { organization_id: c.id } });
    // Switched off, frozen or replaced while Fairsure is asked: seen again under lock.
    const service = require('../services/payroll/wallets'), { state } = service;
    for (const [change, back, status, expected] of [[() => switchTo(false), () => switchTo(true), 403, 'PAYROLL_OFF'], [() => account(c, c.staff[0], '7000000009'), async () => account(c, c.staff[0], (await slipOf(run, c.staff[0])).bank.account_number), 409, 'PAYROLL_APPROVAL_BLOCKED']]) {
      service.state = async (id) => state(id); const { consume } = require('../services/confirmationCodes'), codes = require('../services/confirmationCodes');
      codes.consume = async (...args) => { await consume(...args); await change(); };
      try { await refused(approve(c, run), status, expected); } finally { codes.consume = consume; service.state = state; await back(); }
    }
    // Submitting refuses anyone over the limit; should one be there all the same, it says what to do.
    const net = (value) => m.PayrollPayslip.update({ net_minor: value }, { where: { run_id: run.id, user_id: c.staff[0].user_id } });
    await net(100000001); const [over] = (await page(c, run)).blockers; await net(NET);
    assert.deepEqual([over.code, over.message, over.people.map((each) => each.name)], ['over_limit', 'One transfer can carry at most ₦1,000,000. Return this payroll to draft and mark these people as paid outside.', ['Ada Eze']]);
    // Neither can happen by itself: a payslip that no longer adds up to the approved total moves nothing.
    await db.query(`UPDATE "${schema}".payroll_payslips SET net_minor = net_minor + 1 WHERE run_id = '${run.id}' AND user_id = '${c.staff[0].user_id}'`);
    await refused(approve(c, run), 500, 'PAYROLL_REQUEST_FAILED'); assert.deepEqual([(await paymentsOf(run)).length, (await rowOf(run)).status, posts.length], [0, 'submitted', 0]);
  });

  test('the database keeps every payment: one live per payslip, and no new amount, account or reference', async () => {
    const c = await company({ staff: 2 }), [ada, ben] = c.staff, run = await submitted(c); transfers.set(ada.account, ['PENDING']); await ok(approve(c, run)); await payments.kick();
    const [row] = await paymentsOf(run, ada), raw = (sql) => db.query(sql.replaceAll('PAYMENTS', `"${schema}".payroll_payments`));
    for (const change of ['amount_minor = 1', "reference = 'SAL-other'", "bank = '{}'", 'attempt = 9', `payslip_id = '${(await slipOf(run, ben)).payslip_id}'`, `user_id = '${ben.user_id}'`]) await assert.rejects(raw(`UPDATE PAYMENTS SET ${change} WHERE payment_id = '${row.payment_id}'`), /keeps its amount/, change);
    await assert.rejects(raw(`DELETE FROM PAYMENTS WHERE payment_id = '${row.payment_id}'`), /keeps its amount/);
    await assert.rejects(raw(`UPDATE PAYMENTS SET next_check_at = NULL WHERE payment_id = '${row.payment_id}'`), /always_checked/);
    const { payment_id, reference, ...copy } = row.get(); await assert.rejects(m.PayrollPayment.create({ ...copy, attempt: 2, reference: 'SAL-second' }), { name: 'SequelizeUniqueConstraintError' });
    await assert.rejects(require('../migrations/20261226130000-payroll-payments').down(db.getQueryInterface(), Sequelize), /can't be reverted/);
    become(records.get(row.reference), 'SUCCESS'); assert.equal(await finish(run), 'paid');
    // Erasing the organization leaves its payments standing alone, and the worker leaves them alone.
    await m.Organization.update({ status: 'archived', archived_at: new Date(), purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: c.id } });
    await db.query(`UPDATE "${schema}".payroll_payments SET next_check_at = now()`); await require('../services/organizationPurge').purge(c.id);
    assert.deepEqual([await m.PayrollRun.count({ where: { organization_id: c.id } }), await m.PayrollPayslip.count({ where: { organization_id: c.id } }), await m.PayrollPayment.count({ where: { organization_id: c.id } })], [0, 0, 2]);
    const kept = await m.PayrollPayment.findByPk(row.payment_id); assert.deepEqual([kept.run_id, kept.payslip_id, kept.organization_id, Number(kept.amount_minor), kept.reference, kept.status], [null, null, c.id, NET, row.reference, 'succeeded']); await payments.kick();
  });

  test('an owner decides their own bank change only when nobody else can', async () => {
    const c = await company({ staff: 0 }); await account(c, c.owner); await payOf(c, c.owner);
    const change = await m.PayrollBankAccount.create({ organization_id: c.id, user_id: c.owner.user_id, bank_code: '000014', bank_name: 'Access Bank', account_number: '7000000005', account_name: 'OLU', status: 'pending', requested_by_user_id: c.owner.user_id });
    const mine = async () => (await ok(c.at('/bank-changes', c.owner)))[0].can_decide, decide = () => c.at(`/bank-changes/${change.account_id}`, c.owner, { action: 'approve' });
    assert.equal(await mine(), false); await refused(decide(), 403, 'PAYROLL_OWN_BANK_CHANGE');
    await m.OrganizationMembership.update({ status: 'suspended' }, { where: { organization_id: c.id, user_id: [c.preparer.user_id, c.approver.user_id] } });
    assert.equal(await mine(), true); assert.equal((await ok(decide())).status, 'active');
  });

  test('no amount or account number reaches notices, emails, audits or logs', async () => {
    await wait(100);
    const spokenOf = JSON.stringify([sent.map((mail) => [mail.subject, mail.replacements]), (await m.Notification.findAll()).map((row) => row.get()), (await m.AuditLog.findAll({ where: { action: { [Op.like]: 'payroll.%' } } })).map((row) => row.changes), logged]);
    assert.ok(sent.length > 30 && logged.length > 0);
    assert.doesNotMatch(spokenOf, /245,?788|24578800|\b[17]0000000\d\d\b|7012345601|test-wallet-key|fairsure-private-key|₦/);
  });
}
