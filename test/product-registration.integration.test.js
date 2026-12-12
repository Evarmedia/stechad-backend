const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process'); const execute = require('node:util').promisify(execFile);
const url = process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('deliberate HR public registration HTTP/PostgreSQL', { skip: true }, () => {});
else {
  process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = 'registration-access'; process.env.JWT_REFRESH_SECRET = 'registration-refresh';
  process.env.GOOGLE_CLIENT_ID = 'registration-client'; process.env.GOOGLE_CLIENT_SECRET = 'registration-secret';
  const { Sequelize } = require('sequelize'); const schema = `product_registration_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema; db.afterDefine((model) => { model.options.schema = schema; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async () => {} };
  const m = require('../models'); let server, origin, owner, organizationId;
  const command = async (script, mode) => execute(process.execPath, [script, '--' + mode, '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
  async function request(path, body, user) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(user ? { authorization: 'Bearer ' + user.token, 'x-organization-id': organizationId } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  before(async () => {
    await db.createSchema(schema); await db.sync(); await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await command('scripts/migrate-tenancy.js', 'apply'); organizationId = require('../services/tenancyInventory').STECHAD_ORGANIZATION_ID;
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122130000-hr-product-access-cutover').up(db.getQueryInterface(), Sequelize);
    await command('scripts/migrate-product-access.js', 'apply');
    owner = await m.User.create({ email: 'owner@registration.test', is_verified: true }); owner.token = (await require('../services/authSessions').createSession(owner)).token;
    await m.OrganizationMembership.create({ organization_id: organizationId, user_id: owner.user_id, membership_role: 'owner' });
    const app = require('express')(); app.use(require('express').json()); app.use('/api', require('../routes/productRoutes')); app.use('/api/auth', require('../routes/authRoutes')); app.use('/api/talents', require('../routes/talentRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await request(`/api/organizations/${organizationId}/products/hr/activate`, {}, owner)).status, 200);
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });
  test('public Talent registration explicitly enrolls HR and creates no platform authority', async () => {
    const signup = await request('/api/auth/signup', { accept_terms: true, terms_version: 1, email: 'talent@registration.test', password: 'Talent-registration-123!', confirm_password: 'Talent-registration-123!', role: 'talent', first_name: 'New', last_name: 'Talent' });
    assert.equal(signup.status, 201, JSON.stringify(signup)); assert.equal(signup.data.user.role, 'talent'); assert.equal(signup.data.user.effective_permissions.includes('hr.talent'), true);
    const user = { token: signup.data.token }; const view = await request('/api/auth/me', undefined, user); assert.equal(view.status, 200); assert.equal(view.data.user.role_details.permissions_managed, true);
    assert.equal((await request('/api/talents/dashboard', undefined, user)).status, 200); assert.equal(await m.PlatformRoleGrant.count(), 0);
    const products = () => request(`/api/organizations/${organizationId}/products`, undefined, user);
    assert.equal((await products()).data.products[0].can_access, true);
    assert.equal(JSON.parse((await command('scripts/migrate-product-access.js', 'apply')).stdout).ok, true); assert.equal((await products()).data.products[0].can_access, true);
  });
  test('business sign-up creates an identity only; organization creation waits for email verification', async () => {
    const signup = await request('/api/auth/signup', { accept_terms: true, terms_version: 1, email: 'founder@registration.test', password: 'Founder-registration-123!', confirm_password: 'Founder-registration-123!', role: 'account', first_name: 'New', last_name: 'Founder' });
    assert.equal(signup.status, 201, JSON.stringify(signup));
    const identity = await m.User.unscoped().findOne({ where: { email: 'founder@registration.test' } });
    assert.equal(await m.OrganizationMembership.count({ where: { user_id: identity.user_id } }), 0, 'no talent or STECHAD membership');
    assert.equal(await m.Talent.count({ where: { user_id: identity.user_id } }), 0);
    assert.deepEqual(signup.data.organizations, []);
    assert.equal(identity.terms_version, 1, 'the accepted terms version is recorded');
    assert.ok(identity.terms_accepted_at instanceof Date);
    const refused = await request('/api/auth/signup', { email: 'noterms@registration.test', password: 'Founder-registration-123!', confirm_password: 'Founder-registration-123!', role: 'account' });
    assert.equal(refused.status, 400); assert.match(refused.errors.accept_terms, /Accept the Terms/);
    const stale = await request('/api/auth/signup', { accept_terms: true, terms_version: 0, email: 'stale@registration.test', password: 'Founder-registration-123!', confirm_password: 'Founder-registration-123!', role: 'account' });
    assert.equal(stale.status, 400); assert.match(stale.errors.terms_version, /terms have changed/);
    assert.equal(await m.User.unscoped().count({ where: { email: ['noterms@registration.test', 'stale@registration.test'] } }), 0, 'nothing is created without acceptance');
    assert.equal((await request('/api/auth/signup', { accept_terms: true, terms_version: 1, email: 'referral@registration.test', password: 'Founder-registration-123!', confirm_password: 'Founder-registration-123!', role: 'account', referral_code: 'ANY' })).status, 400);
    assert.equal((await request('/api/auth/signup', { accept_terms: true, terms_version: 1, email: 'admin@registration.test', password: 'Founder-registration-123!', confirm_password: 'Founder-registration-123!', role: 'super_admin' })).status, 400, 'workforce roles are refused at validation');
    const founder = { token: signup.data.token };
    const create = () => fetch(origin + '/api/organizations', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + founder.token }, body: JSON.stringify({ name: 'Founder Co', slug: 'founder-co' }) }).then(async (response) => ({ status: response.status, ...await response.json() }));
    assert.equal((await create()).code, 'EMAIL_VERIFICATION_REQUIRED');
    await identity.update({ is_verified: true });
    const created = await create(); assert.equal(created.status, 201, JSON.stringify(created));
  });
  test('Google sign-in enrolls new identities as talent except in the business account flow', async () => {
    const crypto = require('node:crypto'); const verifier = 'w'.repeat(64);
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const strategy = require('passport')._strategy('google');
    strategy._oauth2.getOAuthAccessToken = (code, params, done) => done(null, 'fake-access', 'fake-refresh', {});
    async function google(emailAddress, returnTo) {
      strategy._oauth2.get = (target, token, done) => done(null, JSON.stringify({ sub: `sub-${emailAddress}`, email: emailAddress, email_verified: true, given_name: 'Google' }));
      const start = await fetch(`${origin}/api/auth/google?code_challenge=${challenge}&return_to=${returnTo}`, { redirect: 'manual' });
      assert.equal(start.status, 302);
      const state = new URL(start.headers.get('location')).searchParams.get('state'); const cookie = start.headers.get('set-cookie').split(';')[0];
      const callback = await fetch(`${origin}/api/auth/google/callback?code=fake&state=${state}`, { headers: { cookie }, redirect: 'manual' });
      assert.equal(callback.status, 302); assert.equal(new URL(callback.headers.get('location'), origin).pathname, returnTo);
      const user = await m.User.unscoped().findOne({ where: { email: emailAddress } });
      return { verified: user.is_verified, terms: user.terms_version, memberships: await m.OrganizationMembership.count({ where: { user_id: user.user_id } }), talent: await m.Talent.count({ where: { user_id: user.user_id } }) };
    }
    assert.deepEqual(await google('business@registration.test', '/google-auth/account'), { verified: true, terms: 1, memberships: 0, talent: 0 });
    assert.deepEqual(await google('candidate@registration.test', '/google-auth'), { verified: true, terms: 1, memberships: 1, talent: 1 });
    assert.deepEqual(await google('business@registration.test', '/google-auth'), { verified: true, terms: 1, memberships: 0, talent: 0 }, 'returning business accounts are never enrolled');
    const enrollment = require('../modules/hr/enrollment'), original = enrollment.enrollPublicTalent;
    enrollment.enrollPublicTalent = async () => { throw new Error('enrollment unavailable'); };
    try { await assert.rejects(google('retry@registration.test', '/google-auth')); } finally { enrollment.enrollPublicTalent = original; }
    assert.equal(await m.User.unscoped().count({ where: { email: 'retry@registration.test' } }), 0, 'a failed enrollment leaves no identity behind');
    assert.deepEqual(await google('retry@registration.test', '/google-auth'), { verified: true, terms: 1, memberships: 1, talent: 1 }, 'retrying enrolls the candidate');
  });
}
