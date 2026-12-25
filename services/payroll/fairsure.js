// FairsurePay's wallet API (docs/payroll.md, "Fairsure facts"). Slice 1 reads the bank list and looks up
// account names; nothing here moves money yet.
//
// Wallet keys carry no test/live marker, so the host is the guard: production only ever talks to the live
// host and everything else only to the sandbox. No setting changes that; a loopback fixture is accepted
// under NODE_ENV=test alone.
const http = require('node:http');
const https = require('node:https');
const { fail } = require('../billing/domain');
const { baseUrl } = require('../billing/providers');

const HOSTS = Object.freeze({ live: 'https://wallet.fairsurepay.com', sandbox: 'https://staging-wallet.fairsurepay.com' });
const DOCS_KEY = 'fairsurepaymentlimited2026'; // printed in Fairsure's public docs, shared by everyone
const CONNECT_MS = 10000;
const TOTAL_MS = 20000;
const DAY = 86400000;

const environment = () => (process.env.NODE_ENV === 'production' ? 'live' : 'sandbox');
const host = () => baseUrl('FAIRSURE_WALLET_API_BASE_URL', HOSTS[environment()]);
function apiKey() {
  const key = (process.env.FAIRSURE_WALLET_API_KEY || '').trim();
  return environment() === 'live' && key === DOCS_KEY ? '' : key;
}
const configured = () => Boolean(apiKey());
const unavailable = () => fail(502, 'PAYROLL_PROVIDER_UNAVAILABLE', "We couldn't reach the bank service. Try again in a minute.");

// node:https rather than fetch: only it takes a per-request connect timeout, and Node's default of 250 ms
// per address fails on slow links. Redirects are not followed, so the key never leaves the host above.
// Errors never carry Fairsure's answer, which can hold personal details.
async function request(path, body) {
  const key = apiKey();
  if (!key) throw unavailable();
  const url = new URL(path, host());
  const data = body && JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const call = (url.protocol === 'http:' ? http : https).request(url, {
      method: data ? 'POST' : 'GET',
      headers: { Accept: 'application/json', 'X-Api-Key': key, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      autoSelectFamilyAttemptTimeout: CONNECT_MS, signal: AbortSignal.timeout(TOTAL_MS),
    }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('error', reject)
        .on('end', () => { try { resolve({ status: response.statusCode, payload: JSON.parse(text) }); } catch (error) { reject(error); } });
    });
    call.on('error', reject).end(data);
  }).catch(() => { throw unavailable(); });
}

let bankList = null;
async function banks() {
  if (bankList && bankList.until > Date.now()) return bankList.banks;
  const { status, payload } = await request('/api/v1/banks');
  const found = status === 200 && Array.isArray(payload?.data) ? payload.data.filter((bank) => bank?.active !== false && bank?.code && bank?.name) : [];
  if (!found.length) throw unavailable();
  bankList = { until: Date.now() + DAY, banks: found.map(({ code, name }) => ({ code: String(code), name: String(name).trim() })).sort((a, b) => a.name.localeCompare(b.name)) };
  return bankList.banks;
}
// The name the bank holds for this account.
async function nameEnquiry({ bankCode, accountNumber }) {
  const { status, payload } = await request('/api/v1/payouts/name-enquiry', { accountNumber, bankCode });
  const name = payload?.data?.accountName;
  if (status === 200 && payload.data?.valid !== false && typeof name === 'string' && name.trim()) return name.trim().slice(0, 200);
  // Anything else (a refused key, a limit, their outage) says nothing about the account.
  if ([200, 400, 404, 422].includes(status)) throw fail(422, 'PAYROLL_ACCOUNT_NOT_FOUND', "We couldn't find that account. Check the bank and the account number.");
  throw unavailable();
}

module.exports = { HOSTS, environment, host, configured, banks, nameEnquiry };
