// What the slice 5 payroll tests share: a schema of its own, the real routes, companies that can pay people, and a
// local stand-in for Fairsure that counts the money it really moves. Fairsure's sandbox is never called.
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const { Sequelize } = require('sequelize');

const NET = 24578800, FEE = 5000; // ₦300,000 a month: docs/payroll-examples.md, example A
const MIGRATIONS = ['20261226100000-payroll-people', '20261226110000-payroll-payslips', '20261226120000-payroll-wallets', '20261226130000-payroll-payments', '20261226140000-payroll-fee', '20261226150000-payroll-withdrawals'];

async function start(url, name) {
  const schema = `payroll_${name}_${randomUUID().replaceAll('-', '')}`, root = require('node:path').resolve(__dirname, '..', '..');
  // Two connections, as in production.
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 2, min: 0, acquire: 15000 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const stub = (path, exports) => { const file = require.resolve(path); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
  const sent = [], files = new Map();
  stub('../../config/database', db);
  stub('../../utils/sendEmail', async (mail) => { sent.push(mail); });
  stub('../../config/gcpStorage', { bucket: { file: (key) => ({ delete: async () => { files.delete(key); } }) }, getV4ReadSignedUrl: async (key) => key });
  Object.assign(process.env, { NODE_ENV: 'test', BILLING_ENFORCED: 'true', PRODUCT_ACCESS_ENFORCED: 'true', TENANCY_ENFORCED: 'true', JWT_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(), FAIRSURE_WALLET_API_KEY: 'test-wallet-key', FAIRSURE_PRIVATE_KEY: 'fairsure-private-key', FAIRSURE_TEST_TIMEOUT_MS: '700', FAIRSURE_WALLET_LIMIT_NAIRA: '0' });
  const m = require('../../models');

  // ---- Fairsure ----
  // Each account number can be given what happens to its next transfers and lookups; the rest go through.
  const wallets = new Map(), records = new Map(), posts = [], transfers = new Map(), lookups = new Map();
  const fairsure = { name: 'KORA FOODS LIMITED', feeOf: (naira) => (naira <= 20000 ? 1000 : naira < 50000 ? 2500 : 5000) };
  const failure = (status, message) => ({ status, payload: { success: false, message } });
  const success = (data, status = 200) => ({ status, payload: { success: true, message: 'ok', data } });
  const broken = (how) => (['drop', 'silent'].includes(how) ? how : /^\d+$/.test(how) ? failure(Number(how), 'Something went wrong') : null);
  const facts = (record) => success({ transactionId: record.id, type: 'PAYOUT', status: record.status, amount: record.minor / 100, fee: record.fee / 100, reference: record.reference, gatewayResponse: record.said, walletType: 'MERCHANT_SUB_USER', externalUserRef: record.wallet });
  function become(record, status) {
    const moving = (each) => each !== 'FAILED' && each !== 'REVERSED', wallet = wallets.get(record.wallet);
    if (moving(record.status) !== moving(status)) wallet.balance += (moving(status) ? -1 : 1) * (record.minor + record.fee);
    record.status = status;
  }
  function transfer(body) {
    const known = records.get(body.merchantReference), wallet = wallets.get(body.externalUserRef), account = body.recipientAccountNumber;
    const [first, then] = (transfers.get(account)?.shift() || 'SUCCESS').split(' then '), minor = Math.round(body.amount * 100);
    posts.push({ reference: body.merchantReference, account, bank: body.recipientBankCode, minor, wallet: body.externalUserRef, narration: body.narration, repeated: Boolean(known) });
    if (broken(first)) return broken(first);
    if (known) return failure(409, `Transaction with reference '${body.merchantReference}' already processed.`);
    if (first === 'bad account') return failure(400, 'Validation failed: recipientAccountNumber recipientAccountNumber must be 10 digits');
    if (first === 'puzzling') return failure(400, 'Compliance review required');
    if (first === 'restricted') return failure(403, 'Wallet is spend-restricted: Balance of ₦399650.00 exceeds TIER_1 limit of ₦300000.00. Upgrade KYC to unlock spend.');
    if (!wallet) return failure(404, 'Sub-user not found');
    const fee = fairsure.feeOf(body.amount);
    if (wallet.status !== 'ACTIVE') return failure(400, `Sub-user '${body.externalUserRef}' is ${wallet.status}. Outgoing payouts are suspended.`);
    if (wallet.balance < minor + fee) return failure(422, `Insufficient balance in wallet W-1. Available: ${wallet.balance / 100}, Required: ${(minor + fee) / 100}`);
    const record = { id: `T-${records.size + 1}`, reference: body.merchantReference, wallet: body.externalUserRef, account, minor, fee, status: 'FAILED', said: first === 'FAILED' ? '57 | Beneficiary cannot receive' : 'Approved', turnsInto: first === 'PENDING' && then };
    records.set(record.reference, record); become(record, first === 'FAILED' || first === 'PENDING' ? first : 'SUCCESS');
    return (then && first !== 'PENDING' && broken(then)) || { ...facts(record), status: 201 };
  }
  function answer({ method, path, query, body }) {
    if (method === 'POST' && path === '/api/v1/payouts/single') return transfer(body);
    if (path === '/api/v1/payouts/name-enquiry') return success({ valid: true, accountName: fairsure.name });
    if (path === '/api/v1/banks') return success([{ code: '000014', name: 'Access Bank' }, { code: '000013', name: 'GTBank' }]);
    if (path.startsWith('/api/v1/payouts/')) {
      const reference = path.split('/')[4], record = records.get(reference), account = record?.account ?? posts.find((post) => post.reference === reference)?.account, how = lookups.get(account)?.shift();
      if (how) return how === 'none' ? failure(404, 'Payout transaction not found') : broken(how);
      if (!record) return failure(404, 'Payout transaction not found');
      const reply = facts(record);
      if (record.turnsInto) { become(record, record.turnsInto); record.turnsInto = null; }
      return reply;
    }
    const wallet = wallets.get(decodeURIComponent(path.split('/')[5] || '') || query.get('externalUserRef'));
    if (!wallet || wallet.down) return wallet ? 'drop' : failure(404, 'Not found');
    if (method === 'PATCH') { wallet.status = body.status; return success({ status: wallet.status }); }
    if (path.endsWith('/balance')) return success({ balance: wallet.balance / 100, status: wallet.status, walletType: 'SUB_USER' });
    if (path.endsWith('/transactions')) return success({ totalCount: 0, transactions: [] });
    return success({ walletId: 'W-1', accountNumber: '9000000001', bankName: 'Fairsure MFB', status: wallet.status });
  }
  const bank = http.createServer((req, res) => {
    let text = ''; req.on('data', (part) => { text += part; }).on('end', () => {
      const { pathname: path, searchParams: query } = new URL(req.url, 'http://bank');
      const reply = answer({ method: req.method, path, query, body: text ? JSON.parse(text) : null });
      if (reply === 'drop') req.socket.destroy();
      else if (reply !== 'silent') res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.payload));
    });
  }).listen(0, '127.0.0.1');
  await once(bank, 'listening');
  process.env.FAIRSURE_WALLET_API_BASE_URL = `http://127.0.0.1:${bank.address().port}`;
  const received = (account) => { const kept = [...records.values()].filter((record) => record.account === account && !['FAILED', 'REVERSED'].includes(record.status)); return [kept.length, kept.reduce((sum, record) => sum + record.minor, 0)]; };

  // ---- The database and the app ----
  await db.createSchema(schema); await db.sync();
  const migrate = (file) => require(`../../migrations/${file}`).up(db.getQueryInterface(), Sequelize);
  const script = (file) => execute(process.execPath, [`scripts/${file}.js`, '--apply', '--database-url', url, '--schema', schema], { cwd: root });
  for (const tableName of ['payroll_withdrawals', 'payroll_payments', 'payroll_wallets', 'payroll_application_documents', 'payroll_applications', 'payroll_payslips', 'payroll_runs', 'payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await db.getQueryInterface().dropTable({ tableName, schema });
  await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
  await script('migrate-tenancy');
  for (const file of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await migrate(file);
  await script('migrate-product-access');
  await migrate('20261202120000-product-billing'); await migrate('20261221120000-talent-duplicate-dismissals');
  await script('migrate-billing');
  for (const file of [...MIGRATIONS, MIGRATIONS.at(-1)]) await migrate(file); // the last one twice: rerunnable
  const app = require('express')(); app.use(require('express').json());
  require('../../utils/audit').installAuditing(m); app.use('/api', require('../../utils/audit').auditContext);
  app.use('/api/public', require('../../routes/publicRoutes')); app.use('/api', require('../../routes/productRoutes')); app.use('/api', require('../../routes/billingRoutes'));
  app.use('/api/organizations', require('../../routes/organizationRoutes')); app.use('/api/payroll', require('../../routes/payrollRoutes')); app.use('/api/platform', require('../../routes/platformRoutes'));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  // A paid plan with room for everyone; `price` in kobo for each person paid, after the first `included`.
  let plans = 0;
  const plan = ({ price = 0, included = null } = {}) => m.BillingPlan.create({ product_key: 'hr', plan_key: `studio${plans += 1}`, version: 1, name: 'Studio', currency: 'NGN', base_amount_minor: 100000, seat_amount_minor: 0, included_seats: 50, max_seats: 50, trial_days: 0, grace_days: 7, features: { ...require('../../services/billing/domain').defaultFeatures(), 'hr.payroll': { enabled: true, included_units: included, hard_limit: null, unit_amount_minor: price } }, visibility: 'internal', available: true });
  const studio = await plan();
  const switchTo = (enabled) => m.PayrollSettings.upsert({ settings_key: 'platform', enabled });
  await switchTo(true);

  // ---- STECHAD ----
  async function raw(path, { body, method = body ? 'POST' : 'GET', as, organization } = {}) {
    return fetch(`${origin}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as.token}` } : {}), ...(organization ? { 'x-organization-id': organization.organization_id } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  async function call(path, options) { const response = await raw(path, options); return { status: response.status, ...await response.json() }; }
  async function ok(promise) { const response = await promise; assert.equal(response.status, 200, JSON.stringify(response)); return response.data ?? response; }
  async function refused(promise, status, code) { const response = await promise; assert.deepEqual([response.status, response.code], [status, code], JSON.stringify(response)); return response; }
  let made = 0, numbers = 1000000000;
  async function identity(first_name, last_name) {
    const row = await m.User.create({ email: `${first_name.toLowerCase()}${made += 1}@pay.example.test`, first_name, last_name, is_verified: true, role_id: null });
    row.token = (await require('../../services/authSessions').createSession(row)).token; return row;
  }
  async function hire(c, user, role, membership_role = 'member') {
    const membership = await m.OrganizationMembership.create({ organization_id: c.id, user_id: user.user_id, membership_role });
    await ok(call(`/organizations/${c.id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: role.role_id }, as: c.owner }));
    return membership;
  }
  async function account(c, user, number = String(numbers += 1)) {
    const owner = { organization_id: c.id, user_id: user.user_id };
    await m.PayrollBankAccount.update({ status: 'replaced' }, { where: { ...owner, status: 'active' } });
    await m.PayrollBankAccount.create({ ...owner, bank_code: '000014', bank_name: 'Access Bank', account_number: number, account_name: 'THE PERSON', status: 'active', requested_by_user_id: user.user_id });
    user.account = number;
  }
  const payOf = (c, user, values) => m.PayrollPerson.upsert({ organization_id: c.id, user_id: user.user_id, gross_minor: 30000000, tax_state: 'Lagos', pension_provider: 'Stanbic', pension_pin: 'PEN1', ...values });
  const custom = (c, key, permission_keys) => m.Role.create({ organization_id: c.id, product_key: 'hr', role_key: `custom_${key}`, name: key, is_system: false, permissions_managed: true, permission_keys });
  const NAMES = ['Ada', 'Ben', 'Chi', 'Dan', 'Efe', 'Fay'];
  // An organization with an open wallet, someone who prepares, someone who approves, and people to pay ₦245,788 each.
  async function company({ staff = 3, balance = 1000000000, managers = true, on = studio } = {}) {
    const c = { owner: await identity('Olu', 'Owner') };
    const response = await call('/organizations/setup', { body: { name: `Kora ${made}` }, as: c.owner }); assert.equal(response.status, 201, JSON.stringify(response));
    c.id = response.data.organization.organization_id; c.organization = await m.Organization.findByPk(c.id); c.ref = `stechad-${c.id}`;
    await m.BillingSubscription.update({ plan_id: on.plan_id, seat_quantity: 50 }, { where: { organization_id: c.id } });
    c.roles = Object.fromEntries((await m.Role.findAll({ where: { organization_id: c.id } })).map((role) => [role.role_key, role]));
    if (managers) {
      c.preparer = await identity('Bola', 'Ade'); await hire(c, c.preparer, await custom(c, 'officer', ['hr.staff', 'hr.payroll.prepare']));
      c.approver = await identity('Kemi', 'Cole'); await hire(c, c.approver, await custom(c, 'approver', ['hr.staff', 'hr.payroll.approve']));
    }
    for (const user of [c.owner, c.preparer, c.approver].filter(Boolean)) await payOf(c, user, { included: false });
    c.staff = [];
    for (const first of NAMES.slice(0, staff)) { const user = await identity(first, 'Eze'); await hire(c, user, c.roles.staff); await payOf(c, user); await account(c, user); c.staff.push(user); }
    // The company's own account, as STECHAD verified it.
    c.account = String(8000000000 + made);
    await m.PayrollApplication.create({ organization_id: c.id, status: 'approved', legal_name: 'Kora Foods Ltd', withdrawal_bank_code: '000013', withdrawal_bank_name: 'GTBank', withdrawal_account_number: c.account, withdrawal_account_name: 'KORA FOODS LTD', submitted_by_user_id: c.owner.user_id, submitted_at: new Date(), terms_version: 1, decided_at: new Date() });
    await m.PayrollWallet.create({ organization_id: c.id, external_ref: c.ref, status: 'active', provider_wallet_id: c.ref, account_number: String(9000000000 + made), bank_name: 'Fairsure MFB', opened_at: new Date() });
    c.wallet = { status: 'ACTIVE', balance }; wallets.set(c.ref, c.wallet);
    c.at = (path, as, body, method) => call(`/payroll${path}`, { as, body, method, organization: c.organization });
    return c;
  }
  const payments = () => require('../../services/payroll/payments');
  const minuteLater = () => db.query(`UPDATE "${schema}".confirmation_codes SET created_at = created_at - interval '2 minutes'`);
  const codeTo = (user) => sent.findLast((mail) => mail.to === user.email && mail.replacements.code).replacements.code;
  async function submitted(c, period = '2026-12') {
    const run = await ok(c.at('/runs', c.preparer, { period }));
    return ok(c.at(`/runs/${run.id}/submit`, c.preparer, { revision: run.revision }));
  }
  async function approve(c, run) {
    await minuteLater(); await ok(c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision }));
    return ok(c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code: codeTo(c.approver) }));
  }
  // Rounds of paying, with time passing between them, until nothing of the organization is unfinished.
  async function finish(c) {
    await payments().kick();
    for (let round = 0; round < 15 && await payments().unfinished(c.id); round += 1) { await db.query(`UPDATE "${schema}".payroll_payments SET next_check_at = now() - interval '1 second' WHERE status IN ('queued', 'sending', 'pending')`); await payments().kick(); }
  }
  const slipOf = (run, user) => m.PayrollPayslip.findOne({ where: { run_id: run.id, user_id: user.user_id } });
  // The bank returns this person's payment, and we hear about it.
  async function bounce(run, user) {
    const row = await m.PayrollPayment.findOne({ where: { run_id: run.id, user_id: user.user_id, status: 'succeeded' } });
    become(records.get(row.reference), 'REVERSED'); await row.update({ next_check_at: new Date() }); await payments().kick();
  }
  async function payAgain(c, run, user) {
    const now = await m.PayrollRun.findByPk(run.id), asked = await ok(c.at(`/runs/${run.id}/pay-again`, c.preparer, { payslip_ids: [(await slipOf(run, user)).payslip_id], revision: now.revision }));
    await approve(c, asked); await finish(c);
  }
  async function stop() {
    for (const each of [server, bank]) { each.closeAllConnections(); await new Promise((resolve) => { each.close(resolve); }); }
    try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); }
  }
  return { app, db, schema, m, sent, wallets, records, posts, transfers, lookups, fairsure, become, received, plan, studio, switchTo, raw, call, ok, refused, identity, hire, account, payOf, custom, company, minuteLater, codeTo, submitted, approve, finish, slipOf, bounce, payAgain, stop, NET, FEE };
}
module.exports = { start, NET, FEE };
