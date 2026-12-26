const crypto = require('node:crypto');
const d = require('./domain');

// Every processor adapter returns normalized transactions so settlement applies one
// validation rule set: { reference, status: 'success'|'failed'|'pending', amount_minor,
// currency, email, transaction_id, mode, metadata (null when the processor does not
// echo it), authorization: { reusable, code } | null }.

function encryptionKey() {
  const key = Buffer.from(process.env.BILLING_PAYMENT_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw d.fail(503, 'BILLING_ENCRYPTION_UNAVAILABLE', 'Automatic payment storage is not configured');
  return key;
}
const encryptionConfigured = () => Buffer.from(process.env.BILLING_PAYMENT_ENCRYPTION_KEY || '', 'base64').length === 32;
function encrypt(value) {
  const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), nonce);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [nonce, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
}
function decrypt(value) {
  try {
    const [nonce, tag, data] = value.split('.').map(part => Buffer.from(part, 'base64url'));
    const cipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), nonce); cipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8'));
  } catch { throw d.fail(503, 'BILLING_METHOD_UNAVAILABLE'); }
}
const equalText = (expected, actual) => typeof actual === 'string' && actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
const equalHex = (expected, actual, length) => typeof actual === 'string' && new RegExp(`^[a-f0-9]{${length}}$`).test(actual) && crypto.timingSafeEqual(expected, Buffer.from(actual, 'hex'));
// Major-unit processors (naira) are converted at the boundary; invoices stay in kobo.
const toMajor = (minor) => (d.amount(minor) / 100).toFixed(2);
const toMinor = (major) => { const value = Math.round(Number(major) * 100); return Number.isSafeInteger(value) ? value : NaN; };

// Loopback base URLs exist only for controlled HTTP fixtures under NODE_ENV=test.
function baseUrl(variable, fallback) {
  if (!process.env[variable]) return fallback;
  const url = new URL(process.env[variable]);
  if (process.env.NODE_ENV !== 'test' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
  return url.origin;
}
function httpClient(base, authorization, { bigIds = false } = {}) {
  return async function request(path, body) {
    let response;
    try { response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(process.env.NODE_ENV === 'test' ? Number(process.env.PAYSTACK_TEST_TIMEOUT_MS || 3000) : 8000), redirect: 'error' }); }
    catch { throw Object.assign(d.fail(502, 'PAYMENT_PROVIDER_UNAVAILABLE', 'Payment result is not confirmed; check the payment before retrying'), { uncertain: Boolean(body) }); }
    let payload;
    try {
      const raw = await response.text();
      // Processor transaction IDs can exceed JavaScript's safe integer range.
      payload = JSON.parse(bigIds ? raw.replace(/("id"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"') : raw);
    } catch { throw Object.assign(d.fail(502, 'PAYMENT_PROVIDER_INVALID_RESPONSE'), { uncertain: Boolean(body) }); }
    return { response, payload };
  };
}
const rejected = (status) => Object.assign(d.fail(502, 'PAYMENT_PROVIDER_REJECTED', 'The payment provider could not complete this request'), { uncertain: status >= 500 || status === 429 });
function hostedUrl(value, hosts) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) return url.href;
  } catch { /* Reject malformed provider URLs without echoing them. */ }
  throw d.fail(502, 'PAYMENT_PROVIDER_INVALID_RESPONSE');
}
const transactionId = (value) => (/^[A-Za-z0-9_|.:-]{1,100}$/.test(String(value ?? '')) && !(typeof value === 'number' && !Number.isSafeInteger(value)) ? String(value) : null);

// --- Paystack: kobo amounts, echoed metadata, reusable card authorizations.
const paystackConfigured = () => /^sk_(test|live)_[a-zA-Z0-9]+$/.test(process.env.PAYSTACK_SECRET_KEY || '');
function paystack() {
  if (!paystackConfigured()) throw d.fail(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'Paystack is not configured');
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const mode = secret.startsWith('sk_test_') ? 'test' : 'live';
  if (process.env.PAYSTACK_PUBLIC_KEY && !process.env.PAYSTACK_PUBLIC_KEY.startsWith(`pk_${mode}_`)) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
  const call = httpClient(baseUrl('PAYSTACK_API_BASE_URL', 'https://api.paystack.co'), `Bearer ${secret}`, { bigIds: true });
  async function request(path, body) {
    const { response, payload } = await call(path, body);
    if (!response.ok || !payload.status || !payload.data) throw rejected(response.status);
    return payload.data;
  }
  const normalize = (data) => {
    let metadata = data.metadata;
    if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch { metadata = {}; } }
    const status = data.status === 'success' ? 'success' : ['failed', 'abandoned', 'reversed'].includes(data.status) ? 'failed' : 'pending';
    const reusable = data.authorization?.reusable === true && typeof data.authorization.authorization_code === 'string';
    return { reference: data.reference, status, amount_minor: data.amount, currency: data.currency, email: data.customer?.email, transaction_id: /^[0-9]+$/.test(String(data.id)) ? transactionId(data.id) : null, mode: data.domain, metadata: metadata || {}, authorization: reusable ? { reusable: true, code: data.authorization.authorization_code } : null };
  };
  return {
    key: 'paystack', name: 'Paystack', mode, recurring: true,
    async initialize(values) {
      const data = await request('/transaction/initialize', { email: values.email, amount: String(d.amount(values.amount_minor)), currency: values.currency, reference: values.reference, callback_url: values.callbackUrl, metadata: values.metadata });
      if (data.reference !== values.reference) throw Object.assign(d.fail(502, 'PAYMENT_REFERENCE_MISMATCH'), { uncertain: true });
      return { checkout_url: hostedUrl(data.authorization_url, ['paystack.com', 'paystack.co']) };
    },
    verify: async ({ reference }) => normalize(await request(`/transaction/verify/${encodeURIComponent(reference)}`)),
    charge: async (values) => normalize(await request('/transaction/charge_authorization', { email: values.email, amount: String(d.amount(values.amount_minor)), currency: values.currency, reference: values.reference, authorization_code: values.authorizationCode, metadata: values.metadata })),
    webhook(raw, headers) {
      if (!paystackSignature(raw, headers)) return null;
      const event = JSON.parse(raw.toString('utf8'));
      return { event_key: crypto.createHash('sha256').update(raw).digest('hex'), event_type: event.event, success: event.event === 'charge.success', reference: event.data?.reference, transaction_id: null, verified: null };
    },
  };
}
function paystackSignature(raw, headers) {
  const modern = headers['paystack-signature'];
  const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
  if (modern || signingSecret) {
    if (!signingSecret?.startsWith('whsec_') || typeof modern !== 'string') return false;
    const parts = modern.split(',').map(part => part.trim());
    const stamps = parts.filter(part => part.startsWith('t='));
    if (stamps.length !== 1 || !/^t=\d+$/.test(stamps[0])) return false;
    const stamp = stamps[0].slice(2);
    if (Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return false;
    const expected = crypto.createHmac('sha512', signingSecret).update(`${stamp}.`).update(raw).digest();
    return parts.filter(part => part.startsWith('v1=')).some(part => { const index = part.indexOf(':'); return index > 3 && equalHex(expected, part.slice(index + 1), 128); });
  }
  if (!paystackConfigured()) return false;
  return equalHex(crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest(), headers['x-paystack-signature'], 128);
}

// --- Flutterwave (v3 Standard): naira amounts, hosted link, card tokens, verif-hash webhooks.
// v4 documents authentication but no hosted checkout or token charging; see docs/phase4-implementation.md.
const flutterwaveConfigured = () => /^FLWSECK(_TEST)?-[A-Za-z0-9]+-X$/.test(process.env.FLUTTERWAVE_SECRET_KEY || '');
function flutterwave() {
  if (!flutterwaveConfigured()) throw d.fail(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'Flutterwave is not configured');
  const secret = process.env.FLUTTERWAVE_SECRET_KEY;
  const mode = secret.startsWith('FLWSECK_TEST-') ? 'test' : 'live';
  if (process.env.FLUTTERWAVE_PUBLIC_KEY && !process.env.FLUTTERWAVE_PUBLIC_KEY.startsWith(mode === 'test' ? 'FLWPUBK_TEST-' : 'FLWPUBK-')) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
  const call = httpClient(baseUrl('FLUTTERWAVE_API_BASE_URL', 'https://api.flutterwave.com'), `Bearer ${secret}`);
  async function request(path, body) {
    const { response, payload } = await call(path, body);
    if (!response.ok || payload.status !== 'success' || !payload.data) throw rejected(response.status);
    return payload.data;
  }
  const normalize = (data) => {
    const status = data.status === 'successful' ? 'success' : ['failed', 'cancelled'].includes(data.status) ? 'failed' : 'pending';
    const token = data.card?.token;
    // A 3-D Secure challenge on a saved card cannot complete without the customer.
    const requiresAction = data.status === 'pending' && Boolean(data.meta?.authorization || data.auth_model === 'VBVSECURECODE');
    return { requires_action: requiresAction, reference: data.tx_ref, status, amount_minor: toMinor(data.amount), currency: data.currency, email: data.customer?.email, transaction_id: transactionId(data.id), mode, metadata: null, authorization: typeof token === 'string' && token ? { reusable: true, code: token } : null };
  };
  return {
    key: 'flutterwave', name: 'Flutterwave', mode, recurring: true,
    async initialize(values) {
      const data = await request('/v3/payments', { tx_ref: values.reference, amount: toMajor(values.amount_minor), currency: values.currency, redirect_url: values.callbackUrl, customer: { email: values.email, ...(values.name ? { name: values.name } : {}) }, meta: values.metadata, customizations: { title: 'STECHAD subscription' } });
      return { checkout_url: hostedUrl(data.link, ['flutterwave.com']) };
    },
    async verify({ reference, transactionId: id }) {
      return normalize(id ? await request(`/v3/transactions/${encodeURIComponent(id)}/verify`) : await request(`/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`));
    },
    // Tokenized charges default to 3-D Secure; a pending result leaves the invoice
    // open for manual payment rather than retrying the card.
    charge: async (values) => normalize(await request('/v3/tokenized-charges', { token: values.authorizationCode, currency: values.currency, country: 'NG', amount: toMajor(values.amount_minor), email: values.email, tx_ref: values.reference, narration: 'STECHAD subscription renewal' })),
    webhook(raw, headers) {
      const hash = process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH;
      if (!hash || !equalText(hash, headers['verif-hash'])) return null;
      const event = JSON.parse(raw.toString('utf8'));
      return { event_key: crypto.createHash('sha256').update(raw).digest('hex'), event_type: event.event || event.type, success: (event.event || event.type) === 'charge.completed', reference: event.data?.tx_ref, transaction_id: transactionId(event.data?.id), verified: null };
    },
  };
}

// --- FairsurePay: naira amounts, hosted checkout URL, no saved-card charges.
// Live settlement always uses the transaction lookup (totalAmount is what the customer
// paid). Test-mode lookups only recognize a fixed reference, so there the signed
// webhook (HMAC with the private key) is the settlement record.
function fairsureKeys() {
  const publicKey = process.env.FAIRSURE_PUBLIC_KEY || '', privateKey = process.env.FAIRSURE_PRIVATE_KEY || '';
  const publicMode = /^TEST_[A-Za-z0-9]+$/.test(publicKey) ? 'test' : /^LIVE_[A-Za-z0-9]+$/.test(publicKey) ? 'live' : null;
  const privateMode = /^test_[A-Za-z0-9_-]+$/.test(privateKey) ? 'test' : /^live_[A-Za-z0-9_-]+$/.test(privateKey) ? 'live' : null;
  return { publicKey, privateKey, publicMode, privateMode };
}
const fairsureConfigured = () => { const keys = fairsureKeys(); return Boolean(keys.publicMode && keys.privateMode); };
function fairsure() {
  const keys = fairsureKeys();
  if (!keys.publicMode || !keys.privateMode) throw d.fail(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'FairsurePay is not configured');
  if (keys.publicMode !== keys.privateMode) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
  const mode = keys.publicMode;
  const base = baseUrl('FAIRSURE_API_BASE_URL', mode === 'test' ? 'https://sandbox.fairsurepay.com' : 'https://api.fairsurepay.com');
  const call = httpClient(base, `Bearer ${keys.privateKey}`);
  const success = (status) => ['SUCCESS', 'PAID', 'SUCCESSFUL'].includes(String(status).toUpperCase());
  const failure = (status) => ['FAILED', 'CANCELLED', 'REVERSED', 'DECLINED'].includes(String(status).toUpperCase());
  return {
    key: 'fairsure', name: 'FairsurePay', mode, recurring: false,
    async initialize(values) {
      // Hosted checkout is a GET on the environment host (docs.fairsurepay.com, hosted checkout URLs).
      const url = new URL(`${base}/`);
      const [first, ...rest] = String(values.name || '').trim().split(/\s+/);
      for (const [key, value] of Object.entries({ key: keys.publicKey, email: values.email, amount: toMajor(values.amount_minor), currency: values.currency, first_name: first || 'STECHAD', last_name: rest.join(' ') || 'Customer', ref: values.reference, narration: 'STECHAD subscription', callback_url: values.callbackUrl })) url.searchParams.set(key, value);
      return { checkout_url: url.href };
    },
    async verify({ reference }) {
      const { response, payload } = await call(`/api/v1/transactions/${encodeURIComponent(reference)}`);
      if (response.status === 404) return { reference, status: 'pending', amount_minor: null, currency: 'NGN', email: null, transaction_id: null, mode, metadata: null, authorization: null };
      if (!response.ok || !payload.data) throw rejected(response.status);
      const data = payload.data;
      return { reference: data.merchantReference, status: success(data.status) ? 'success' : failure(data.status) ? 'failed' : 'pending', amount_minor: toMinor(data.totalAmount ?? data.amount), currency: 'NGN', email: data.customerEmail, transaction_id: transactionId(data.transactionReference), mode, metadata: null, authorization: null };
    },
    charge: async () => { throw Object.assign(d.fail(409, 'PAYMENT_PROVIDER_NO_RECURRING', 'FairsurePay renewals are paid manually'), { uncertain: false }); },
    webhook(raw, headers) {
      const expected = crypto.createHmac('sha512', keys.privateKey).update(raw).digest();
      if (!equalHex(expected, headers['x-paysure-signature'], 128)) return null;
      const event = JSON.parse(raw.toString('utf8'));
      const isSuccess = event.event === 'payment.success' && success(event.status);
      // Retries keep the same event_id and timestamp, so delivery age is never used to reject them.
      return { event_key: crypto.createHash('sha256').update(String(event.event_id || raw)).digest('hex'), event_type: event.event, success: isSuccess, reference: event.merchant_reference, transaction_id: transactionId(event.transaction_reference),
        verified: isSuccess && mode === 'test' ? { reference: event.merchant_reference, status: 'success', amount_minor: toMinor(event.amount), currency: 'NGN', email: event.customer_email, transaction_id: transactionId(event.transaction_reference), mode, metadata: null, authorization: null } : null };
    },
  };
}

const catalog = Object.freeze({
  paystack: { name: 'Paystack', factory: paystack, configured: paystackConfigured, recurring: true },
  flutterwave: { name: 'Flutterwave', factory: flutterwave, configured: flutterwaveConfigured, recurring: true },
  fairsure: { name: 'FairsurePay', factory: fairsure, configured: fairsureConfigured, recurring: false },
});
const keys = () => Object.keys(catalog);
// Sandbox keys give real plan value, so production refuses them outright: a
// test-mode provider can neither start nor settle a payment there.
const testModeAllowed = () => process.env.NODE_ENV !== 'production';
function get(key) {
  if (!Object.hasOwn(catalog, key)) throw d.fail(400, 'PAYMENT_PROVIDER_UNSUPPORTED');
  const provider = catalog[key].factory();
  if (provider.mode === 'test' && !testModeAllowed()) throw d.fail(503, 'PAYMENT_PROVIDER_TEST_MODE_FORBIDDEN', 'Test payment keys are not allowed in production');
  return provider;
}
// Enabled processors are a platform decision stored in billing_payment_providers.
async function enabledKeys(options = {}) {
  const rows = await require('../../models').BillingPaymentProvider.findAll({ where: { enabled: true }, attributes: ['provider_key'], ...options });
  return new Set(rows.map((row) => row.provider_key));
}
async function requireCheckoutProvider(key, options = {}) {
  if (!Object.hasOwn(catalog, key)) throw d.fail(400, 'PAYMENT_PROVIDER_UNSUPPORTED');
  if (!(await enabledKeys(options)).has(key)) throw d.fail(409, 'PAYMENT_PROVIDER_DISABLED', 'This payment provider is not available for new payments');
  return get(key);
}
async function available(options = {}) {
  const enabled = await enabledKeys(options);
  return keys().filter((key) => enabled.has(key) && catalog[key].configured()).flatMap((key) => {
    try { const provider = get(key); return [{ provider_key: key, name: provider.name, mode: provider.mode, automatic_renewal_available: provider.recurring && encryptionConfigured() }]; }
    catch { return []; }
  });
}
// Providers whose keys are set but refused because they are test keys in production.
const refusedTestKeys = () => keys().filter((key) => {
  if (!catalog[key].configured()) return false;
  try { get(key); return false; } catch (error) { return error.code === 'PAYMENT_PROVIDER_TEST_MODE_FORBIDDEN'; }
});
async function platformCatalog(options = {}) {
  const rows = await require('../../models').BillingPaymentProvider.findAll(options);
  return keys().map((key) => {
    const row = rows.find((entry) => entry.provider_key === key);
    let mode = null, configuration = catalog[key].configured() ? 'configured' : 'missing';
    if (configuration === 'configured') { try { mode = get(key).mode; } catch (error) { configuration = error.code === 'PAYMENT_PROVIDER_TEST_MODE_FORBIDDEN' ? 'test_mode_blocked' : 'invalid'; mode = configuration === 'test_mode_blocked' ? 'test' : null; } }
    return { provider_key: key, name: catalog[key].name, enabled: Boolean(row?.enabled), configuration, mode, automatic_renewal_supported: catalog[key].recurring, updated_at: row?.updated_at || null };
  });
}
module.exports = { get, keys, baseUrl, testModeAllowed, refusedTestKeys, available, platformCatalog, requireCheckoutProvider, encryptionKey, encryptionConfigured, encrypt, decrypt, equalHex };
