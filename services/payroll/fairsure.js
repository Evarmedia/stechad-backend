// FairsurePay's wallet API (docs/payroll.md, "Fairsure facts"): banks, account names, organizations' wallets, and
// transfers from them. Only `payout` moves money. There is no bulk call: Fairsure's debits STECHAD's own wallet.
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
const totalMs = () => (process.env.NODE_ENV === 'test' && Number(process.env.FAIRSURE_TEST_TIMEOUT_MS)) || TOTAL_MS;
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
async function request(path, body, method = body ? 'POST' : 'GET') {
  const key = apiKey();
  if (!key) throw unavailable();
  const url = new URL(path, host());
  const data = body && JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const call = (url.protocol === 'http:' ? http : https).request(url, {
      method, headers: { Accept: 'application/json', 'X-Api-Key': key, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      autoSelectFamilyAttemptTimeout: CONNECT_MS, signal: AbortSignal.timeout(totalMs()),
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

// Naira to whole kobo; null when it isn't an amount.
function toMinor(naira) {
  const value = Math.round(Number(naira ?? NaN) * 100);
  return Number.isSafeInteger(value) ? value : null;
}
const SUB_USERS = '/api/v1/wallet/sub-users';
const statement = (path, ref, query = '') => `/api/v1/wallet/${path}?externalUserRef=${encodeURIComponent(ref)}${query}`;
// What we keep about a wallet. Fairsure's answers also hold the director's BVN, NIN and contacts, which stop
// here. Only its answer to opening a wallet has the tier and `isSpendRestricted`; reading one back has its status.
function walletFacts(data, ref) {
  if (!data?.walletId || !data.accountNumber || (data.externalUserRef && data.externalUserRef !== ref)) throw unavailable();
  return {
    provider_wallet_id: String(data.walletId), account_number: String(data.accountNumber), bank_name: data.bankName ? String(data.bankName).slice(0, 160) : null,
    ...(data.kycTier ? { tier: String(data.kycTier).slice(0, 30) } : {}), spend_restricted: data.isSpendRestricted === true || (Boolean(data.status) && data.status !== 'ACTIVE'),
  };
}
// Fairsure's reason can repeat the details it refused, so only the names of the fields it mentions are passed on.
const REFUSED_FIELDS = [['BVN', /bvn/i], ['NIN', /\bnin\b|\bNIN\b|\bnin[A-Z]/], ['date of birth', /\bdob\b|birth/i], ['phone number', /phone/i], ['email address', /e-?mail/i], ['first name', /first ?name/i], ['last name', /last ?name|surname/i], ['legal name', /business ?name/i]];
function refused(payload) {
  const said = JSON.stringify([payload?.message, payload?.errors, payload?.error]);
  const fields = REFUSED_FIELDS.filter(([, pattern]) => pattern.test(said)).map(([name]) => name);
  return fail(422, 'PAYROLL_WALLET_REFUSED', fields.length ? `FairsurePay refused these details. Check the ${fields.join(', ')}.` : "FairsurePay refused these details and didn't say which. Check them all, or ask FairsurePay.");
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Opens a wallet under our reference. Null means Fairsure already knows the reference: read it with findWallet.
// PAYROLL_WALLET_REFUSED is a clear no; PAYROLL_PROVIDER_UNAVAILABLE means the outcome is unknown.
async function createWallet({ ref, company, firstName, lastName, email, phone, dateOfBirth, bvn, nin }) {
  const [year, month, day] = dateOfBirth.split('-');
  const { status, payload } = await request(SUB_USERS, { firstName, lastName, emailAddress: email, phoneNumber: phone, bvn, nin, dob: `${day}-${MONTHS[month - 1]}-${year}`, externalUserRef: ref, businessName: company, customerType: 'CORPORATE' });
  if (status === 200 || status === 201) return walletFacts(payload?.data, ref);
  if (status === 409) return null;
  if (status === 400 || status === 422) throw refused(payload);
  throw unavailable();
}
// The wallet under our reference, or null when Fairsure has none. Given the `director` { bvn, nin } it should be
// for, it is only returned when Fairsure holds the same two numbers: one opened late, for details that were
// rejected since, must not be taken for this one. No full numbers in the answer is no answer, not a match.
async function findWallet(ref, director) {
  const { status, payload } = await request(`${SUB_USERS}/${encodeURIComponent(ref)}`);
  if (status === 404) return null;
  if (status !== 200) throw unavailable();
  const facts = walletFacts(payload?.data, ref);
  if (director) {
    const [bvn, nin] = [payload.data.bvn, payload.data.nin].map(String);
    if (![bvn, nin].every((number) => /^\d{11}$/.test(number))) throw unavailable();
    if (bvn !== director.bvn || nin !== director.nin) throw fail(409, 'PAYROLL_WALLET_MISMATCH', `FairsurePay already has a wallet for this organization (${ref}) with a different BVN or NIN, so nothing was approved. Ask the organization who its director is. If these details are right, have FairsurePay remove that wallet, then approve again. If not, reject this application so they can correct it.`);
  }
  return facts;
}
// ACTIVE or SUSPENDED. Resolves only when Fairsure answers with the status we asked for.
async function setWalletStatus(ref, status) {
  const answer = await request(`${SUB_USERS}/${encodeURIComponent(ref)}/status`, { status, reason: 'Changed by STECHAD' }, 'PATCH');
  if (answer.status !== 200 || answer.payload?.data?.status !== status) throw unavailable();
}
async function balance(ref) {
  const { status, payload } = await request(statement('balance', ref));
  const amount = toMinor(payload?.data?.balance);
  // Without a usable reference Fairsure answers with STECHAD's own main wallet, which is nobody's balance here.
  if (status !== 200 || amount === null || payload.data.walletType === 'MERCHANT_MAIN') throw unavailable();
  return amount;
}
const TYPES = { FUNDING: 'deposit', PAYOUT: 'payment' };
const STATUSES = { SUCCESS: 'successful', FAILED: 'failed' };
// Fairsure's times carry no zone and are Lagos time.
const lagosTime = (value) => { const at = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${String(value).replace(/(\.\d{3})\d+$/, '$1')}+01:00`); return Number.isNaN(+at) ? null : at; };
function transactionView(row) {
  const amount = toMinor(row.amount), before = toMinor(row.balanceBefore), after = toMinor(row.balanceAfter);
  const type = TYPES[row.type] || 'other', status = STATUSES[row.status] || 'pending';
  // The charge on a deposit isn't in its fee; it only shows in the balance.
  const charge = type === 'deposit' && status === 'successful' && before !== null && after !== null ? Math.max(0, amount - (after - before)) : toMinor(row.fee ?? 0);
  return { id: String(row.transactionId), type, status, amount_minor: amount, charge_minor: charge, balance_after_minor: after, narration: row.narration ? String(row.narration).slice(0, 200) : null, created_at: lagosTime(row.createdAt) };
}
async function transactions(ref, { page, limit }) {
  const { status, payload } = await request(statement('transactions', ref, `&page=${page - 1}&size=${limit}`));
  const rows = payload?.data?.transactions;
  // As with the balance: never show one organization another wallet's money.
  if (status !== 200 || !Array.isArray(rows) || rows.some((row) => typeof row !== 'object' || !row || ('externalUserRef' in row && row.externalUserRef !== ref))) throw unavailable();
  return { transactions: rows.map(transactionView), total: Number(payload.data.totalCount) || 0 };
}


// ---- Transfers ----
// What Fairsure's record of a transfer says. Only these statuses end one; anything else is still moving.
const OUTCOMES = { SUCCESS: 'succeeded', FAILED: 'failed', REVERSED: 'failed' };
function payoutFacts(data, reference) {
  if (!data || typeof data !== 'object' || (data.reference ?? data.merchantReference ?? reference) !== reference) throw unavailable();
  return {
    status: OUTCOMES[data.status] || 'pending', amount_minor: toMinor(data.amount), fee_minor: data.fee == null ? null : toMinor(data.fee), wallet_ref: data.externalUserRef ?? null, wallet_type: data.walletType ?? null,
    transaction_id: data.transactionId ? String(data.transactionId).slice(0, 100) : null, said: data.gatewayResponse ? String(data.gatewayResponse) : null,
  };
}
// The refusals we know, in Fairsure's own sentences. `account` and `amount` are about one payment, the others about the
// whole wallet. Any other words are `unknown`: people look before anything is decided.
const REFUSALS = [
  ['wallet_restricted', 403, /^Wallet is spend-restricted: Balance of .+ exceeds .+ limit of /], ['wallet_suspended', 400, /^Sub-user '[^']*' is (SUSPENDED|TERMINATED)\./],
  ['wallet_short', 422, /^Insufficient balance in wallet /], ['amount', 422, /^Single payout amount \S+ exceeds maximum permitted limit of /],
  ['account', 400, /^Validation failed: (recipientAccountNumber recipientAccountNumber must be 10 digits|recipientBankCode recipientBankCode is required)$/],
];
const refusalOf = (status, payload) => REFUSALS.find(([, code, sentence]) => code === status && sentence.test(payload?.message))?.[0] ?? 'unknown';
// Sends money. → { record }, { refused: why }, or { repeated: true } when Fairsure already has the reference.
// PAYROLL_PROVIDER_UNAVAILABLE means the money may have moved: look the reference up, never make a new one.
async function payout({ externalUserRef, reference, amountMinor, bank, narration }) {
  // Without the organization's reference Fairsure would take the money from STECHAD's own wallet.
  if (typeof externalUserRef !== 'string' || !externalUserRef.trim()) throw new Error('A payout needs externalUserRef');
  if (!reference || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('A payout needs a reference and whole kobo');
  // Dividing whole kobo by 100 gives the closest number to the exact naira, which JSON writes back digit for digit.
  const { status, payload } = await request('/api/v1/payouts/single', { recipientAccountNumber: bank.account_number, recipientBankCode: bank.bank_code, amount: amountMinor / 100, merchantReference: reference, narration, externalUserRef });
  if (status === 200 || status === 201) return { record: payoutFacts(payload?.data, reference) };
  if (status === 409) return { repeated: true };
  if (status < 400 || status >= 500 || [408, 425, 429].includes(status)) throw unavailable();
  return { refused: refusalOf(status, payload) };
}
// Fairsure's record under our reference, or null when it has none.
async function findPayout(reference) {
  const { status, payload } = await request(`/api/v1/payouts/${encodeURIComponent(reference)}`);
  if (status === 404) return null;
  if (status !== 200) throw unavailable();
  return payoutFacts(payload?.data, reference);
}

module.exports = { environment, host, configured, banks, nameEnquiry, createWallet, findWallet, setWalletStatus, balance, transactions, payout, findPayout };
