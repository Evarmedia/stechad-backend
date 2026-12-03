const crypto = require('node:crypto');
const d = require('./domain');
function encryptionKey() {
  const key = Buffer.from(process.env.BILLING_PAYMENT_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw d.fail(503, 'BILLING_ENCRYPTION_UNAVAILABLE', 'Automatic payment storage is not configured');
  return key;
}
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
function configured() { return /^sk_(test|live)_[a-zA-Z0-9]+$/.test(process.env.PAYSTACK_SECRET_KEY || ''); }
function paystack() {
  if (!configured()) throw d.fail(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'Paystack is not configured');
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const mode = secret.startsWith('sk_test_') ? 'test' : 'live';
  if (process.env.PAYSTACK_PUBLIC_KEY && !process.env.PAYSTACK_PUBLIC_KEY.startsWith(`pk_${mode}_`)) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
  let base = 'https://api.paystack.co';
  if (process.env.PAYSTACK_API_BASE_URL) {
    const url = new URL(process.env.PAYSTACK_API_BASE_URL);
    if (process.env.NODE_ENV !== 'test' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) throw d.fail(503, 'PAYMENT_PROVIDER_CONFIGURATION_INVALID');
    base = url.origin;
  }
  async function request(path, body) {
    let response;
    try { response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(process.env.NODE_ENV === 'test' ? Number(process.env.PAYSTACK_TEST_TIMEOUT_MS || 3000) : 8000), redirect: 'error' }); }
    catch { throw Object.assign(d.fail(502, 'PAYMENT_PROVIDER_UNAVAILABLE', 'Payment result is not confirmed; check the payment before retrying'), { uncertain: Boolean(body) }); }
    let payload;
    try {
      // Paystack transaction IDs can exceed JavaScript's safe integer range.
      const raw = await response.text();
      payload = JSON.parse(raw.replace(/("id"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"'));
    } catch { throw Object.assign(d.fail(502, 'PAYMENT_PROVIDER_INVALID_RESPONSE'), { uncertain: Boolean(body) }); }
    if (!response.ok || !payload.status || !payload.data) throw Object.assign(d.fail(502, 'PAYMENT_PROVIDER_REJECTED', 'The payment provider could not complete this request'), { uncertain: response.status >= 500 || response.status === 429 });
    return payload.data;
  }
  return {
    key: 'paystack', mode,
    initialize: values => request('/transaction/initialize', { email: values.email, amount: String(values.amount), currency: values.currency, reference: values.reference, callback_url: values.callbackUrl, metadata: values.metadata }),
    verify: reference => request(`/transaction/verify/${encodeURIComponent(reference)}`),
    charge: values => request('/transaction/charge_authorization', { email: values.email, amount: String(values.amount), currency: values.currency, reference: values.reference, authorization_code: values.authorizationCode, metadata: values.metadata }),
  };
}
// Register additional processors here; each implements initialize/verify/charge.
const factories = Object.freeze({ paystack });
function get(key) { if (!Object.hasOwn(factories, key)) throw d.fail(400, 'PAYMENT_PROVIDER_UNSUPPORTED'); return factories[key](); }
function available() { return configured() ? [{ provider_key: 'paystack', name: 'Paystack', mode: paystack().mode, automatic_renewal_available: Buffer.from(process.env.BILLING_PAYMENT_ENCRYPTION_KEY || '', 'base64').length === 32 }] : []; }
function validSignature(raw, headers) {
  if (!Buffer.isBuffer(raw)) return false;
  const modern = headers['paystack-signature'];
  const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
  const equal = (expected, actual) => typeof actual === 'string' && /^[a-f0-9]{128}$/.test(actual) && crypto.timingSafeEqual(expected, Buffer.from(actual, 'hex'));
  if (modern || signingSecret) {
    if (!signingSecret?.startsWith('whsec_') || typeof modern !== 'string') return false;
    const parts = modern.split(',').map(part => part.trim());
    const stamps = parts.filter(part => part.startsWith('t='));
    if (stamps.length !== 1 || !/^t=\d+$/.test(stamps[0])) return false;
    const stamp = stamps[0].slice(2);
    if (Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return false;
    const expected = crypto.createHmac('sha512', signingSecret).update(`${stamp}.`).update(raw).digest();
    return parts.filter(part => part.startsWith('v1=')).some(part => { const index = part.indexOf(':'); return index > 3 && equal(expected, part.slice(index + 1)); });
  }
  if (!configured()) return false;
  return equal(crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest(), headers['x-paystack-signature']);
}
module.exports = { get, available, encryptionKey, encrypt, decrypt, validSignature };
