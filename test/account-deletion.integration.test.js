const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.ACCOUNT_DELETION_TEST_DATABASE_URL || process.env.DELETION_TEST_DATABASE_URL;
if (!url) test('account deletion HTTP/PostgreSQL integration (set ACCOUNT_DELETION_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `account_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.BILLING_ENFORCED = 'true'; process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.GOOGLE_CLIENT_ID ||= 'talent-page-client'; process.env.GOOGLE_CLIENT_SECRET ||= 'talent-page-secret';
  // Storage stand-in: records what was written and signs a recognisable URL.
  const stored = new Map(); const removedFiles = [], removedPrefixes = [];
  const gcp = require.resolve('../config/gcpStorage');
  require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file: (name) => ({ save: async (buffer, options) => { stored.set(name, { buffer, options }); }, delete: async () => { stored.delete(name); removedFiles.push(name); }, getSignedUrl: async () => [`https://storage.example.test/${name}`] }), deleteFiles: async ({ prefix }) => { removedPrefixes.push(prefix); } }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` } };
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async (mail) => { sent.push(mail); } };
  const sent = [];
  const m = require('../models');
  const d = require('../services/billing/domain');
  const root = require('node:path').resolve(__dirname, '..');
  let server, origin, owner, coOwner, member, org, other;
  async function request(path, { body, method = body ? 'POST' : 'GET', actor = owner, form } = {}) {
    const headers = actor ? { Authorization: `Bearer ${actor.token}` } : {};
    const response = await fetch(origin + '/api' + path, { method, redirect: 'manual', headers: form ? headers : { 'content-type': 'application/json', ...headers }, ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}) });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, location: response.headers.get('location'), cache: response.headers.get('cache-control'), ...(type.includes('json') ? await response.json() : {}) };
  }
  const page = (organizationId = org.organization_id) => `/organizations/${organizationId}/talent-page`;
  async function identity(address) { const row = await m.User.create({ email: address, is_verified: true, role_id: null, first_name: address.split('@')[0] }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; }
  async function organization(name, slug, people) {
    const row = await m.Organization.create({ name, slug });
    for (const [person, membership_role] of people) await m.OrganizationMembership.create({ organization_id: row.organization_id, user_id: person.user_id, membership_role });
    const activated = await request(`/organizations/${row.organization_id}/products/hr/activate`, { body: {}, actor: people[0][0] });
    assert.equal(activated.status, 200, JSON.stringify(activated));
    return row;
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const upload = (buffer, name = 'cover.png', actor = owner) => { const form = new FormData(); form.append('file', new Blob([buffer]), name); return request(page() + '/media', { method: 'POST', form, actor }); };
  async function plan(plan_key, features) {
    return m.BillingPlan.create({ product_key: 'hr', plan_key, version: 1, name: plan_key, currency: 'NGN', base_amount_minor: plan_key === 'free' ? 0 : 100000, seat_amount_minor: 0, included_seats: 3, max_seats: 3, trial_days: 0, grace_days: 7, features, visibility: 'internal', available: true });
  }
  const moveTo = async (organizationId, row) => (await m.BillingSubscription.findOne({ where: { organization_id: organizationId } })).update({ plan_id: row.plan_id, seat_quantity: row.included_seats });

  before(async () => {
    await db.createSchema(schema); await db.sync();
    for (const name of ['talent_page_versions', 'talent_pages']) await db.getQueryInterface().dropTable({ tableName: name, schema });
    await require('../migrations/20261213140000-talent-pages').up(db.getQueryInterface(), Sequelize);
    // The models already made these columns; rebuild them from the migration so its checks and keys apply.
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').down(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213160000-talent-pool-leave').up(db.getQueryInterface(), Sequelize);
    await db.getQueryInterface().dropTable({ tableName: 'talent_pool_invites', schema });
    await require('../migrations/20261213190000-talent-pool-invites').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261221120000-talent-duplicate-dismissals').up(db.getQueryInterface(), Sequelize);
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const name of ['20261202120000-product-billing', '20261211130000-billing-payment-providers', '20261212120000-billing-payment-mode', '20261212130000-billing-payment-expired']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/auth', require('../routes/authRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes')); app.use('/api/account', require('../routes/accountRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    owner = await identity('owner@account.example.test'); member = await identity('member@account.example.test');
    coOwner = await identity('second@account.example.test');
    org = await organization('Kora Studio', 'kora-studio', [[owner, 'owner'], [coOwner, 'owner'], [member, 'member']]);
    // The deactivation migration on top of the synced models.
    await db.query(`ALTER TABLE "${schema}".organizations DROP COLUMN deactivated_at, DROP COLUMN deactivated_by_user_id`);
    await require('../migrations/20261219110000-organization-deactivation').up(db.getQueryInterface(), Sequelize);
    for (const name of ['data_exports']) await db.getQueryInterface().dropTable({ tableName: name, schema });
    await require('../migrations/20261219100000-data-exports').up(db.getQueryInterface(), Sequelize);
    // The deletion migration on top of the synced models.
    await db.query(`ALTER TABLE "${schema}".organizations DROP COLUMN archived_at, DROP COLUMN archived_by_user_id, DROP COLUMN purge_after, DROP COLUMN purged_at`);
    await db.getQueryInterface().dropTable({ tableName: 'confirmation_codes', schema });
    await require('../migrations/20261219120000-organization-deletion').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261226130000-payroll-payments').up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".users DROP COLUMN purge_after, DROP COLUMN purged_at`);
    await require('../migrations/20261219130000-account-deletion').up(db.getQueryInterface(), Sequelize);
  });
  after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); } });

  const phrase = 'delete my account';
  const lastCode = (to) => sent.filter((mail) => mail.replacements?.code && mail.to === to).at(-1);
  const membershipOf = (person) => m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: person.user_id } });

  test('the only owner of an organization is told to hand it over first, and no code is sent', async () => {
    const solo = await identity('solo@account.example.test');
    await organization('Solo Works', 'solo-works', [[solo, 'owner']]);
    const check = await request('/account/deletion', { actor: solo });
    assert.equal(check.status, 200, JSON.stringify(check));
    assert.deepEqual(check.data.blocking.map((row) => row.slug), ['solo-works']);
    assert.equal(check.data.phrase, phrase);
    const mistyped = await request('/account/deletion-code', { body: { confirmation: 'delete account' }, actor: solo });
    assert.equal(mistyped.status, 400); assert.equal(mistyped.code, 'CONFIRMATION_MISMATCH');
    sent.length = 0;
    const refused = await request('/account/deletion-code', { body: { confirmation: phrase }, actor: solo });
    assert.equal(refused.status, 409); assert.equal(refused.code, 'ACCOUNT_LAST_OWNER');
    assert.deepEqual(refused.organizations.map((row) => row.name), ['Solo Works']);
    assert.equal(sent.length, 0);
    // A co-owner is enough.
    assert.deepEqual((await request('/account/deletion', { actor: coOwner })).data.blocking, []);
    assert.deepEqual((await request('/account/deletion', { actor: coOwner })).data.leaving.map((row) => row.slug), ['kora-studio']);
  });

  let pooled;
  test('a member deletes their account with the phrase and the emailed code: they leave everything and are signed out', async () => {
    pooled = await identity('pooled@account.example.test');
    await pooled.update({ password: 'Correct-horse-9' });
    pooled.token = (await require('../services/authSessions').createSession(pooled)).token;
    await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: pooled.user_id, membership_role: 'member' });
    await m.Talent.create({ organization_id: org.organization_id, user_id: pooled.user_id, pool_status: 'approved', cv_object_name: `organizations/${org.organization_id}/talents/cv.pdf` });
    const leaving = await request('/account/deletion', { actor: pooled });
    assert.deepEqual(leaving.data.leaving.map((row) => row.name), ['Kora Studio']);
    sent.length = 0;
    const issued = await request('/account/deletion-code', { body: { confirmation: ' Delete my  ACCOUNT ' }, actor: pooled });
    assert.equal(issued.status, 200, JSON.stringify(issued)); assert.equal(issued.data.email, pooled.email);
    const code = lastCode(pooled.email).replacements.code;
    assert.match(code, /^\d{6}$/);
    assert.equal((await request('/account/deletion-code', { body: { confirmation: phrase }, actor: pooled })).status, 429);
    const wrong = await request('/account/delete', { body: { confirmation: phrase, code: code === '000000' ? '111111' : '000000' }, actor: pooled });
    assert.equal(wrong.status, 400); assert.equal(wrong.code, 'CONFIRMATION_CODE_INVALID');
    assert.equal((await request('/account/delete', { body: { confirmation: phrase, code }, actor: member })).code, 'CONFIRMATION_CODE_INVALID', 'the code belongs to whoever asked for it');
    const done = await request('/account/delete', { body: { confirmation: phrase, code }, actor: pooled });
    assert.equal(done.status, 200, JSON.stringify(done));
    assert.ok(Math.abs(Date.parse(done.data.account.purge_after) - (Date.now() + 30 * 86400000)) < 60000);
    assert.equal((await membershipOf(pooled)).status, 'removed');
    assert.equal((await m.Talent.findOne({ where: { user_id: pooled.user_id } })).pool_status, 'left');
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'account.deleted', target_id: pooled.user_id } }), 1);
    assert.ok(await m.User.findByPk(pooled.user_id), 'employer records still find the person until the purge');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(sent.some((mail) => mail.to === pooled.email && /deleted/.test(mail.subject)));
    // Every session ends; signing in says how to restore it.
    assert.equal((await request('/account/deletion', { actor: pooled })).status, 401);
    const login = await request('/auth/login', { body: { email: pooled.email, password: 'Correct-horse-9' }, actor: null });
    assert.equal(login.status, 403); assert.equal(login.code, 'ACCOUNT_DELETED'); assert.match(login.message, /Contact STECHAD support before/);
    const guess = await request('/auth/login', { body: { email: pooled.email, password: 'wrong-password-1' }, actor: null });
    assert.equal(guess.status, 401, 'a wrong password does not reveal the deletion');
  });

  test('the purge erases what was theirs and frees the email, keeping employer records', async () => {
    const id = pooled.user_id;
    await m.Notification.create({ organization_id: org.organization_id, user_id: id, title: 'Hello', message: 'Welcome' });
    const chat = await m.Chat.create({ organization_id: org.organization_id, chat_type: 'group', chat_name: 'All', participants: [owner.user_id, id], created_by: owner.user_id });
    await db.query(`INSERT INTO "${schema}".messages (messages_id, organization_id, chat_id, sender_id, content, attachments, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, $3, 'My phone is 0803', $4::jsonb, now(), now())`, { bind: [org.organization_id, chat.chats_id, id, JSON.stringify([{ object_name: 'chat/photo.jpg', name: 'photo.jpg' }])] });
    const purge = require('../services/accountPurge');
    assert.equal(await purge.purge(id), null, 'not due yet');
    await m.User.unscoped().update({ purge_after: new Date(Date.now() - 1000) }, { where: { user_id: id } });
    const result = await purge.purge(id);
    assert.ok(result);
    const [row] = await db.query(`SELECT email, first_name, last_name, password, purged_at, is_active FROM "${schema}".users WHERE user_id = $1`, { bind: [id], type: Sequelize.QueryTypes.SELECT });
    assert.equal(row.first_name, 'Deleted'); assert.equal(row.last_name, 'user'); assert.equal(row.password, null);
    assert.match(row.email, /^deleted-.+@deleted\.invalid$/); assert.ok(row.purged_at); assert.equal(row.is_active, false);
    const talent = await m.Talent.findOne({ where: { user_id: id } });
    assert.ok(talent, 'the talent profile stays for the employer'); assert.equal(talent.cv_object_name, null);
    // Employer screens load the person through ordinary (paranoid) queries and now see the placeholder.
    const shown = await m.User.findByPk(id);
    assert.equal(`${shown.first_name} ${shown.last_name}`, 'Deleted user');
    const [message] = await db.query(`SELECT content, attachments, is_deleted FROM "${schema}".messages WHERE sender_id = $1`, { bind: [id], type: Sequelize.QueryTypes.SELECT });
    assert.equal(message.content, ''); assert.deepEqual(message.attachments, []); assert.equal(message.is_deleted, true);
    assert.equal(await m.Notification.count({ where: { user_id: id } }), 0);
    assert.ok(removedFiles.includes(`organizations/${org.organization_id}/talents/cv.pdf`)); assert.ok(removedFiles.includes('chat/photo.jpg'));
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'account.purged', target_id: id } }), 1);
    assert.equal(await purge.purge(id), null); assert.equal(await purge.runDue(), 0);
    // The address can sign up again.
    assert.ok(await m.User.create({ email: 'pooled@account.example.test', is_verified: true }));
  });
}
