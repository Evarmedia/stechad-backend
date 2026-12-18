const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PassThrough } = require('node:stream');
const url = process.env.DATA_EXPORT_TEST_DATABASE_URL || process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('data export HTTP/PostgreSQL integration (set DATA_EXPORT_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const JSZip = require('jszip');
  const schema = `data_export_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.GOOGLE_CLIENT_ID ||= 'data-export-client'; process.env.GOOGLE_CLIENT_SECRET ||= 'data-export-secret';
  process.env.FRONTEND_PROD_URL = 'https://app.example.test';
  // Storage stand-in: keeps written objects in memory and signs a recognisable URL.
  const stored = new Map(); const signed = [];
  const file = (name) => ({
    exists: async () => [stored.has(name)],
    createReadStream: () => require('node:stream').Readable.from([stored.get(name)]),
    createWriteStream: () => { const stream = new PassThrough(); const chunks = []; stream.on('data', (c) => chunks.push(c)); stream.on('finish', () => stored.set(name, Buffer.concat(chunks))); return stream; },
    getMetadata: async () => [{ size: String(stored.get(name)?.length || 0) }],
    delete: async () => { stored.delete(name); },
    getSignedUrl: async (options) => { signed.push(options); return [`https://storage.example.test/${name}`]; },
  });
  const gcp = require.resolve('../config/gcpStorage');
  require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file } } };
  const sent = [];
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async (mail) => { sent.push(mail); } };
  const m = require('../models');
  const exporter = require('../services/dataExport');

  let server, origin, owner, coOwner, member, org;
  async function call(path, { method = 'GET', actor = owner } = {}) {
    const response = await fetch(origin + '/api' + path, { method, headers: { Authorization: `Bearer ${actor.token}` } });
    return { status: response.status, ...(await response.json()) };
  }
  async function identity(address, extra = {}) { const row = await m.User.create({ email: address, is_verified: true, role_id: null, first_name: address.split('@')[0], ...extra }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; }
  const settle = () => exporter.kick();

  before(async () => {
    await db.createSchema(schema); await db.sync();
    await db.getQueryInterface().dropTable({ tableName: 'data_exports', schema });
    await require('../migrations/20261219100000-data-exports').up(db.getQueryInterface(), Sequelize);
    for (const name of ['20261122100000-managed-auth-sessions']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize).catch(() => {});
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/account', require('../routes/accountRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    owner = await identity('owner@export.example.test'); coOwner = await identity('second@export.example.test'); member = await identity('member@export.example.test');
    org = await m.Organization.create({ name: 'Kora Studio', slug: 'kora-studio' });
    for (const [person, membership_role] of [[owner, 'owner'], [coOwner, 'owner'], [member, 'member']]) await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: person.user_id, membership_role });
    await m.Department.create({ organization_id: org.organization_id, name: 'Operations', code: 'OPS' });
    await m.Setting.create({ organization_id: org.organization_id, key: 'timezone', value: 'Africa/Lagos' });
    await m.Setting.create({ organization_id: org.organization_id, key: 'smtp_password', value: 'do-not-export' });
    // The member's own records, reached through their KPI and talent rows.
    const kpi = await m.Kpi.create({ organization_id: org.organization_id, assigned_to_user_id: member.user_id, title: 'Ship the app', target: 'v1' });
    await m.KpiAppraisal.create({ organization_id: org.organization_id, kpi_id: kpi.kpi_id, period_key: '2026-Q4', period_label: 'Q4 2026', overall_score: 4 });
    const talent = await m.Talent.create({ organization_id: org.organization_id, user_id: member.user_id });
    const job = await m.Job.create({ organization_id: org.organization_id, title: 'Engineer', company: 'Kora', location: 'Lagos', description: 'Build' });
    await m.Application.create({ organization_id: org.organization_id, job_id: job.jobs_id, job_title: 'Engineer', talent_id: talent.talent_id });
    await m.Notification.create({ organization_id: org.organization_id, user_id: member.user_id, title: 'Welcome', message: 'Hello' });
    // A chat notice: without a chat in this schema, drop the key to the messages table so one can be recorded.
    const [[{ conname }]] = await db.query(`SELECT conname FROM pg_constraint WHERE conrelid = '"${schema}".notifications'::regclass AND contype = 'f' AND pg_get_constraintdef(oid) LIKE '%chat_message_id%'`);
    await db.query(`ALTER TABLE "${schema}".notifications DROP CONSTRAINT "${conname}"`);
    await m.Notification.create({ organization_id: org.organization_id, user_id: member.user_id, title: 'New message', message: 'private chat text', chat_message_id: randomUUID() });
    stored.set(`organizations/${org.organization_id}/talent-page/hero.png`, Buffer.from('hero'));
    await m.StoredFile.create({ organization_id: org.organization_id, owner_user_id: owner.user_id, object_name: `organizations/${org.organization_id}/talent-page/hero.png`, purpose: 'talent-page', content_type: 'image/png', size_bytes: 4 });
    await m.StoredFile.create({ organization_id: org.organization_id, owner_user_id: owner.user_id, object_name: `organizations/${org.organization_id}/chats/secret.png`, purpose: 'chat', content_type: 'image/png', size_bytes: 4 });
  });
  after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); } });

  test('only owners can export an organization; one export a day, shared by all owners', async () => {
    const path = `/organizations/${org.organization_id}/exports`;
    const denied = await call(path, { method: 'POST', actor: member });
    assert.equal(denied.status, 403); assert.equal(denied.code, 'ORGANIZATION_OWNER_REQUIRED');
    const created = await call(path, { method: 'POST' });
    assert.equal(created.status, 202, JSON.stringify(created));
    assert.equal(created.data.export.status, 'pending');
    const again = await call(path, { method: 'POST', actor: coOwner });
    assert.equal(again.status, 429); assert.equal(again.code, 'DATA_EXPORT_RATE_LIMITED'); assert.ok(again.retry_at);
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'organization.data_export_requested' } }), 1);
  });

  test('the export is built in the background, owners are told, and the link is short-lived', async () => {
    await settle();
    const listed = await call(`/organizations/${org.organization_id}/exports`);
    assert.equal(listed.status, 200);
    const [row] = listed.data.exports;
    assert.equal(row.status, 'ready', JSON.stringify(row));
    assert.equal(row.requested_by.email, owner.email);
    assert.ok(row.size_bytes > 0);

    const saved = await m.DataExport.findByPk(row.export_id);
    assert.match(saved.object_name, new RegExp(`^organizations/${org.organization_id}/exports/stechad-export-.*\\.zip$`));
    const zip = await JSZip.loadAsync(stored.get(saved.object_name));
    const names = Object.keys(zip.files);
    for (const name of ['company/organization.xlsx', 'people/members.json', 'people/departments.xlsx', 'files/talent_page/hero.png', 'README.txt', 'manifest.json']) assert.ok(names.includes(name), name);
    assert.ok(!names.some((name) => name.includes('chat')), 'chat files stay out');
    const members = JSON.parse(await zip.file('people/members.json').async('string'));
    assert.deepEqual(members.map((person) => person.email).sort(), [member.email, owner.email, coOwner.email].sort());
    assert.ok(!JSON.stringify(members).includes('password'));

    const settings = JSON.parse(await zip.file('company/settings.json').async('string'));
    assert.deepEqual(settings.map((row) => row.key), ['timezone'], 'secret settings stay out');

    // Every owner can download it, so every owner is told.
    assert.deepEqual(sent.map((mail) => mail.to).sort(), [owner.email, coOwner.email].sort());
    assert.equal(sent[0].replacements.link, 'https://app.example.test/organization/settings');
    for (const person of [owner, coOwner]) assert.equal(await m.Notification.count({ where: { user_id: person.user_id, organization_id: org.organization_id } }), 1);
    assert.ok(listed.data.next_request_at, 'the next request time comes from the server');

    const download = await call(`/organizations/${org.organization_id}/exports/${row.export_id}/download`, { actor: coOwner });
    assert.equal(download.status, 200);
    assert.equal(download.data.url, `https://storage.example.test/${saved.object_name}`);
    assert.equal(download.data.expires_in, 300);
    assert.match(signed.at(-1).responseDisposition, /^attachment; filename="stechad-export-/);
    assert.equal((await call(`/organizations/${org.organization_id}/exports/${row.export_id}/download`, { actor: member })).status, 403);
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'organization.data_export_downloaded' } }), 1);
  });

  test('after 7 days the file is removed and the link stops working', async () => {
    const saved = await m.DataExport.findOne({ where: { organization_id: org.organization_id } });
    const objectName = saved.object_name;
    await saved.update({ expires_at: new Date(Date.now() - 1000) });
    assert.equal(await exporter.expire(), 1);
    assert.ok(!stored.has(objectName));
    await saved.reload();
    assert.equal(saved.status, 'expired'); assert.equal(saved.object_name, null);
    const gone = await call(`/organizations/${org.organization_id}/exports/${saved.export_id}/download`);
    assert.equal(gone.status, 409); assert.equal(gone.code, 'DATA_EXPORT_UNAVAILABLE');
  });

  test('a failed export frees the day and leaves no file behind', async () => {
    const other = await m.Organization.create({ name: 'Lumen', slug: 'lumen' });
    await m.OrganizationMembership.create({ organization_id: other.organization_id, user_id: owner.user_id, membership_role: 'owner' });
    const row = await m.DataExport.create({ kind: 'organization', organization_id: other.organization_id, requested_by_user_id: owner.user_id, status: 'running' });
    await exporter.build(row.export_id, { db: { table: (name) => name, query: async () => { throw Object.assign(new Error('boom'), { code: 'BOOM' }); } } });
    await row.reload();
    assert.equal(row.status, 'failed'); assert.equal(row.failure_code, 'BOOM');
    assert.ok(![...stored.keys()].some((name) => name.startsWith(`organizations/${other.organization_id}/exports/`)));
    const retried = await call(`/organizations/${other.organization_id}/exports`, { method: 'POST' });
    assert.equal(retried.status, 202);
    await settle();
  });

  test('anyone can download their own data, but not someone else\'s', async () => {
    assert.equal((await call('/account/exports', { actor: member })).data.next_request_at, null);
    const created = await call('/account/exports', { method: 'POST', actor: member });
    assert.equal(created.status, 202);
    assert.equal((await call('/account/exports', { method: 'POST', actor: member })).status, 429);
    await settle();
    const [row] = (await call('/account/exports', { actor: member })).data.exports;
    assert.equal(row.status, 'ready');
    const saved = await m.DataExport.findByPk(row.export_id);
    assert.match(saved.object_name, new RegExp(`^users/${member.user_id}/exports/`));
    const zip = await JSZip.loadAsync(stored.get(saved.object_name));
    const profile = JSON.parse(await zip.file('profile.json').async('string'));
    assert.equal(profile[0].email, member.email);
    const memberships = JSON.parse(await zip.file('organizations/memberships.json').async('string'));
    assert.equal(memberships[0].organization_name, 'Kora Studio');
    for (const area of ['work/kpis', 'work/appraisals', 'talent/talent_pools', 'talent/applications']) assert.equal(JSON.parse(await zip.file(`${area}.json`).async('string')).length, 1, area);
    const notices = JSON.parse(await zip.file('notifications.json').async('string'));
    assert.ok(!JSON.stringify(notices).includes('private chat text'), 'chat notices stay out');
    assert.ok(!Object.keys(zip.files).some((name) => name.includes('talent_page')), 'organization files stay with the organization');
    assert.equal(sent.at(-1).to, member.email); assert.equal(sent.at(-1).replacements.link, 'https://app.example.test/settings');
    assert.equal((await call(`/account/exports/${row.export_id}/download`, { actor: owner })).status, 404);
    assert.equal((await call(`/account/exports/${row.export_id}/download`, { actor: member })).status, 200);
    for (const action of ['account.data_export_requested', 'account.data_export_downloaded']) assert.equal(await m.IdentityAuditLog.count({ where: { actor_user_id: member.user_id, action } }), 1, action);
  });
}
