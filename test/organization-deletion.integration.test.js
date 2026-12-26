const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.DELETION_TEST_DATABASE_URL || process.env.LIFECYCLE_TEST_DATABASE_URL;
if (!url) test('organization deletion HTTP/PostgreSQL integration (set DELETION_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `deletion_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.BILLING_ENFORCED = 'true'; process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.GOOGLE_CLIENT_ID ||= 'talent-page-client'; process.env.GOOGLE_CLIENT_SECRET ||= 'talent-page-secret';
  // Storage stand-in: records what was written and signs a recognisable URL.
  const stored = new Map(); const removedFiles = [], bucketFiles = [];
  const gcp = require.resolve('../config/gcpStorage');
  require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file: (name) => ({ save: async (buffer, options) => { stored.set(name, { buffer, options }); }, delete: async () => { stored.delete(name); removedFiles.push(name); }, getSignedUrl: async () => [`https://storage.example.test/${name}`] }), getFiles: async ({ prefix }) => [bucketFiles.filter((name) => name.startsWith(prefix)).map((name) => ({ name, delete: async () => { removedFiles.push(name); } }))] }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` } };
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
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const name of ['20261202120000-product-billing', '20261211130000-billing-payment-providers', '20261212120000-billing-payment-mode', '20261212130000-billing-payment-expired']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/auth', require('../routes/authRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    owner = await identity('owner@deletion.example.test'); member = await identity('member@deletion.example.test');
    coOwner = await identity('second@deletion.example.test');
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
  });
  after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); } });

  const base = () => `/organizations/${org.organization_id}`;
  const phrase = 'delete kora-studio';
  const lastCode = () => sent.filter((mail) => mail.replacements?.code).at(-1);
  const listed = async (actor) => (await request('/organizations', { actor })).data.organizations.find((row) => row.organization_id === org.organization_id);
  const codeRow = () => m.ConfirmationCode.findOne({ where: { organization_id: org.organization_id, consumed_at: null } });
  let pooled;

  test('a deletion code is sent only to an owner of a deactivated organization who typed the phrase', async () => {
    pooled = await identity('pooled@deletion.example.test');
    await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: pooled.user_id, membership_role: 'member' });
    await m.Talent.create({ organization_id: org.organization_id, user_id: pooled.user_id });
    const early = await request(`${base()}/deletion-code`, { body: { confirmation: phrase } });
    assert.equal(early.status, 409); assert.equal(early.code, 'ORGANIZATION_NOT_DEACTIVATED');
    assert.equal((await request(`${base()}/deactivate`, { body: { confirmation: 'deactivate kora-studio' } })).status, 200);
    assert.equal((await request(`${base()}/deletion-code`, { body: { confirmation: phrase }, actor: member })).status, 403);
    const mistyped = await request(`${base()}/deletion-code`, { body: { confirmation: 'delete kora' } });
    assert.equal(mistyped.status, 400); assert.equal(mistyped.code, 'CONFIRMATION_MISMATCH');
    sent.length = 0;
    const issued = await request(`${base()}/deletion-code`, { body: { confirmation: phrase } });
    assert.equal(issued.status, 200, JSON.stringify(issued));
    assert.equal(issued.data.email, owner.email); assert.ok(Date.parse(issued.data.expires_at) > Date.now());
    const mail = lastCode();
    assert.equal(mail.to, owner.email); assert.match(mail.replacements.code, /^\d{6}$/);
    const row = await codeRow();
    assert.notEqual(row.code_hash, mail.replacements.code, 'only a hash is stored');
    const again = await request(`${base()}/deletion-code`, { body: { confirmation: phrase } });
    assert.equal(again.status, 429); assert.equal(again.code, 'CONFIRMATION_CODE_RECENT');
  });

  test('a wrong phrase costs no attempt, a wrong code does, and five wrong codes use it up', async () => {
    const code = lastCode().replacements.code;
    const wrong = code === '000000' ? '111111' : '000000';
    const mistyped = await request(`${base()}/delete`, { body: { confirmation: 'delete kora', code } });
    assert.equal(mistyped.status, 400); assert.equal(mistyped.code, 'CONFIRMATION_MISMATCH');
    assert.equal((await codeRow()).attempts, 0);
    assert.equal((await request(`${base()}/delete`, { body: { confirmation: phrase, code }, actor: coOwner })).code, 'CONFIRMATION_CODE_INVALID', 'a code belongs to the owner it was sent to');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await request(`${base()}/delete`, { body: { confirmation: phrase, code: wrong } });
      assert.equal(response.status, 400); assert.equal(response.code, 'CONFIRMATION_CODE_INVALID');
    }
    const spent = await request(`${base()}/delete`, { body: { confirmation: phrase, code } });
    assert.equal(spent.code, 'CONFIRMATION_CODE_INVALID', 'the right code no longer works after five misses');
    assert.equal((await listed(owner)).status, 'deactivated');
  });

  test('the right code deletes the organization: everyone is told and it is gone, but its address stays taken', async () => {
    await m.ConfirmationCode.update({ created_at: new Date(Date.now() - 120000) }, { where: { organization_id: org.organization_id } });
    assert.equal((await request(`${base()}/deletion-code`, { body: { confirmation: phrase } })).status, 200);
    const code = lastCode().replacements.code;
    sent.length = 0;
    const done = await request(`${base()}/delete`, { body: { confirmation: ' Delete  KORA-studio ', code } });
    assert.equal(done.status, 200, JSON.stringify(done));
    assert.equal(done.data.organization.status, 'archived');
    const purgeAfter = Date.parse(done.data.organization.purge_after);
    assert.ok(Math.abs(purgeAfter - (Date.now() + 30 * 86400000)) < 60000, 'purged in 30 days');
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'organization.deleted' } }), 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(sent.map((mail) => mail.to).sort(), [coOwner.email, member.email, pooled.email].sort(), 'everyone but the owner who did it, talent pool included');
    assert.equal((await request(`${base()}/delete`, { body: { confirmation: phrase, code } })).status, 403);
    assert.equal(await listed(owner), undefined);
    assert.equal((await request(base())).status, 403);
    assert.equal((await request(`${base()}/exports`, { body: {} })).status, 403);
    const taken = await request('/organizations', { body: { name: 'Kora again', slug: 'kora-studio' }, actor: member });
    assert.notEqual(taken.status, 201, 'the slug is not reused');
  });

  test('the purge erases the organization data after 30 days and keeps the organization and billing rows', async () => {
    const id = org.organization_id;
    const department = await m.Department.create({ organization_id: id, name: 'Design', code: 'DSN' });
    const chat = await m.Chat.create({ organization_id: id, chat_type: 'group', chat_name: 'All', participants: [owner.user_id, member.user_id], created_by: owner.user_id });
    const message = await m.Message.create({ organization_id: id, chat_id: chat.chats_id, sender_id: owner.user_id, content: 'Hello' });
    await chat.update({ last_message_id: message.messages_id, last_message_sender_id: owner.user_id });
    await m.Talent.update({ cv_object_name: `organizations/${id}/cv.pdf` }, { where: { organization_id: id } });
    const neighbour = await m.Organization.create({ name: 'Neighbour', slug: 'neighbour' });
    await m.OrganizationMembership.create({ organization_id: neighbour.organization_id, user_id: owner.user_id, membership_role: 'owner' });
    await m.Department.create({ organization_id: neighbour.organization_id, name: 'Design', code: 'DSN' });
    // A profile photo uploaded while in the organization stays with the account; an untracked leftover goes.
    const photo = `organizations/${id}/profile-images/member.png`, leftover = `organizations/${id}/uploads/old.bin`;
    await m.User.update({ avatar_object_name: photo }, { where: { user_id: member.user_id } });
    await m.StoredFile.create({ organization_id: id, owner_user_id: member.user_id, object_name: photo, purpose: 'profile-images' });
    await m.StoredFile.create({ organization_id: id, owner_user_id: owner.user_id, object_name: `organizations/${id}/receipts/r.pdf`, purpose: 'receipts' });
    bucketFiles.push(photo, leftover, `organizations/${id}/receipts/r.pdf`);
    const joinCode = (await m.Organization.findByPk(id)).join_code || 'KORA987654';
    await m.Organization.update({ join_code: joinCode }, { where: { organization_id: id } });
    // An export requested before the deletion is not built.
    const queued = await m.DataExport.create({ kind: 'organization', organization_id: id, requested_by_user_id: owner.user_id });
    await require('../services/dataExport').build(queued.export_id, { notify: async () => { throw new Error('should not notify'); } });
    assert.equal((await queued.reload()).failure_code, 'ORGANIZATION_DELETED');
    // Its talent pool is gone too.
    assert.equal((await request(`${base()}/talent-pool/leave`, { body: {}, actor: pooled })).status, 404);
    const purge = require('../services/organizationPurge');
    assert.equal(await purge.purge(id), null, 'not due yet');
    await m.Organization.update({ purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: id } });
    const result = await purge.purge(id);
    assert.ok(result, 'purged');
    for (const model of [m.OrganizationMembership, m.Talent, m.Chat, m.Message, m.Department]) assert.equal(await model.count({ where: { organization_id: id } }), 0, model.name);
    assert.equal(await m.Department.count({ where: { department_id: department.department_id } }), 0);
    const row = await m.Organization.findByPk(id);
    assert.equal(row.status, 'archived'); assert.ok(row.purged_at);
    assert.equal(row.join_code, joinCode, 'the join code is never handed out again'); assert.equal(row.join_code_enabled, false);
    assert.equal(await m.AuditLog.count({ where: { organization_id: id, action: 'organization.deleted' } }), 1, 'the record of who deleted it stays');
    assert.ok(!removedFiles.includes(photo), 'the profile photo stays'); assert.equal((await m.User.findByPk(member.user_id)).avatar_object_name, photo);
    assert.ok(removedFiles.includes(leftover)); assert.ok(removedFiles.includes(`organizations/${id}/receipts/r.pdf`));
    assert.equal(await m.BillingSubscription.count({ where: { organization_id: id } }), 1, 'billing records stay');
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'organization.purged', target_id: id } }), 1);
    assert.ok(removedFiles.includes(`organizations/${id}/cv.pdf`));
    // Other organizations are untouched, and a second run does nothing.
    assert.equal(await m.OrganizationMembership.count({ where: { organization_id: neighbour.organization_id } }), 1);
    assert.equal(await m.Department.count({ where: { organization_id: neighbour.organization_id } }), 1);
    assert.equal(await purge.purge(id), null);
    assert.equal(await purge.runDue(), 0);
    // Users themselves remain: only their membership in this organization went.
    assert.ok(await m.User.findByPk(member.user_id));
  });
}
