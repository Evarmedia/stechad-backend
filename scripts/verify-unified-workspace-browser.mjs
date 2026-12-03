#!/usr/bin/env node
// Real local API, Vite and Chrome. Only the demo launcher's external transports
// are disabled; sessions, product policy, PostgreSQL and MFA remain live.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const backend = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const frontend = process.env.PHASE5_FRONTEND_ROOT && path.resolve(process.env.PHASE5_FRONTEND_ROOT);
const databaseUrl = process.env.PRODUCT_TEST_DATABASE_URL;
const frontendMode = process.env.WORKSPACE_FRONTEND_MODE || 'development';
assert.ok(['development', 'production'].includes(frontendMode), 'WORKSPACE_FRONTEND_MODE must be development or production');
assert.ok(frontend, 'PHASE5_FRONTEND_ROOT must identify the local frontend checkout');
assert.ok(databaseUrl, 'PRODUCT_TEST_DATABASE_URL must explicitly identify a disposable local database');
const require = createRequire(path.join(backend, 'package.json'));
const execute = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const directory = await mkdtemp(path.join(tmpdir(), 'stechad-workspace-browser-'));
const configPath = path.join(directory, 'demo.json');
const evidence = process.env.PHASE5_EVIDENCE_DIR
  ? path.resolve(process.env.PHASE5_EVIDENCE_DIR)
  : await mkdtemp(path.join(tmpdir(), 'stechad-workspace-browser-evidence-'));
await mkdir(evidence, { recursive: true });
const launcher = path.join(backend, 'scripts/local-product-demo.js');
const requests = [], exceptions = [], consoleErrors = [], denials = [], checks = [], processes = [], clients = [];
const secrets = new Set();
let prepared = false, browser, debuggerOrigin, config;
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
const apiPort = requestedPort(process.env.PHASE5_API_PORT) || await unusedPort();
const webPort = requestedPort(process.env.PHASE5_WEB_PORT) || await unusedPort();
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
      if (message.method === 'Network.responseReceived' && message.params.response.url.startsWith(apiOrigin + '/api/') && message.params.response.status >= 400) denials.push({ page: label, url: message.params.response.url, status: message.params.response.status });
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') consoleErrors.push({ page: label, text: message.params.args.map(arg => arg.value || arg.description || '').join(' ') });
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
  async click(text, selector = "button,a") {
    // A submit button can share its label with an earlier navigation link.
    const control = `(()=>{const root=document.querySelector('[role="alertdialog"]')||document;return (${JSON.stringify(selector)}==='button,a'?[...root.querySelectorAll('button'),...root.querySelectorAll('a')]:[...root.querySelectorAll(${JSON.stringify(selector)})]).find(el=>!el.disabled&&(el.textContent.trim()===${JSON.stringify(text)}||el.getAttribute('aria-label')===${JSON.stringify(text)}))})()`;
    await this.wait(`!!(${control})`);
    await this.evaluate(`(()=>{const control=${control};control.scrollIntoView({block:'center',inline:'center',behavior:'instant'});control.focus({preventScroll:true});return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));})()`);
    const point = await this.evaluate(`(()=>{const control=${control};control.scrollIntoView({block:'center',inline:'center',behavior:'instant'});control.focus({preventScroll:true});const box=control.getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2};})()`);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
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
    await this.wait(`document.readyState!=='loading'`);
  }
  async screenshot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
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
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1024, deviceScaleFactor: 1, mobile: false });
  await client.navigate(url); return client;
}
async function signIn(client, email) {
  await client.text('Login to STECHAD'); await client.fillSelector('input[name="email"]', email); await client.fillSelector('input[name="password"]', config.password);
  await client.click('Login');
  await client.wait("document.body.innerText.includes('Choose an organization') || document.body.innerText.includes('Your tools for Kora Studio.')");
  if (await client.evaluate("document.body.innerText.includes('Choose an organization')")) await client.click('Kora Studio');
  await client.text('Your tools for Kora Studio.');
}
let failure;
try {
  await demo(['--prepare', '--database-url', databaseUrl, '--config', configPath]); prepared = true;
  config = JSON.parse(await readFile(configPath, 'utf8'));
  for (const key of ['password', 'jwtSecret', 'refreshSecret', 'mfaKey']) secrets.add(config[key]);
  const db = new (require('sequelize').Sequelize)(databaseUrl, { logging: false });
  let thirdMembership;
  try {
    await db.query(`UPDATE "${config.schema}".organizations SET name='Kora Studio' WHERE organization_id=:id`, { replacements: { id: config.organizationId } });
    await db.query(`UPDATE "${config.schema}".users SET first_name='Samira',last_name='' WHERE user_id=:id`, { replacements: { id: config.accounts.owner.user_id } });
    const [legacy] = await db.query(`SELECT organization_id FROM "${config.schema}".organizations WHERE slug='stechad'`);
    config.secondOrganizationId = legacy[0].organization_id;
    await db.query(`INSERT INTO "${config.schema}".organization_memberships (membership_id,organization_id,user_id,membership_role,status,created_at,updated_at) VALUES (:id,:org,:user,'member','active',now(),now())`, { replacements: { id: randomUUID(), org: config.secondOrganizationId, user: config.accounts.owner.user_id } });
    const thirdUser = randomUUID(); thirdMembership = randomUUID();
    await db.query(`INSERT INTO "${config.schema}".users (user_id,email,first_name,last_name,is_verified,is_active,session_version,created_at,updated_at) VALUES (:id,'third-fixture@example.test','Third','Fixture',true,true,0,now(),now())`, { replacements: { id: thirdUser } });
    await db.query(`INSERT INTO "${config.schema}".organization_memberships (membership_id,organization_id,user_id,membership_role,status,created_at,updated_at) VALUES (:id,:org,:user,'member','active',now(),now())`, { replacements: { id: thirdMembership, org: config.organizationId, user: thirdUser } });
  } finally { await db.close(); }
  await start(process.execPath, [launcher, '--serve', '--config', configPath, '--port', String(apiPort), '--frontend-port', String(webPort)], { cwd: directory, env: { PATH: process.env.PATH } }, 'Local demo API ready:');
  if (frontendMode === 'production') {
    await execute('npm', ['run', 'build'], { cwd: frontend, env: { PATH: process.env.PATH, VITE_BACKEND_URL: `${apiOrigin}/api`, TURBO_TELEMETRY_DISABLED: '1' }, timeout: 90000 });
    await start(process.execPath, [path.join(frontend, 'scripts/preview.mjs'), '--host', '127.0.0.1', '--port', String(webPort)], { cwd: frontend, env: { PATH: process.env.PATH } }, `Preview ${origin}`);
  } else {
    await start(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], { cwd: frontend, env: { PATH: process.env.PATH, VITE_BACKEND_URL: `${apiOrigin}/api` } }, `${origin}/`);
  }
  const profile = path.join(directory, 'chrome');
  await start(process.env.CHROME_BIN || '/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { cwd: directory, env: { PATH: process.env.PATH } }, 'DevTools listening');
  for (let attempt = 0; attempt < 100; attempt++) {
    try { const port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; debuggerOrigin = `http://127.0.0.1:${port}`; break; } catch { await delay(50); }
  }
  const version = await (await fetch(`${debuggerOrigin}/json/version`)).json(); browser = await connect(version.webSocketDebuggerUrl, 'browser');
  const owner = await open('owner', `${origin}/login`); await signIn(owner, config.accounts.owner.email);
  await owner.text('Set up HR'); assert.equal(await owner.evaluate('location.pathname'), '/workspace');
  assert.ok(requests.filter(item => item.page === 'owner').every(item => /\/api\/(?:auth|organizations)(?:\/|$)/.test(item.url)));
  checks.push('global sign-in opens workspace with no HR providers or private HR requests');
  await owner.click('Set up HR'); await owner.click('Activate HR'); await owner.click('Confirm activation'); await owner.wait("!document.querySelector('[role=alertdialog]')");
  const access = await owner.api(`/organizations/${config.organizationId}/products/hr/access`); assert.equal(access.httpStatus, 200);
  const admin = access.payload.data.roles.find(row => row.role_key === 'super_admin'), staff = access.payload.data.roles.find(row => row.role_key === 'staff');
  assert.equal((await owner.api(`/organizations/${config.organizationId}/products/hr/roles/${admin.role_id}`, { method: 'PATCH', body: { name: 'HR administrator' } })).httpStatus, 200);
  for (const [membership, role] of [[config.accounts.owner.membership_id, admin.role_id], [config.accounts.member.membership_id, staff.role_id], [thirdMembership, staff.role_id]]) assert.equal((await owner.api(`/organizations/${config.organizationId}/products/hr/assignments/${membership}`, { method: 'PUT', body: { role_id: role } })).httpStatus, 200);
  await owner.navigate(`${origin}/workspace`); await owner.text('3 of 5 seats assigned'); await owner.text('HR administrator');
  await owner.evaluate('document.fonts.ready'); await owner.screenshot('workspace-desktop.png');
  if (process.env.PHASE5_VISUAL_TARGET) {
    const source = `data:image/png;base64,${(await readFile(process.env.PHASE5_VISUAL_TARGET)).toString('base64')}`;
    const rendered = `data:image/png;base64,${(await readFile(path.join(evidence, 'workspace-desktop.png'))).toString('base64')}`;
    const compare = await owner.evaluate(`(async()=>{const load=value=>new Promise((resolve,reject)=>{const image=new Image();image.onload=()=>resolve(image);image.onerror=reject;image.src=value;});const source=await load(${JSON.stringify(source)}),rendered=await load(${JSON.stringify(rendered)});const canvas=document.createElement('canvas');canvas.width=2880;canvas.height=1024;const context=canvas.getContext('2d');context.drawImage(source,0,0,1440,1024);context.drawImage(rendered,1440,0,1440,1024);const full=canvas.toDataURL('image/png');const normalized=document.createElement('canvas');normalized.width=1440;normalized.height=1024;normalized.getContext('2d').drawImage(source,0,0,1440,1024);canvas.width=1440;canvas.height=700;context.drawImage(normalized,0,300,1440,350,0,0,1440,350);context.drawImage(rendered,0,300,1440,350,0,350,1440,350);return {full,focus:canvas.toDataURL('image/png'),sourceWidth:source.naturalWidth,sourceHeight:source.naturalHeight};})()`);
    await writeFile(path.join(evidence, 'comparison-full.png'), Buffer.from(compare.full.split(',')[1], 'base64'));
    await writeFile(path.join(evidence, 'comparison-launch.png'), Buffer.from(compare.focus.split(',')[1], 'base64'));
    checks.push(`visual comparison normalizes source ${compare.sourceWidth}x${compare.sourceHeight} to 1440x1024 at density 1`);
  }

  assert.equal(await owner.evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  checks.push('selected horizontal visual target uses actual free-plan seats and assigned role');
  await owner.click('Open HR'); await owner.wait("location.pathname==='/admin'"); await owner.text('HR workspace');
  assert.equal(await owner.evaluate("document.querySelector('.hr-product-sidebar').getBoundingClientRect().top>=document.querySelector('.hr-shared-header').getBoundingClientRect().bottom-1"), true);
  await owner.screenshot('hr-navigation.png');
  await owner.click('Workspace', '.workspace-nav a'); await owner.text('3 of 5 seats assigned');
  await owner.click('Switch product'); await owner.wait("[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.includes('CRM'))");
  assert.equal(await owner.evaluate("[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes('CRM')).getAttribute('aria-disabled')"), 'true');
  await owner.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }); await owner.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await owner.wait("!document.querySelector('[role=menu]')");
  await owner.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  checks.push('entering HR refreshes authority; preserved role routes and fixed sidebar respect shared header; future product actions disabled');
  await owner.click('Organization settings'); await owner.text('Organization details');
  await owner.fill('organization-name', 'Kora Studio Updated'); await owner.click('Save organization'); await owner.text('Organization updated');
  assert.equal(await owner.evaluate("document.querySelector('select[aria-label=Organization]').selectedOptions[0].textContent"), 'Kora Studio Updated');
  await owner.click(`Pause ${config.accounts.member.email}`); await owner.click('Confirm membership change'); await owner.wait("!document.querySelector('[role=alertdialog]')"); await owner.text('Membership updated.');
  assert.equal((await owner.api(`/organizations/${config.organizationId}/members`)).payload.data.members.find(row => row.membership_id === config.accounts.member.membership_id).status, 'suspended');
  await owner.click(`Restore ${config.accounts.member.email}`); await owner.click('Confirm membership change'); await owner.wait("!document.querySelector('[role=alertdialog]')");
  await owner.click('Send invitation'); await owner.text('Enter a valid email address.'); assert.equal(await owner.evaluate('document.activeElement.id'), 'member-email');
  await owner.click('Leave Kora Studio Updated'); await owner.click('Confirm leaving'); await owner.text('The last active owner cannot be removed or demoted'); await owner.click('Cancel');
  await owner.screenshot('organization-settings.png');
  checks.push('organization rename refreshes header; member pause/restore persists; invite validation and last-owner protection are clear');
  await owner.click('Subscriptions'); await owner.text('Organization billing'); await owner.text('3 active seats / 5 purchased seats');
  await owner.click('Workspace', '.workspace-nav a'); await owner.text('Your tools for Kora Studio Updated.');
  await owner.fillSelector('select[aria-label=Organization]', config.secondOrganizationId); await owner.text('Your tools for Stechad.');
  assert.equal(await owner.evaluate("document.body.innerText.includes('3 of 5 seats assigned')"), false);
  assert.equal(await owner.evaluate("[...document.querySelectorAll('.workspace-nav a')].some(el=>el.textContent==='Subscriptions')"), false);
  await owner.fillSelector('select[aria-label=Organization]', config.organizationId); await owner.text('3 of 5 seats assigned');
  checks.push('subscription management shares shell; organization switch drops previous summary and management navigation');
  // Clear earlier rename notifications before judging the resting mobile shell.
  await owner.evaluate("document.querySelectorAll('[toast-close]').forEach(button=>button.click())");
  await owner.wait("!document.querySelector('[role=status][data-state=open]')");
  await delay(350); // Radix exit animation must finish before a resting screenshot.
  await owner.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await owner.evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  assert.equal(await owner.evaluate("getComputedStyle(document.querySelector('.workspace-signout')).display"), 'none');
  await owner.screenshot('workspace-mobile.png');
  await owner.click('Account menu'); await owner.click('My settings'); await owner.text('My settings');
  await owner.wait("!document.querySelector('[role=menu]')");
  await delay(350);
  await owner.screenshot('account-mobile.png');
  checks.push('390px layout preserves organization/product/account navigation without document overflow');
  assert.deepEqual(exceptions, [], 'no uncaught browser exceptions');
  assert.deepEqual(consoleErrors, [], 'no browser console errors');
  checks.push('no uncaught exceptions or console errors across verified journeys');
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
const result = { passed: !failure, backend, frontend, frontendMode, apiOrigin, frontendOrigin: origin, checks, denials, consoleErrors: consoleErrors.map(item => ({ ...item, text: sanitize(item.text) })), requestCount: requests.length, processesStopped: processes.every(child => !child.pid || child.exitCode !== null || child.signalCode !== null), ...(failure ? { error: sanitize(failure.message) } : {}) };
await writeFile(path.join(evidence, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ ...result, evidence }, null, 2));
if (failure) process.exitCode = 1;
