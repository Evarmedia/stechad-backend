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
