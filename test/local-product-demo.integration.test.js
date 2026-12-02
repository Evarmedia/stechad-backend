const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const script = path.resolve(__dirname, '../scripts/local-product-demo.js');
const url = process.env.PRODUCT_TEST_DATABASE_URL;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('isolated demo CLI preserves legacy HR while new members explicitly activate and receive HR access', { skip: !url, timeout: 120000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stechad-demo-cli-test-'));
  const configPath = path.join(directory, 'demo.json');
  let server, origin, output = '', prepared = false;
  const command = args => execute(process.execPath, [script, ...args], { cwd: directory, env: { PATH: process.env.PATH }, timeout: 60000 });
  try {
    await command(['--prepare', '--database-url', url, '--config', configPath]); prepared = true;
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    await assert.rejects(command(['--prepare', '--database-url', url, '--config', configPath]), /EEXIST/);
    await fs.writeFile(configPath, JSON.stringify({ ...config, schema: 'public' }));
    await assert.rejects(command(['--remove', '--config', configPath]), /Not a generated isolated demo/);
    await fs.writeFile(configPath, JSON.stringify({ ...config, marker: '0'.repeat(64) }));
    await assert.rejects(command(['--remove', '--config', configPath]), /ownership marker is missing/);
    await fs.writeFile(configPath, JSON.stringify(config));
    server = spawn(process.execPath, [script, '--serve', '--config', configPath, '--port', '0'], { cwd: directory, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', chunk => { output += chunk; }); server.stderr.on('data', chunk => { output += chunk; });
    for (let attempts = 0; !output.includes('Local demo API ready:'); attempts++) {
      if (server.exitCode !== null || attempts >= 200) throw new Error(`Demo failed to start: ${output}`);
      await delay(50);
    }
    origin = output.match(/Local demo API ready: (http:\/\/127\.0\.0\.1:\d+)\/api\/health/)[1];
    const request = async (endpoint, token, body, method = 'GET', org = config.organizationId) => {
      const response = await fetch(`${origin}/api${endpoint}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-Organization-Id': org } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000) });
      return { ...(await response.json()), status: response.status };
    };
    const login = async email => {
      const result = await request('/auth/login', undefined, { email, password: config.password }, 'POST');
      assert.equal(result.status, 200); return result.data.token;
    };
    assert.equal((await request('/health')).status, 200);
    const owner = await login(config.accounts.owner.email);
    const member = await login(config.accounts.member.email);
    const productsPath = `/organizations/${config.organizationId}/products`;
    const initial = await request(productsPath, owner);
    assert.equal(initial.status, 200); assert.equal(initial.data.can_manage, true);
    assert.equal(initial.data.products.find(product => product.product_key === 'hr').can_access, false);
    assert.equal((await request('/staff/profile', owner)).status, 403);
    assert.equal((await request(productsPath, member)).data.can_manage, false);
    const activated = await request(`${productsPath}/hr/activate`, owner, {}, 'POST');
    assert.equal(activated.status, 200);
    assert.equal((await request(productsPath, owner)).data.products.find(product => product.product_key === 'hr').can_access, false, 'activation alone grants no HR access');
    const access = await request(`${productsPath}/hr/access`, owner);
    assert.equal(access.status, 200);
    const staff = access.data.roles.find(role => role.role_key === 'staff');
    assert.ok(staff);
    const assigned = await request(`${productsPath}/hr/assignments/${config.accounts.member.membership_id}`, owner, { role_id: staff.role_id, status: 'active' }, 'PUT');
    assert.equal(assigned.status, 200);
    assert.equal((await request(productsPath, member)).data.products.find(product => product.product_key === 'hr').can_access, true);
    assert.equal((await request('/staff/profile', member)).status, 200);
    const revoked = await request(`${productsPath}/hr/assignments/${config.accounts.member.membership_id}`, owner, { role_id: staff.role_id, status: 'revoked' }, 'PUT');
    assert.equal(revoked.status, 200);
    assert.equal((await request('/staff/profile', member)).status, 403);
    const operator = await login(config.accounts.platform.email);
    const organizations = await request('/organizations', operator);
    assert.equal(organizations.status, 200);
    assert.deepEqual(organizations.data.organizations, []);
    const legacy = await login(config.accounts.legacy.email);
    const preserved = await request('/organizations/00000000-0000-4000-8000-000000000001/products', legacy, undefined, 'GET', '00000000-0000-4000-8000-000000000001');
    assert.equal(preserved.status, 200);
    assert.equal(preserved.data.products.find(product => product.product_key === 'hr').can_access, true);
    const legacyBilling = await request('/organizations/00000000-0000-4000-8000-000000000001/billing', legacy, undefined, 'GET', '00000000-0000-4000-8000-000000000001');
    assert.equal(legacyBilling.status, 200); assert.equal(legacyBilling.data.subscriptions[0].plan.plan_key, 'legacy'); assert.equal(legacyBilling.data.subscriptions[0].seat_quantity, null);
    const currentBilling = await request(`/organizations/${config.organizationId}/billing`, owner);
    assert.equal(currentBilling.status, 200); assert.equal(currentBilling.data.subscriptions[0].plan.plan_key, 'free'); assert.equal(currentBilling.data.subscriptions[0].seat_quantity, 5);
    assert.equal((await request('/organizations/00000000-0000-4000-8000-000000000001/billing/products/hr/cancellation', legacy, { cancel: true }, 'POST', '00000000-0000-4000-8000-000000000001')).status, 200);
    await execute(process.execPath, [path.resolve(__dirname, '../scripts/migrate-billing.js'), '--apply', '--database-url', config.databaseUrl, '--schema', config.schema], { cwd: directory });
    const rerunBilling = await request('/organizations/00000000-0000-4000-8000-000000000001/billing', legacy, undefined, 'GET', '00000000-0000-4000-8000-000000000001');
    assert.equal(rerunBilling.data.subscriptions[0].cancel_at_period_end, true, 'cutover reruns must preserve later cancellation');
    const customized = await request(`${productsPath}/hr/roles/${staff.role_id}`, owner, { name: 'Demo customized staff', permission_keys: staff.permission_keys }, 'PATCH');
    assert.equal(customized.status, 200);
    server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve));
    // Exercise node server.js itself, including migrations/readiness/schedulers.
    // The approved database seam injects only this generated disposable schema.
    const preload = path.join(directory, 'isolated-database.cjs');
    const root = path.resolve(__dirname, '..');
    await fs.writeFile(preload, `const {createRequire}=require('node:module');
const localRequire=createRequire(${JSON.stringify(path.join(root, 'package.json'))});
const config=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(configPath)},'utf8'));
const {Sequelize}=localRequire('sequelize');
const db=new Sequelize(config.databaseUrl,{schema:config.schema,logging:false,pool:{max:3,min:0}});db.schema=config.schema;
db.afterDefine(model=>{model.options.schema=config.schema;});
const filename=localRequire.resolve('./config/database');require.cache[filename]={id:filename,filename,loaded:true,exports:db};
for(const modulePath of ['./utils/sendEmail','./config/gcpStorage']){const id=localRequire.resolve(modulePath);require.cache[id]={id,filename:id,loaded:true,exports:modulePath.includes('sendEmail')?async()=>{throw Error('Disabled demo email');}:{bucket:{file:()=>{throw Error('Disabled demo storage');}},getV4ReadSignedUrl:async()=>{throw Error('Disabled demo storage');}}};}
`);
    output = '';
    const reservation = require('node:net').createServer();
    await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
    origin = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['--require', preload, path.join(root, 'server.js')], { cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(port), JWT_SECRET: config.jwtSecret, JWT_REFRESH_SECRET: config.refreshSecret, PLATFORM_MFA_ENCRYPTION_KEY: config.mfaKey, GOOGLE_CLIENT_ID: 'disabled-demo-oauth', GOOGLE_CLIENT_SECRET: 'disabled-demo-oauth', FRONTEND_URL: 'http://127.0.0.1:8080' }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', chunk => { output += chunk; }); server.stderr.on('data', chunk => { output += chunk; });
    for (let attempts = 0; !output.includes(`Server running on port ${port}`); attempts++) {
      if (server.exitCode !== null || attempts >= 300) throw new Error(`Actual CLI startup failed: ${output}`);
      await delay(50);
    }
    assert.equal((await request('/health')).status, 200);
    const restartedOwner = await login(config.accounts.owner.email);
    const restartedAccess = await request(`${productsPath}/hr/access`, restartedOwner);
    assert.equal(restartedAccess.status, 200);
    assert.equal(restartedAccess.data.roles.find(role => role.role_id === staff.role_id).name, 'Demo customized staff', 'real startup preserves customized role copies');
  } finally {
    if (server && server.exitCode === null) { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); }
    if (prepared) { await command(['--remove', '--config', configPath]); await assert.rejects(fs.stat(configPath), { code: 'ENOENT' }); }
    await fs.rm(directory, { recursive: true, force: true });
  }
});
