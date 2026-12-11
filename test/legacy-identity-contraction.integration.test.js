// Contracting legacy HR columns off the global users table after verified cutovers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const root = path.resolve(__dirname, '..');
const demo = path.join(root, 'scripts/local-product-demo.js');
const url = process.env.PRODUCT_TEST_DATABASE_URL;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STECHAD = '00000000-0000-4000-8000-000000000001';

test('contracting legacy identity columns preserves HR access, profiles and real server startup', { skip: !url, timeout: 240000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stechad-contraction-test-'));
  const configPath = path.join(directory, 'demo.json');
  let server, origin, output = '', prepared = false, config;
  const cli = (args, options = {}) => execute(process.execPath, args, { cwd: directory, env: { PATH: process.env.PATH }, timeout: 90000, ...options });
  const contract = async (mode, allowFailure = false) => {
    try { return JSON.parse((await cli([path.join(root, 'scripts/contract-legacy-identity.js'), `--${mode}`, '--database-url', config.databaseUrl, '--schema', config.schema])).stdout); }
    catch (error) { if (allowFailure && error.stdout) return JSON.parse(error.stdout); throw error; }
  };
  const query = async (sql) => {
    const { Client } = require('pg'); const client = new Client({ connectionString: config.databaseUrl });
    await client.connect(); try { return (await client.query(sql)).rows; } finally { await client.end(); }
  };
  const request = async (endpoint, token, body, method = 'GET', org) => {
    const response = await fetch(`${origin}/api${endpoint}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(org ? { 'X-Organization-Id': org } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) });
    return { ...(await response.json()), status: response.status };
  };
  const login = async (email) => {
    const result = await request('/auth/login', undefined, { email, password: config.password }, 'POST');
    assert.equal(result.status, 200, JSON.stringify(result)); return result.data.token;
  };
  const waitFor = async (text) => {
    for (let attempts = 0; !output.includes(text); attempts++) {
      if (server.exitCode !== null || attempts >= 400) throw new Error(`Startup failed: ${output}`);
      await delay(50);
    }
  };
  try {
    await cli([demo, '--prepare', '--database-url', url, '--config', configPath]); prepared = true;
    config = JSON.parse(await fs.readFile(configPath, 'utf8'));

    const dry = await contract('dry-run');
    assert.equal(dry.ok, true, JSON.stringify(dry)); assert.equal(dry.contracted, false);
    assert.ok(dry.columns.includes('role_id') && dry.columns.includes('job_title'));
    assert.ok(!dry.columns.includes('deleted_at'), 'global account soft deletion stays on users');
    assert.ok(dry.archivable_users >= 1);
    assert.equal((await query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='${config.schema}' AND table_name='users' AND column_name='role_id'`))[0].n, 1, 'dry run changes nothing');
    assert.equal((await contract('verify', true)).ok, false, 'verify fails before apply');

    assert.equal((await contract('apply')).ok, true);
    const again = await contract('apply'); assert.equal(again.ok, true); assert.equal(again.contracted, true);
    assert.equal((await contract('verify')).ok, true);

    const remaining = (await query(`SELECT column_name FROM information_schema.columns WHERE table_schema='${config.schema}' AND table_name='users'`)).map((row) => row.column_name);
    for (const column of ['role_id', 'job_title', 'employee_id', 'department_id', 'reports_to_user_id']) assert.ok(!remaining.includes(column), `${column} must be dropped`);
    for (const column of ['user_id', 'email', 'password', 'deleted_at', 'session_version']) assert.ok(remaining.includes(column), `${column} must remain`);
    const archived = await query(`SELECT a.legacy_values FROM "${config.schema}".legacy_user_columns_archive a JOIN "${config.schema}".users u USING (user_id) WHERE u.email='legacy-hr-admin@example.test'`);
    assert.equal(archived[0].legacy_values.job_title, 'Preserved demo HR profile', 'legacy values are archived before the drop');

    await assert.rejects(cli([path.join(root, 'scripts/migrate-tenancy.js'), '--apply', '--database-url', config.databaseUrl, '--schema', config.schema]), /contracted/i);
    await cli([path.join(root, 'scripts/migrate-tenancy.js'), '--verify', '--database-url', config.databaseUrl, '--schema', config.schema]);
    const bootstrap = JSON.parse((await cli([path.join(root, 'scripts/bootstrap-platform-super-admin.js'), '--database-url', config.databaseUrl, '--schema', config.schema, '--email', config.accounts.owner.email, '--reason', 'Contracted schema check'])).stdout);
    assert.equal(bootstrap.role_key, 'platform_super_admin', 'bootstrap reads identities after contraction');

    server = spawn(process.execPath, [demo, '--serve', '--config', configPath, '--port', '0'], { cwd: directory, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (chunk) => { output += chunk; }); server.stderr.on('data', (chunk) => { output += chunk; });
    await waitFor('Local demo API ready:');
    origin = output.match(/Local demo API ready: (http:\/\/127\.0\.0\.1:\d+)\/api\/health/)[1];

    const legacy = await login(config.accounts.legacy.email);
    const me = await request('/auth/me', legacy, undefined, 'GET', STECHAD);
    assert.equal(me.status, 200, JSON.stringify(me));
    assert.equal(me.data.user.role, 'super_admin'); assert.equal(me.data.user.job_title, 'Preserved demo HR profile');
    assert.equal(me.data.user.has_password, true, 'contracted identities still report their password');

    const owner = await login(config.accounts.owner.email);
    const founded = await request('/organizations', owner, { name: 'Founded Co', slug: 'founded-co' }, 'POST');
    assert.equal(founded.status, 201, `creating an organization works with real audit hooks: ${JSON.stringify(founded)}`);
    const products = `/organizations/${config.organizationId}/products`;
    assert.equal((await request(`${products}/hr/activate`, owner, {}, 'POST', config.organizationId)).status, 200);
    const roles = (await request(`${products}/hr/access`, owner, undefined, 'GET', config.organizationId)).data.roles;
    const admin = roles.find((role) => role.role_key === 'super_admin') || roles.find((role) => role.permission_keys.includes('hr.super_admin'));
    const staff = roles.find((role) => role.role_key === 'staff');
    assert.equal((await request(`${products}/hr/assignments/${config.accounts.owner.membership_id}`, owner, { role_id: admin.role_id, status: 'active' }, 'PUT', config.organizationId)).status, 200);
    assert.equal((await request(`${products}/hr/assignments/${config.accounts.member.membership_id}`, owner, { role_id: staff.role_id, status: 'active' }, 'PUT', config.organizationId)).status, 200);
    const member = await login(config.accounts.member.email);
    assert.equal((await request('/staff/profile', member, undefined, 'GET', config.organizationId)).status, 200);

    const updated = await request(`/admin/users/${config.accounts.member.user_id}/employee-id`, owner, { employee_id: 'EMP-CONTRACT-1' }, 'PUT', config.organizationId);
    assert.equal(updated.status, 200, JSON.stringify(updated));
    const listing = await request('/admin/users?limit=50', owner, undefined, 'GET', config.organizationId);
    assert.equal(listing.status, 200, JSON.stringify(listing));
    const listed = JSON.stringify(listing.data);
    assert.ok(listed.includes('EMP-CONTRACT-1'), 'HR profile writes and reads work without legacy columns');
    assert.ok(!listed.includes('legacy-hr-admin@example.test'), 'directories stay organization scoped');

    server.kill('SIGTERM'); await new Promise((resolve) => server.once('exit', resolve));
    // The actual server.js startup path (role/chat storage, Umzug, readiness) after contraction.
    const preload = path.join(directory, 'isolated-database.cjs');
    await fs.writeFile(preload, `const {createRequire}=require('node:module');
const localRequire=createRequire(${JSON.stringify(path.join(root, 'package.json'))});
const config=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(configPath)},'utf8'));
const {Sequelize}=localRequire('sequelize');
const db=new Sequelize(config.databaseUrl,{schema:config.schema,logging:false,pool:{max:3,min:0}});db.schema=config.schema;
db.afterDefine(model=>{model.options.schema=config.schema;});
const filename=localRequire.resolve('./config/database');require.cache[filename]={id:filename,filename,loaded:true,exports:db};
for(const modulePath of ['./utils/sendEmail','./config/gcpStorage']){const id=localRequire.resolve(modulePath);require.cache[id]={id,filename:id,loaded:true,exports:modulePath.includes('sendEmail')?async()=>{throw Error('Disabled demo email');}:{bucket:{file:()=>{throw Error('Disabled demo storage');}},getV4ReadSignedUrl:async()=>{throw Error('Disabled demo storage');}}};}
`);
    const reservation = require('node:net').createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port; await new Promise((resolve) => reservation.close(resolve));
    origin = `http://127.0.0.1:${port}`; output = '';
    server = spawn(process.execPath, ['--require', preload, path.join(root, 'server.js')], { cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(port), JWT_SECRET: config.jwtSecret, JWT_REFRESH_SECRET: config.refreshSecret, PLATFORM_MFA_ENCRYPTION_KEY: config.mfaKey, GOOGLE_CLIENT_ID: 'disabled-demo-oauth', GOOGLE_CLIENT_SECRET: 'disabled-demo-oauth', FRONTEND_URL: 'http://127.0.0.1:8080' }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (chunk) => { output += chunk; }); server.stderr.on('data', (chunk) => { output += chunk; });
    await waitFor(`Server running on port ${port}`);
    const restarted = await login(config.accounts.legacy.email);
    const restartedMe = await request('/auth/me', restarted, undefined, 'GET', STECHAD);
    assert.equal(restartedMe.data.user.role, 'super_admin'); assert.equal(restartedMe.data.user.job_title, 'Preserved demo HR profile');
  } finally {
    if (server && server.exitCode === null) { server.kill('SIGTERM'); await new Promise((resolve) => server.once('exit', resolve)); }
    if (prepared) await cli([demo, '--remove', '--config', configPath]);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
