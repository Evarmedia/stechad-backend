#!/usr/bin/env node
// Real local API, Vite and Chrome. Only the demo launcher's external transports
// are disabled; sessions, product policy, PostgreSQL and MFA remain live.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { randomBytes, createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const backend = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const frontend = process.env.PHASE4_FRONTEND_ROOT && path.resolve(process.env.PHASE4_FRONTEND_ROOT);
const databaseUrl = process.env.PRODUCT_TEST_DATABASE_URL;
assert.ok(frontend, 'PHASE4_FRONTEND_ROOT must identify the local frontend checkout');
assert.ok(databaseUrl, 'PRODUCT_TEST_DATABASE_URL must explicitly identify a disposable local database');
const require = createRequire(path.join(backend, 'package.json'));
const execute = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const directory = await mkdtemp(path.join(tmpdir(), 'stechad-billing-browser-'));
const configPath = path.join(directory, 'demo.json');
const evidence = process.env.PHASE4_EVIDENCE_DIR
  ? path.resolve(process.env.PHASE4_EVIDENCE_DIR)
  : await mkdtemp(path.join(tmpdir(), 'stechad-billing-browser-evidence-'));
await mkdir(evidence, { recursive: true });
const launcher = path.join(backend, 'scripts/local-product-demo.js');
const requests = [], exceptions = [], checks = [], processes = [], clients = [];
const secrets = new Set();
let prepared = false, browser, debuggerOrigin, config, providerServer;
const providerTransactions = new Map();
const paymentConfig = process.env.PHASE4_PAYMENT_CONFIG || path.join(directory, "payments.json");
const realProvider = Boolean(process.env.PHASE4_PAYMENT_CONFIG);
function sanitize(value) {
  let text = String(value);
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text.replace(/Demo password:.*$/gm, 'Demo password: [redacted]');
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function requestedPort(value) {
  if (value === undefined) return 0;
  assert.match(value, /^\d{1,5}$/);
  assert.ok(Number(value) <= 65535, 'Port must be in range');
  return Number(value);
}
const apiPort = requestedPort(process.env.PHASE4_API_PORT) || await unusedPort();
const webPort = requestedPort(process.env.PHASE4_WEB_PORT) || await unusedPort();
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const origin = `http://127.0.0.1:${webPort}`;

async function demo(args) {
  return execute(process.execPath, [launcher, ...args], {
    cwd: directory, env: { PATH: process.env.PATH }, timeout: 90000,
  });
}
async function start(command, args, options, ready) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  processes.push(child);
  let output = '', spawnError;
  child.once('error', error => { spawnError = error; });
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const report = () => sanitize(output);
  for (let attempt = 0; attempt < 600; attempt++) {
    if (spawnError) throw spawnError;
    if (output.includes(ready)) return child;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Local process failed: ${report()}`);
    await delay(50);
  }
  throw new Error(`Local process readiness timed out: ${report()}`);
}
class Client {
  constructor(ws, label) {
    this.ws = ws; this.label = label; this.pending = new Map(); this.sequence = 0;
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id); clearTimeout(pending.timeout);
          if (message.error) pending.reject(new Error(message.error.message));
          else pending.resolve(message.result);
        }
      }
      if (message.method === 'Runtime.exceptionThrown') exceptions.push({
        page: label, text: message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text,
      });
      if (message.method === 'Network.requestWillBeSent' && message.params.request.url.startsWith(`${apiOrigin}/api/`)) {
        const request = message.params.request;
        // Record only the presence of a tenant header, never credentials.
        requests.push({ page: label, url: request.url, tenantHeader: Object.keys(request.headers).some(key => key.toLowerCase() === 'x-organization-id') });
      }
    });
    ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(new Error(`${label} debugger closed`)); }
      this.pending.clear();
    });
  }
  send(method, params = {}) {
    const id = ++this.sequence;
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.label} debugger timed out: ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timeout });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return result;
  }
  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result?.value;
  }
  async wait(expression) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await this.evaluate(expression)) return;
      await delay(50);
    }
    throw new Error(`${this.label} timed out: ${expression}\n${await this.evaluate('document.body.innerText')}`);
  }
  text(value) { return this.wait(`document.body.innerText.includes(${JSON.stringify(value)})`); }
  async click(text) {
    // A submit button can share its label with an earlier navigation link.
    const control = `(()=>{const root=document.querySelector('[role="alertdialog"]')||document;return [...root.querySelectorAll('button'),...root.querySelectorAll('a')].find(el=>!el.disabled&&el.textContent.trim()===${JSON.stringify(text)})})()`;
    await this.wait(`!!(${control})`);
    await this.evaluate(`(()=>{const control=${control};control.focus();control.click();})()`);
  }
  async fillSelector(selector, value) {
    await this.wait(`!!document.querySelector(${JSON.stringify(selector)})`);
    await this.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`);
  }
  fill(id, value) { return this.fillSelector(`#${id}`, value); }
  async choose(id, text) {
    await this.wait(`!![...document.getElementById(${JSON.stringify(id)})?.options||[]].find(option=>option.textContent===${JSON.stringify(text)})`);
    const value = await this.evaluate(`[...document.getElementById(${JSON.stringify(id)}).options].find(option=>option.textContent===${JSON.stringify(text)}).value`);
    await this.fill(id, value);
  }
  async navigate(url) {
    await this.send('Page.navigate', { url });
    await this.wait(`document.readyState==='complete'`);
  }
  async screenshot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    await writeFile(path.join(evidence, name), Buffer.from(result.data, 'base64'));
  }
  async api(endpoint, { method = 'GET', body, organization = true } = {}) {
    // Observe the same public HTTP boundary using this browser's real session.
    return this.evaluate(`(async()=>{const response=await fetch(${JSON.stringify(`${apiOrigin}/api${endpoint}`)},{method:${JSON.stringify(method)},headers:{'Content-Type':'application/json',Authorization:'Bearer '+localStorage.getItem('stechad_token'),...${JSON.stringify(organization ? { 'X-Organization-Id': config.organizationId } : {})}},${body === undefined ? '' : `body:JSON.stringify(${JSON.stringify(body)}),`} });return {httpStatus:response.status,payload:await response.json()};})()`);
  }
}
async function connect(url, label) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const client = new Client(socket, label); clients.push(client); return client;
}
async function open(label, url) {
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const targets = await (await fetch(`${debuggerOrigin}/json/list`)).json();
  const client = await connect(targets.find(target => target.id === targetId).webSocketDebuggerUrl, label);
  await client.send('Runtime.enable'); await client.send('Page.enable'); await client.send('Network.enable');
  await client.navigate(url); return client;
}
async function signIn(client, email) {
  await client.text('Login to STECHAD');
  await client.fillSelector('input[name="email"]', email);
  await client.fillSelector('input[name="password"]', config.password);
  await client.click('Login'); await client.text('Organization billing');
}
async function summary(owner) {
  const response = await owner.api(`/organizations/${config.organizationId}/billing`);
  assert.equal(response.httpStatus, 200); return response.payload.data;
}
async function selectPaid(owner) {
  const data = await summary(owner), plan = data.plans.find(row => row.plan_key === 'local_test_professional');
  await owner.fill('billing-plan', plan.plan_id); await owner.fill('billing-seats', '5');
  await owner.click('Review plan and price'); await owner.text('Confirm Local test HR Professional');
}
let failure;
try {
  await demo(['--prepare', '--database-url', databaseUrl, '--config', configPath]); prepared = true;
  config = JSON.parse(await readFile(configPath, 'utf8'));
  if (realProvider) {
    // Paystack rejects the reserved .test TLD; example.com is reserved too.
    const fixtureDb = new (require('sequelize').Sequelize)(databaseUrl, { logging: false });
    try {
      config.accounts.owner.email = 'billing-fixture@example.com';
      await fixtureDb.query(`UPDATE "${config.schema}".users SET email=:email WHERE user_id=:user`, { replacements: { email: config.accounts.owner.email, user: config.accounts.owner.user_id } });
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    } finally { await fixtureDb.close(); }
  }
  for (const key of ['password', 'jwtSecret', 'refreshSecret', 'mfaKey']) secrets.add(config[key]);
  if (!realProvider) {
    providerServer = httpServer(async (req, res) => {
      let body = ''; for await (const chunk of req) body += chunk;
      const input = body ? JSON.parse(body) : {};
      let data;
      if (req.url === '/transaction/initialize') {
        providerTransactions.set(input.reference, { id: String(providerTransactions.size + 1), domain: 'test', status: 'pending', reference: input.reference, amount: Number(input.amount), currency: input.currency, customer: { email: input.email }, metadata: input.metadata, authorization: { reusable: true, authorization_code: 'AUTH_disposable_browser' } });
        data = { reference: input.reference, authorization_url: `https://checkout.paystack.com/${input.reference}` };
      } else data = providerTransactions.get(req.url.split('/').at(-1));
      res.writeHead(data ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: Boolean(data), data }));
    });
    await new Promise(resolve => providerServer.listen(0, '127.0.0.1', resolve));
    await writeFile(paymentConfig, JSON.stringify({ PAYSTACK_SECRET_KEY: 'sk_test_disposablebrowser', PAYSTACK_PUBLIC_KEY: 'pk_test_disposablebrowser', BILLING_PAYMENT_ENCRYPTION_KEY: randomBytes(32).toString('base64'), PAYSTACK_API_BASE_URL: `http://127.0.0.1:${providerServer.address().port}` }), { mode: 0o600 });
  }
  const paymentValues = JSON.parse(await readFile(paymentConfig, 'utf8')); Object.values(paymentValues).forEach(value => secrets.add(value));
  await start(process.execPath, [launcher, '--serve', '--config', configPath, '--payment-config', paymentConfig, '--port', String(apiPort), '--frontend-port', String(webPort)], { cwd: directory, env: { PATH: process.env.PATH } }, 'Local demo API ready:');
  await start(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], { cwd: frontend, env: { PATH: process.env.PATH, VITE_BACKEND_URL: `${apiOrigin}/api` } }, `${origin}/`);
  const profile = path.join(directory, 'chrome');
  await start(process.env.CHROME_BIN || '/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { cwd: directory, env: { PATH: process.env.PATH } }, 'DevTools listening');
  for (let attempt = 0; attempt < 100; attempt++) {
    try { const port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; debuggerOrigin = `http://127.0.0.1:${port}`; break; } catch { await delay(50); }
  }
  const version = await (await fetch(`${debuggerOrigin}/json/version`)).json(); browser = await connect(version.webSocketDebuggerUrl, 'browser');
  const owner = await open('owner', `${origin}/organization/billing`); await signIn(owner, config.accounts.owner.email);
  await owner.text('HR is not activated.');
  assert.equal((await owner.api(`/organizations/${config.organizationId}/products/hr/activate`, { method: 'POST', body: {} })).httpStatus, 200);
  await owner.click('Refresh billing'); await owner.text('5 purchased seats');
  await selectPaid(owner); await owner.click('Start 14-day trial'); await owner.text('Trial ends');
  assert.equal((await summary(owner)).subscriptions[0].status, 'trialing');
  checks.push('owner without HR assignment can activate free plan, review server quote, and explicitly start a trial');
  await owner.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await owner.evaluate('document.documentElement.scrollWidth<=window.innerWidth'), true);
  await owner.screenshot('billing-mobile.png'); await owner.send('Emulation.clearDeviceMetricsOverride');
  const db = new (require('sequelize').Sequelize)(databaseUrl, { logging: false });
  try { await db.query(`UPDATE "${config.schema}".billing_subscriptions SET trial_end=now()-interval '1 second' WHERE organization_id=:organization`, { replacements: { organization: config.organizationId } }); } finally { await db.close(); }
  await owner.click('Refresh billing'); await owner.text('HR access is unavailable. Your records are retained; you can manage billing here.');
  assert.equal((await owner.api('/staff/profile')).httpStatus, 403);
  await owner.screenshot('billing-expired-trial.png');
  checks.push('390px billing layout and expired trial retain billing while HR HTTP is denied');
  await selectPaid(owner); await owner.click('Continue to payment'); await owner.text('Checkout is pending.');
  let data = await summary(owner); const payment = data.payments[0]; assert.equal(data.subscriptions[0].can_access, false);
  assert.equal(data.invoices[0].amount_minor, 120000);
  if (realProvider) {
    const response = await owner.api(`/organizations/${config.organizationId}/billing/payments/${payment.reference}/verify`, { method: 'POST', body: {} });
    assert.equal(response.httpStatus, 200); assert.ok(['pending', 'failed'].includes(response.payload.data.status));
    assert.equal((await summary(owner)).subscriptions[0].can_access, false);
    checks.push('real Paystack test credentials initialize hosted checkout and verify unpaid transaction without granting access');
  } else {
    const transaction = providerTransactions.get(payment.reference); transaction.status = 'success';
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: payment.reference } });
    const headers = { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', paymentValues.PAYSTACK_SECRET_KEY).update(raw).digest('hex') };
    assert.equal((await fetch(`${apiOrigin}/api/billing/webhooks/paystack`, { method: 'POST', headers, body: raw })).status, 200);
    assert.equal((await fetch(`${apiOrigin}/api/billing/webhooks/paystack`, { method: 'POST', headers, body: raw })).status, 200);
    await owner.click('Check this payment'); await owner.text('Payment confirmed.');
    data = await summary(owner); assert.equal(data.subscriptions[0].can_access, true); assert.equal(data.subscriptions[0].auto_renew, false);
    assert.equal(data.invoices[0].status, 'paid'); assert.equal(data.history.filter(row => row.action === 'payment.settled').length, 1);
    await owner.screenshot('billing-paid.png');
    checks.push('hosted checkout leaves trial expired until signed verified settlement; duplicate webhook grants one paid term; no implicit renewal consent');
    await selectPaid(owner); await owner.click('Schedule change at renewal'); await owner.text('Scheduled:');
    await owner.click('Remove scheduled change'); await owner.wait("!document.body.innerText.includes('Scheduled:')");
    await owner.click('Cancel at period end'); await owner.text('Cancellation is scheduled');
    await owner.click('Keep subscription'); await owner.wait("!document.body.innerText.includes('Cancellation is scheduled')");
    checks.push('customer schedules and clears renewal changes and period-end cancellation through real HTTP');
  }
  const operator = await open('operator', `${origin}/platform-admin.html?view=billing`); await operator.text('Platform sign-in');
  await operator.fill('platform-email', config.accounts.platform.email); await operator.fill('platform-password', config.password); await operator.click('Sign in'); await operator.text('Set up platform MFA');
  await operator.click('Set up authenticator'); await operator.wait("!!document.getElementById('mfa-secret')");
  const secret = await operator.evaluate("document.getElementById('mfa-secret').value"); secrets.add(secret);
  await operator.fill('mfa-code', require(path.join(backend, 'test/support/platformAuthenticator.js'))(secret));
  await operator.click('Confirm authenticator'); await operator.text('Save recovery codes'); await operator.click('I have saved my recovery codes');
  await operator.click('Billing'); await operator.text('Platform billing');
  await operator.click('Publish a new plan'); await operator.fill('plan-plan_key', 'browser_test'); await operator.fill('plan-name', 'Disposable browser plan');
  await operator.fill('plan-base_amount_minor', '150000'); await operator.fill('action-reason', 'Disposable browser billing verification');
  await operator.click('Publish plan version'); await operator.text('Plan version published.'); await operator.text('Disposable browser plan · version 1');
  await operator.fill('billing-organization', config.organizationId); await operator.click('Load billing'); await operator.text('Suspend subscription');
  await operator.click('Suspend subscription'); await operator.click('Confirm subscription status'); await operator.text('Enter a reason for the audit log.');
  await operator.fill('action-reason', 'Suspend disposable browser fixture'); await operator.click('Confirm subscription status'); await operator.text('Subscription status updated.');
  await owner.click('Refresh billing'); await owner.text('HR access is unavailable.');
  await operator.click('Load billing'); await operator.click('Resume subscription'); await operator.fill('action-reason', 'Explicit resume of disposable browser fixture'); await operator.click('Confirm subscription status'); await operator.text('Subscription status updated.');
  await operator.screenshot('platform-billing.png');
  checks.push('zero-membership platform operator uses real TOTP, publishes immutable plan and suspends/resumes subscription with audit reasons');
  assert.ok(requests.filter(item => item.page === 'operator' && item.url.includes('/api/platform/')).every(item => !item.tenantHeader));
  assert.ok(requests.filter(item => item.page === 'owner').every(item => /\/api\/(?:auth|organizations|staff)(?:\/|$)/.test(item.url)), 'billing mounts no HR providers');
  assert.deepEqual(exceptions, []);
} catch (error) { failure = error; }
finally {
  for (const client of clients) client.ws.close();
  for (const child of processes.reverse()) {
    if (!child.pid) continue;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(10000)]);
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); }
    }
  }
  if (providerServer) { providerServer.closeAllConnections(); await new Promise(resolve => providerServer.close(resolve)); }
  let cleanupSucceeded = !prepared;
  if (prepared) {
    try { await demo(['--remove', '--config', configPath]); cleanupSucceeded = true; }
    catch (error) {
      const originalFailure = failure ? `${failure.message}\n` : '';
      failure = new Error(`${originalFailure}Demo cleanup failed; retained config ${configPath}: ${error.message}`);
    }
  }
  if (cleanupSucceeded) await rm(directory, { recursive: true, force: true });
}
const result = { passed: !failure, realProvider, backend, frontend, apiOrigin, frontendOrigin: origin, checks, requestCount: requests.length, processesStopped: processes.every(child => !child.pid || child.exitCode !== null || child.signalCode !== null), ...(failure ? { error: sanitize(failure.message) } : {}) };
await writeFile(path.join(evidence, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ ...result, evidence }, null, 2));
if (failure) process.exitCode = 1;
