// Customer-approved, read-only, time-boxed platform support access.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const url = process.env.PLATFORM_TEST_DATABASE_URL;
if (!url) test('support access (set PLATFORM_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `support_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const databasePath = require.resolve('../config/database');
  require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 14).toString('base64');
  process.env.EMAIL_USER = 'fixture'; process.env.EMAIL_PASS = 'fixture';
  const mail = [];
  const emailPath = require.resolve('../utils/sendEmail');
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: async (message) => mail.push(message) };
  const m = require('../models');
  const root = require('node:path').resolve(__dirname, '..');
  let server, origin, operator, owner, admin, member, org, other;
  const identity = async (email) => { const row = await m.User.create({ email, is_verified: true, role_id: null, first_name: email.split('@')[0] }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; };
  const call = async (path, method = 'GET', body, actor = operator, organizationId) => {
    const response = await fetch(origin + '/api' + path, { method, headers: { authorization: `Bearer ${actor.token}`, 'content-type': 'application/json', ...(organizationId ? { 'x-organization-id': organizationId } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  };
  const ask = (body, organizationId = org.organization_id) => call(`/platform/organizations/${organizationId}/support-access`, 'POST', body);
  const decide = (grantId, action, actor = admin, body = {}) => call(`/organizations/${org.organization_id}/support-access/${grantId}/${action}`, 'POST', body, actor, org.organization_id);
  const read = (grantId, resource) => call(`/platform/support-access/${grantId}/${resource}`);
  before(async () => {
    process.env.TENANCY_ENFORCED = 'true'; // as server.js
    await db.createSchema(schema); await db.sync();
    // Real tenancy constraints, e.g. audit actors must be members of the audited organization.
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122110000-explicit-platform-authority').up(db.getQueryInterface(), Sequelize);
    // Replace the synced table with the migration so its CHECK constraints apply.
    await db.getQueryInterface().dropTable({ tableName: 'support_access_grants', schema });
    await require('../migrations/20261211140000-support-access-grants').up(db.getQueryInterface());
    await require('../migrations/20261211140000-support-access-grants').up(db.getQueryInterface());
    [operator, owner, admin, member] = await Promise.all(['operator@support.example.test', 'owner@support.example.test', 'admin@support.example.test', 'member@support.example.test'].map(identity));
    org = await m.Organization.create({ name: 'Support Alpha', slug: 'support-alpha' }); other = await m.Organization.create({ name: 'Support Beta', slug: 'support-beta' });
    const memberships = {};
    for (const [user, membership_role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member']]) memberships[user.email] = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id, membership_role });
    const role = await m.Role.create({ organization_id: org.organization_id, role_key: 'staff', name: 'Staff' });
    const department = await m.Department.create({ organization_id: org.organization_id, name: 'Operations', code: 'OPS' });
    await m.HRProfile.create({ organization_id: org.organization_id, membership_id: memberships[member.email].membership_id, user_id: member.user_id, role_id: role.role_id, department_id: department.department_id, employee_id: 'EMP-7', job_title: 'Analyst', date_of_birth: '1990-01-02', browser_latitude: 6.5 });
    await m.Department.create({ organization_id: other.organization_id, name: 'Other tenant only', code: 'OTH' });
    const app = require('express')(); app.use(require('express').json());
    // Same audit composition as server.js.
    require('../utils/audit').installAuditing(m); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api/platform', require('../routes/platformRoutes'));
    app.use('/api/organizations', require('../routes/organizationRoutes'));
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); origin = `http://127.0.0.1:${server.address().port}`;
    await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', operator.email, '--reason', 'Disposable support fixture', '--apply'], { cwd: root });
    const enrollment = await call('/platform/mfa/enroll', 'POST', {});
    assert.equal((await call('/platform/mfa/confirm', 'POST', { code: require('./support/platformAuthenticator')(enrollment.data.secret) })).status, 200);
  });
  after(async () => {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    delete process.env.EMAIL_USER; delete process.env.EMAIL_PASS;
    await db.dropSchema(schema, { cascade: true }); await db.close();
  });

  test('only a platform operator with a reason can ask, and the owner is told', async () => {
    assert.equal((await call(`/platform/organizations/${org.organization_id}/support-access`, 'POST', { reason: 'Help' }, owner)).status, 403);
    assert.equal((await ask({})).code, 'AUDIT_REASON_REQUIRED');
    assert.equal((await ask({ reason: 'Debug leave', duration_minutes: 90 })).code, 'SUPPORT_ACCESS_DURATION_INVALID');
    const asked = await ask({ reason: 'Customer reported a broken leave balance', duration_minutes: 30 });
    assert.equal(asked.status, 201, JSON.stringify(asked)); assert.equal(asked.data.grant.status, 'pending');
    assert.equal((await ask({ reason: 'Again' })).code, 'SUPPORT_ACCESS_OPEN');
    assert.deepEqual(mail.map((message) => message.to), [owner.email], 'only owners are emailed');
    assert.match(mail[0].replacements.message, /broken leave balance/);
    assert.equal((await read(asked.data.grant.grant_id, 'people')).code, 'SUPPORT_ACCESS_INACTIVE', 'nothing is visible before approval');
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'support_access.requested' } }), 1, 'the request is in the customer audit log');
  });

  test('owner or admin approves read-only access for at most the requested time; every read is audited', async () => {
    const [grant] = (await call('/platform/support-access')).data.grants;
    assert.equal((await call(`/organizations/${org.organization_id}/support-access`, 'GET', undefined, member, org.organization_id)).status, 403, 'members cannot see or decide');
    assert.equal((await decide(grant.grant_id, 'approve', member)).status, 403);
    const listed = await call(`/organizations/${org.organization_id}/support-access`, 'GET', undefined, admin, org.organization_id);
    assert.equal(listed.data.grants[0].requested_by.email, operator.email);
    assert.equal((await decide(grant.grant_id, 'approve', admin, { duration_minutes: 45 })).code, 'SUPPORT_ACCESS_DURATION_INVALID', 'approval cannot extend the request');
    const approved = await decide(grant.grant_id, 'approve', admin, { duration_minutes: 20 });
    assert.equal(approved.status, 200, JSON.stringify(approved)); assert.equal(approved.data.grant.status, 'active');
    const window = new Date(approved.data.grant.expires_at).getTime() - new Date(approved.data.grant.decided_at).getTime(); assert.equal(window, 20 * 60000);
    assert.equal((await decide(grant.grant_id, 'approve', owner)).code, 'SUPPORT_ACCESS_DECIDED');

    const people = await read(grant.grant_id, 'people'); assert.equal(people.status, 200, JSON.stringify(people));
    const analyst = people.data.data.people.find((row) => row.user?.email === member.email);
    assert.equal(analyst.hr_profile.job_title, 'Analyst'); assert.equal(analyst.hr_profile.role.name, 'Staff');
    const text = JSON.stringify(people); assert.equal(text.includes('1990-01-02'), false); assert.equal(text.includes('browser_latitude'), false); assert.equal(text.includes('password'), false);
    const departments = await read(grant.grant_id, 'departments');
    assert.deepEqual(departments.data.data.departments.map((row) => row.name), ['Operations'], 'only the approving organization');
    assert.equal((await read(grant.grant_id, 'overview')).data.data.active_members, 3);
    assert.equal((await read(grant.grant_id, 'payroll')).code, 'SUPPORT_RESOURCE_UNKNOWN');
    assert.equal((await fetch(`${origin}/api/platform/support-access/${grant.grant_id}/people`, { method: 'PATCH', headers: { authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' }, body: '{}' })).status, 404, 'there are no write routes');
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'platform.support.read' } }), 3);
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'platform.support.approved' } }), 1, 'customer decisions reach the platform audit trail');
    const requested = await m.AuditLog.findOne({ where: { action: 'support_access.requested' } });
    assert.equal(requested.actor_user_id, null, 'operators are not members, so the organization log names them');
    assert.equal(requested.actor_name, operator.email); assert.equal(requested.changes.actor_identity_id, operator.user_id);
    assert.equal(await m.AuditLog.count({ where: { organization_id: org.organization_id, action: 'support_access.read' } }), 3, 'the customer sees each read');

    await m.SupportAccessGrant.update({ decided_at: new Date(Date.now() - 30 * 60000), expires_at: new Date(Date.now() - 10 * 60000) }, { where: { grant_id: grant.grant_id } });
    assert.equal((await read(grant.grant_id, 'people')).code, 'SUPPORT_ACCESS_INACTIVE', 'access ends at expiry without a scheduler');
    assert.equal((await call('/platform/support-access')).data.grants[0].status, 'expired');
  });

  test('customers reject or revoke at any time; operators can end their own access', async () => {
    const rejected = (await ask({ reason: 'Second look' })).data.grant;
    assert.equal((await decide(rejected.grant_id, 'reject', owner)).data.grant.status, 'rejected');
    const revoked = (await ask({ reason: 'Third look' })).data.grant;
    await decide(revoked.grant_id, 'approve', owner);
    assert.equal((await read(revoked.grant_id, 'overview')).status, 200);
    assert.equal((await decide(revoked.grant_id, 'revoke', admin)).data.grant.status, 'revoked');
    assert.equal((await read(revoked.grant_id, 'overview')).code, 'SUPPORT_ACCESS_INACTIVE');
    assert.equal((await decide(revoked.grant_id, 'revoke', admin)).code, 'SUPPORT_ACCESS_NOT_ACTIVE');
    const ended = (await ask({ reason: 'Fourth look' })).data.grant;
    await decide(ended.grant_id, 'approve', owner);
    assert.equal((await call(`/platform/support-access/${ended.grant_id}`, 'DELETE')).data.grant.status, 'revoked');
    assert.equal((await read(ended.grant_id, 'overview')).code, 'SUPPORT_ACCESS_INACTIVE');
    assert.equal((await call(`/organizations/${other.organization_id}/support-access/${ended.grant_id}/approve`, 'POST', {}, owner, other.organization_id)).status, 403, 'another organization cannot decide');
    await assert.rejects(m.SupportAccessGrant.create({ organization_id: org.organization_id, requested_by_user_id: operator.user_id, reason: 'x', duration_minutes: 61 }), /support_access_grants_duration_valid/);
  });
}
