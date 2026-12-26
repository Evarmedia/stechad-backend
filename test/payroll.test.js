// Payroll without a database: the Fairsure host rule and adapter, the plan feature and who holds the permissions.
process.env.NODE_ENV = 'test';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fairsure = require('../services/payroll/fairsure');
const d = require('../services/billing/domain');

const LIVE = 'https://wallet.fairsurepay.com', SANDBOX = 'https://staging-wallet.fairsurepay.com';
let server, answer, calls;
before(async () => {
  server = http.createServer((req, res) => {
    let body = ''; req.on('data', (part) => { body += part; }).on('end', () => {
      calls.push({ method: req.method, url: req.url, key: req.headers['x-api-key'], body: body && JSON.parse(body) });
      const { status = 200, payload, raw, headers } = answer(req);
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(raw ?? JSON.stringify(payload));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { calls = []; process.env.NODE_ENV = 'test'; process.env.FAIRSURE_WALLET_API_KEY = 'wallet-key'; process.env.FAIRSURE_WALLET_API_BASE_URL = `http://127.0.0.1:${server.address().port}`; });

test('production talks only to the live host, everything else only to the sandbox, and no setting changes it', () => {
  delete process.env.FAIRSURE_WALLET_API_BASE_URL;
  for (const [env, host, environment] of [['production', LIVE, 'live'], ['development', SANDBOX, 'sandbox'], ['test', SANDBOX, 'sandbox']]) {
    process.env.NODE_ENV = env;
    assert.equal(fairsure.host(), host); assert.equal(fairsure.environment(), environment);
  }
  for (const [env, url] of [['production', SANDBOX], ['production', 'http://127.0.0.1:9'], ['development', LIVE], ['development', 'http://127.0.0.1:9'], ['test', LIVE], ['test', 'http://example.test']]) {
    process.env.NODE_ENV = env; process.env.FAIRSURE_WALLET_API_BASE_URL = url;
    assert.throws(() => fairsure.host(), { status: 503 }, `${env} must refuse ${url}`);
  }
});

test("Fairsure's shared docs key is refused in production, as is no key at all", async () => {
  process.env.FAIRSURE_WALLET_API_KEY = 'fairsurepaymentlimited2026';
  assert.equal(fairsure.configured(), true);
  process.env.NODE_ENV = 'production';
  assert.equal(fairsure.configured(), false);
  await assert.rejects(fairsure.nameEnquiry({ bankCode: '000014', accountNumber: '0123456789' }), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  process.env.NODE_ENV = 'test'; process.env.FAIRSURE_WALLET_API_KEY = '';
  assert.equal(fairsure.configured(), false);
  await assert.rejects(fairsure.nameEnquiry({ bankCode: '000014', accountNumber: '0123456789' }), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  assert.equal(calls.length, 0);
});

test('a name lookup sends the key and the account, and tells a wrong account from an outage', async () => {
  answer = () => ({ payload: { status: 'success', data: { accountName: ' ADEWALE BABATUNDE ', valid: true } } });
  assert.equal(await fairsure.nameEnquiry({ bankCode: '000014', accountNumber: '0123456789' }), 'ADEWALE BABATUNDE');
  assert.deepEqual(calls, [{ method: 'POST', url: '/api/v1/payouts/name-enquiry', key: 'wallet-key', body: { accountNumber: '0123456789', bankCode: '000014' } }]);
  const lookup = () => fairsure.nameEnquiry({ bankCode: '000014', accountNumber: '0123456789' });
  for (const result of [{ status: 400 }, { status: 404 }, { status: 422 }, { payload: { data: { accountName: 'X', valid: false } } }, { payload: { data: null } }]) {
    answer = () => ({ payload: { message: 'secret detail 0123456789' }, ...result });
    await assert.rejects(lookup(), (error) => { assert.equal(error.code, 'PAYROLL_ACCOUNT_NOT_FOUND'); assert.doesNotMatch(error.message, /secret|0123456789/); return true; });
  }
  for (const result of [{ status: 401 }, { status: 403 }, { status: 429 }, { status: 500 }, { raw: '<html>' }, { status: 302, headers: { location: 'http://127.0.0.1:1/' } }]) {
    answer = () => ({ payload: { message: 'secret detail' }, ...result });
    await assert.rejects(lookup(), { code: 'PAYROLL_PROVIDER_UNAVAILABLE', status: 502 });
  }
});

test('the bank list keeps active banks, sorted, and is fetched once a day; a failure is not kept', async () => {
  answer = () => ({ status: 500, payload: {} });
  await assert.rejects(fairsure.banks(), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  answer = () => ({ payload: { data: [{ code: '000013', name: 'Guaranty Trust Bank', active: true }, { code: '000014', name: 'Access Bank' }, { code: '1', name: 'Closed Bank', active: false }] } });
  const expected = [{ code: '000014', name: 'Access Bank' }, { code: '000013', name: 'Guaranty Trust Bank' }];
  assert.deepEqual(await fairsure.banks(), expected); assert.deepEqual(await fairsure.banks(), expected);
  assert.equal(calls.filter((call) => call.url === '/api/v1/banks').length, 2);
});

test('payroll is in every plan except Free, including plans published before it existed', () => {
  for (const plan_key of ['legacy', 'professional']) assert.equal(d.featureEnabled({ plan_key, features: d.defaultFeatures() }, 'hr.payroll'), true);
  assert.equal(d.featureEnabled({ plan_key: 'free', features: d.defaultFeatures() }, 'hr.payroll'), false);
  assert.equal(d.featureEnabled({ plan_key: 'professional', features: { 'hr.payroll': { enabled: false } } }, 'hr.payroll'), false);
  const free = { plan_key: 'free', version: 2, name: 'Free', currency: 'NGN', base_amount_minor: 0, seat_amount_minor: 0, included_seats: 5 };
  assert.throws(() => d.planValues({ ...free, features: { 'hr.core': { enabled: true }, 'hr.payroll': { enabled: true } } }), { code: 'BILLING_FEATURE_INVALID' });
  assert.equal(d.planValues({ ...free, features: { 'hr.core': { enabled: true } } }).features['hr.payroll'].enabled, false);
});

test('only platform super admins change the switch, and only HR super admins get payroll by default', () => {
  const role = (key) => require('../services/platformCatalog').ROLES.find((entry) => entry.role_key === key).permission_keys;
  for (const key of ['platform_super_admin', 'platform_operator', 'platform_viewer']) {
    assert.ok(role(key).includes('platform.payroll.read'));
    assert.equal(role(key).includes('platform.payroll.manage'), key === 'platform_super_admin');
  }
  const { catalog, templateRoles, isProtectedRole } = require('../services/hrProductPermissions');
  const keys = catalog.map((entry) => entry.permission_key).filter((key) => key.startsWith('hr.payroll.'));
  assert.deepEqual(keys, ['hr.payroll.prepare', 'hr.payroll.approve']);
  for (const key of keys) {
    assert.equal(templateRoles.some((template) => template.permission_keys.includes(key)), false);
    assert.equal(isProtectedRole({ permission_keys: ['hr.staff', key] }), true, 'other HR admins cannot hand out payroll');
  }
  assert.equal(isProtectedRole({ permission_keys: ['hr.staff'] }), false);
});

const WALLET = { ref: 'stechad-1', company: 'Kora Ltd', firstName: 'Ngozi', lastName: 'Okafor', email: 'n@kora.test', phone: '08012345678', dateOfBirth: '1985-09-05', bvn: '22212345678', nin: '33398765432' };
const FACTS = { walletId: 'W-1', externalUserRef: 'stechad-1', accountNumber: '9000000001', bankName: 'Fairsure MFB', kycTier: 'TIER_1', isSpendRestricted: true, bvn: WALLET.bvn, nin: WALLET.nin, dob: '05-Sep-1985', phoneNumber: WALLET.phone, emailAddress: WALLET.email };
test('opening and reading a wallet keep only its own facts, and tell a refusal from an unknown outcome', async () => {
  const kept = { provider_wallet_id: 'W-1', account_number: '9000000001', bank_name: 'Fairsure MFB', tier: 'TIER_1', spend_restricted: true };
  answer = () => ({ status: 201, payload: { success: true, data: FACTS } });
  assert.deepEqual(await fairsure.createWallet(WALLET), kept); assert.equal(calls[0].body.dob, '05-Sep-1985');
  answer = () => ({ payload: { success: true, data: FACTS } });
  assert.deepEqual(await fairsure.findWallet('stechad-1'), kept); assert.equal(calls[1].url, '/api/v1/wallet/sub-users/stechad-1');
  // Reading a wallet back gives no tier, so none is returned and the stored one stays; no status means not held.
  answer = () => ({ payload: { data: { walletId: 'W-1', accountNumber: '9000000001' } } });
  assert.deepEqual(await fairsure.findWallet('stechad-1'), { provider_wallet_id: 'W-1', account_number: '9000000001', bank_name: null, spend_restricted: false });
  answer = () => ({ status: 409, payload: {} }); assert.equal(await fairsure.createWallet(WALLET), null);
  answer = () => ({ status: 404, payload: {} }); assert.equal(await fairsure.findWallet('stechad-1'), null);
  for (const [status, message, expected] of [[400, 'BVN 22212345678 and NIN invalid', /Check the BVN, NIN\.$/], [422, 'phoneNumber 08012345678 taken', /Check the phone number\.$/], [400, 'Ngozi Okafor rejected', /didn't say which/]]) {
    answer = () => ({ status, payload: { success: false, message } });
    await assert.rejects(fairsure.createWallet(WALLET), (error) => { assert.equal(error.code, 'PAYROLL_WALLET_REFUSED'); assert.match(error.message, expected); assert.doesNotMatch(error.message, /\d|Ngozi|Okafor/); return true; });
  }
  for (const result of [{ status: 401 }, { status: 404 }, { status: 429 }, { status: 500 }, { raw: '<html>' }, { payload: { data: null } }, { payload: { data: { ...FACTS, externalUserRef: 'another' } } }]) {
    answer = () => ({ payload: { message: WALLET.bvn }, ...result });
    await assert.rejects(fairsure.createWallet(WALLET), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
    if (result.status !== 404) await assert.rejects(fairsure.findWallet('stechad-1'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  }
});

test('a wallet read back for a director is theirs only when Fairsure holds the same BVN and NIN', async () => {
  const { bvn, nin } = WALLET, find = (data) => { answer = () => ({ payload: { data: { ...FACTS, ...data } } }); return fairsure.findWallet('stechad-1', { bvn, nin }); };
  assert.equal((await find({})).provider_wallet_id, 'W-1'); assert.equal((await find({ bvn: Number(bvn) })).bvn, undefined);
  for (const other of [{ bvn: '99988877766' }, { nin: '99988877755' }]) await assert.rejects(find(other), (error) => { assert.equal(error.code, 'PAYROLL_WALLET_MISMATCH'); assert.doesNotMatch(error.message, /\d{5}/); return true; });
  for (const nothing of [{ bvn: undefined }, { nin: null }, { bvn: '' }, { nin: '333****5432' }]) await assert.rejects(find(nothing), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  answer = () => ({ status: 404, payload: {} }); assert.equal(await fairsure.findWallet('stechad-1', { bvn, nin }), null);
});

test('balances and transactions are whole kobo, and never those of another wallet', async () => {
  answer = () => ({ payload: { data: { balance: 1234.56, walletType: 'SUB_USER' } } });
  assert.equal(await fairsure.balance('stechad-1'), 123456); assert.equal(calls[0].url, '/api/v1/wallet/balance?externalUserRef=stechad-1');
  for (const data of [{ balance: 5, walletType: 'MERCHANT_MAIN' }, { balance: 'lots' }, { balance: null }, null]) { answer = () => ({ payload: { data } }); await assert.rejects(fairsure.balance('stechad-1'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' }); }
  answer = () => ({ payload: { data: { transactions: [{ transactionId: 7, type: 'REVERSAL', status: 'QUEUED', amount: 0.1, createdAt: 'soon' }], totalCount: 41 } } });
  assert.deepEqual(await fairsure.transactions('stechad-1', { page: 2, limit: 25 }), { transactions: [{ id: '7', type: 'other', status: 'pending', amount_minor: 10, charge_minor: 0, balance_after_minor: null, narration: null, created_at: null }], total: 41 });
  assert.match(calls.at(-1).url, /&page=1&size=25$/, "Fairsure's pages start at 0");
  for (const row of [{ transactionId: 7, externalUserRef: 'another' }, { transactionId: 7, externalUserRef: null }, null, 'x', 7]) {
    answer = () => ({ payload: { data: { transactions: [row], totalCount: 1 } } });
    await assert.rejects(fairsure.transactions('stechad-1', { page: 1, limit: 25 }), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  }
});

test('a status change counts only when Fairsure confirms it', async () => {
  answer = () => ({ payload: { data: { status: 'SUSPENDED', bvn: WALLET.bvn } } });
  assert.equal(await fairsure.setWalletStatus('stechad-1', 'SUSPENDED'), undefined); assert.deepEqual([calls[0].method, calls[0].body.status], ['PATCH', 'SUSPENDED']);
  await assert.rejects(fairsure.setWalletStatus('stechad-1', 'ACTIVE'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
  for (const payload of [{ success: false, message: 'Not allowed' }, { success: true }, { success: true, data: null }]) { answer = () => ({ payload }); await assert.rejects(fairsure.setWalletStatus('stechad-1', 'SUSPENDED'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' }); }
  answer = () => ({ status: 500, payload: {} }); await assert.rejects(fairsure.setWalletStatus('stechad-1', 'SUSPENDED'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' });
});

const ORDER = { externalUserRef: 'stechad-1', reference: 'SAL-1', amountMinor: 24578800, bank: { bank_code: '000014', account_number: '0123456789' }, narration: 'Salary December 2026' };
const RECORD = { transactionId: 'T-1', status: 'SUCCESS', amount: 245788, fee: 50, reference: 'SAL-1', gatewayResponse: 'Approved', walletType: 'MERCHANT_SUB_USER', externalUserRef: 'stechad-1' };
const PAID = { status: 'succeeded', amount_minor: 24578800, fee_minor: 5000, wallet_ref: 'stechad-1', wallet_type: 'MERCHANT_SUB_USER', transaction_id: 'T-1', said: 'Approved' };
test("a transfer carries the exact naira and the organization's reference, and is never sent without one", async () => {
  answer = () => ({ status: 201, payload: { data: RECORD } });
  assert.deepEqual(await fairsure.payout(ORDER), { record: PAID });
  assert.deepEqual(calls, [{ method: 'POST', url: '/api/v1/payouts/single', key: 'wallet-key', body: { recipientAccountNumber: '0123456789', recipientBankCode: '000014', amount: 245788, merchantReference: 'SAL-1', narration: 'Salary December 2026', externalUserRef: 'stechad-1' } }]);
  // Every kobo from ₦0.01 to ₦100, and the largest ones, are written with the digits they have.
  const exact = (minor) => String(minor / 100) === `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`.replace(/\.?0+$/, '');
  for (const [amountMinor, naira] of [[1, 0.01], [29, 0.29], [10, 0.1], [99999999, 999999.99], [100000000, 1000000]]) { calls = []; await fairsure.payout({ ...ORDER, amountMinor }); assert.equal(calls[0].body.amount, naira); }
  for (let i = 1; i <= 10000; i += 1) for (const minor of [i, 100000001 - i]) assert.ok(exact(minor), String(minor));
  calls = [];
  for (const wrong of [{ externalUserRef: undefined }, { externalUserRef: null }, { externalUserRef: ' ' }, { reference: '' }, { amountMinor: 0 }, { amountMinor: -1 }, { amountMinor: 0.5 }, { amountMinor: '100' }, { amountMinor: NaN }]) await assert.rejects(fairsure.payout({ ...ORDER, ...wrong }), /A payout needs/);
  assert.equal(calls.length, 0);
  // Fairsure's bulk call takes the money from STECHAD's own wallet.
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../services/payroll/fairsure'), 'utf8'), /payouts\/bulk/);
});

test('what Fairsure answers to a transfer: its record, a refusal that proves nothing moved, or no clear answer', async () => {
  const said = (status, message) => { answer = () => ({ status, payload: { message, data: { recipientAccountNumber: '0123456789' } } }); return fairsure.payout(ORDER); };
  for (const [status, message, refused] of [
    [403, 'Wallet is spend-restricted: Balance of ₦399650.00 exceeds TIER_1 limit of ₦300000.00. Upgrade KYC to unlock spend.', 'wallet_restricted'], [400, "Sub-user 'stechad-1' is SUSPENDED. Outgoing payouts are suspended.", 'wallet_suspended'], [400, "Sub-user 'stechad-1' is TERMINATED. Outgoing payouts are suspended.", 'wallet_suspended'],
    [422, 'Insufficient balance in wallet 0b9f. Available: 1980.00, Required: 50025.00 (Transfer: 50000 + Fee: 25.00)', 'wallet_short'], [422, 'Single payout amount 1000001 exceeds maximum permitted limit of 1000000.00', 'amount'],
    [400, 'Validation failed: recipientAccountNumber recipientAccountNumber must be 10 digits', 'account'], [400, 'Validation failed: recipientBankCode recipientBankCode is required', 'account'],
    // Anything else is for people to look at, however much it looks like one of those.
    [404, "Sub-user wallet not found for externalUserRef 'stechad-1' under merchant 'M-1'", 'unknown'], [401, 'Invalid API key', 'unknown'], [404, 'Not found', 'unknown'], [400, undefined, 'unknown'],
    [400, 'Beneficiary bank is unavailable, try again', 'unknown'], [400, 'recipientAccountNumber must be 10 digits', 'unknown'], [400, 'Validation failed: recipientAccountNumber recipientAccountNumber must be 10 digits, amount amount is required', 'unknown'],
    [400, 'Validation failed: narration narration is too long for recipientBankCode', 'unknown'], [403, 'Validation failed: recipientBankCode recipientBankCode is required', 'unknown'], [422, 'Merchant has insufficient permissions', 'unknown'],
    [422, 'Daily limit: Single payout amount 5 exceeds maximum permitted limit of 4', 'unknown'], [400, 'Merchant is suspended', 'unknown'],
  ]) assert.deepEqual(await said(status, message), { refused }, `${status} ${message}`);
  assert.deepEqual(await said(409, "Transaction with reference 'SAL-1' already processed."), { repeated: true });
  const unclear = [{ status: 408 }, { status: 425 }, { status: 429 }, { status: 500 }, { status: 503 }, { raw: '<html>' }, { status: 302 }, { payload: { data: null } }, { payload: { data: { ...RECORD, reference: 'SAL-2' } } }];
  for (const each of unclear) { answer = () => ({ payload: {}, ...each }); await assert.rejects(fairsure.payout(ORDER), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' }); }
  // Looking it up: only a 404 means there is no record.
  answer = () => ({ payload: { data: RECORD } }); assert.deepEqual(await fairsure.findPayout('SAL-1'), PAID); assert.equal(calls.at(-1).url, '/api/v1/payouts/SAL-1');
  for (const [status, expected] of [['FAILED', 'failed'], ['REVERSED', 'failed'], ['PENDING', 'pending'], ['PROCESSING', 'pending'], ['PENDING_APPROVAL', 'pending'], [undefined, 'pending']]) { answer = () => ({ payload: { data: { ...RECORD, status } } }); assert.equal((await fairsure.findPayout('SAL-1')).status, expected); }
  answer = () => ({ status: 404, payload: {} }); assert.equal(await fairsure.findPayout('SAL-1'), null);
  for (const each of [...unclear, { status: 400 }, { status: 403 }]) { answer = () => ({ payload: {}, ...each }); await assert.rejects(fairsure.findPayout('SAL-1'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' }); }
});

test('numbers long enough to be an account, BVN or NIN are hidden from reasons', () => {
  const { hideNumbers } = require('../services/payroll/notices');
  assert.equal(hideNumbers('BVN 222 1234 5678, account 0123456789 and RC 123456 from 2026'), 'BVN (hidden), account (hidden) and RC 123456 from 2026');
  for (const split of ['222  1234  5678', '222 - 1234 - 5678', '222_1234_5678', '222 – 1234 – 5678', '2221234567 8', '222.1234.5678']) assert.equal(hideNumbers(`BVN: ${split}!`), 'BVN: (hidden)!', split);
  const full = 'a0123456789'.repeat(90); assert.ok(hideNumbers(full).length <= full.length, 'it never outgrows its column');
});
