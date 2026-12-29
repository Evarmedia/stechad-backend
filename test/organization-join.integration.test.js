// Organization join codes and approval-gated join requests (membership only).
process.env.PRODUCT_ACCESS_ENFORCED = 'true';
process.env.AUTH_SESSIONS_ENFORCED = 'false';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.MEMBERSHIP_TEST_DATABASE_URL;
if (!url) test('organization join requests HTTP/PostgreSQL (set MEMBERSHIP_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `join_http_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const path = require.resolve('../config/database'); require.cache[path] = { id: path, filename: path, loaded: true, exports: db };
  const models = require('../models');
  let server, origin, owner, admin, member, requester, unverified, otherOwner, orgA, orgB;
  const bearer = (user) => require('jsonwebtoken').sign({ user_id: user.user_id, session_version: user.session_version }, process.env.JWT_SECRET);
  const request = async (path, user, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(origin + path, { method, headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${bearer(user)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const join = (user, code) => request('/api/organizations/join-requests', user, { code });
  const enableCode = async (org, user = owner) => {
    const enabled = await request(`/api/organizations/${org.organization_id}/join-code`, user, { enabled: true }, 'PATCH');
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    return enabled.body.data.join_code;
  };
  before(async () => {
    process.env.TENANCY_ENFORCED = 'true';
    process.env.GOOGLE_CLIENT_ID = 'test-client'; process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    await db.createSchema(schema); await db.sync();
    // Real tenancy constraints, e.g. audit actors must be members of the audited organization.
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') });
    orgA = await models.Organization.create({ slug: 'join-a', name: 'Join A' });
    orgB = await models.Organization.create({ slug: 'join-b', name: 'Join B' });
    const user = (email, verified = true) => models.User.create({ email, password: 'Existing-pass123!', is_verified: verified });
    owner = await user('owner@join.test'); admin = await user('admin@join.test'); member = await user('member@join.test');
    requester = await user('requester@join.test'); unverified = await user('unverified@join.test', false); otherOwner = await user('other-owner@join.test');
    for (const [u, org, role] of [[owner, orgA, 'owner'], [admin, orgA, 'admin'], [member, orgA, 'member'], [otherOwner, orgB, 'owner']]) {
      await models.OrganizationMembership.create({ user_id: u.user_id, organization_id: org.organization_id, membership_role: role });
    }
    const express = require('express'); const app = express(); app.use(express.json());
    // Same audit composition as server.js.
    require('../utils/audit').installAuditing(models); app.use('/api', require('../utils/audit').auditContext);
    app.use('/api/organizations', require('../routes/organizationRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });

  test('only organization owners and admins can view, enable, rotate and disable the join code', async () => {
    const initial = await request(`/api/organizations/${orgA.organization_id}/join-code`, owner);
    assert.equal(initial.status, 200); assert.equal(initial.body.data.enabled, false); assert.equal(initial.body.data.join_code, null);
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-code`, member)).status, 403);
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-code`, member, { enabled: true }, 'PATCH')).status, 403);
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-code`, otherOwner)).status, 403);
    const code = await enableCode(orgA, admin);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const rotated = await request(`/api/organizations/${orgA.organization_id}/join-code/rotate`, owner, {});
    assert.equal(rotated.status, 200); assert.notEqual(rotated.body.data.join_code, code);
    assert.equal((await join(requester, code)).body.code, 'JOIN_CODE_INVALID');
    const audits = await models.AuditLog.findAll({ where: { organization_id: orgA.organization_id } });
    assert.ok(audits.some((a) => a.action === 'organization.join_code_rotated'));
    assert.ok(audits.every((a) => !JSON.stringify(a.changes || {}).includes(rotated.body.data.join_code.replace('-', ''))), 'audit entries must not store the code');
  });

  test('a code creates one pending request that grants no membership until an admin approves it', async () => {
    const code = (await request(`/api/organizations/${orgA.organization_id}/join-code`, owner)).body.data.join_code;
    const submitted = await join(requester, code.toLowerCase().replace('-', ' '));
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    assert.equal(submitted.body.data.request.status, 'pending'); assert.equal(submitted.body.data.request.organization.name, 'Join A');
    assert.equal(submitted.body.data.request.organization.organization_id, undefined, 'requester learns only the name before approval');
    const again = await join(requester, code);
    assert.equal(again.status, 200); assert.equal(again.body.data.request.request_id, submitted.body.data.request.request_id);
    assert.equal(await models.OrganizationMembership.count({ where: { organization_id: orgA.organization_id, user_id: requester.user_id } }), 0);
    const mine = await request('/api/organizations/join-requests', requester);
    assert.equal(mine.body.data.requests.length, 1);

    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-requests`, member)).status, 403);
    const pending = await request(`/api/organizations/${orgA.organization_id}/join-requests`, admin);
    assert.equal(pending.status, 200); assert.equal(pending.body.data.requests.length, 1);
    assert.equal(pending.body.data.requests[0].user.email, 'requester@join.test');
    const requestId = pending.body.data.requests[0].request_id;

    const foreign = await request(`/api/organizations/${orgB.organization_id}/join-requests/${requestId}/approve`, otherOwner, {});
    assert.equal(foreign.status, 404, 'another organization cannot decide this request');
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-requests/${requestId}/approve`, member, {})).status, 403);

    const approved = await request(`/api/organizations/${orgA.organization_id}/join-requests/${requestId}/approve`, admin, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const membership = await models.OrganizationMembership.findOne({ where: { organization_id: orgA.organization_id, user_id: requester.user_id } });
    assert.equal(membership.status, 'active'); assert.equal(membership.membership_role, 'member');
    assert.equal(await models.HRProfile.count({ where: { organization_id: orgA.organization_id, user_id: requester.user_id } }), 0);
    assert.equal(await models.ProductAssignment.count({ where: { organization_id: orgA.organization_id, membership_id: membership.membership_id } }), 0);
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-requests/${requestId}/approve`, admin, {})).status, 409);
    assert.equal((await join(requester, code)).body.code, 'ALREADY_MEMBER');
  });

  test('requests can be rejected or cancelled, and suspended members cannot bypass an administrator', async () => {
    const code = (await request(`/api/organizations/${orgA.organization_id}/join-code`, owner)).body.data.join_code;
    const second = await models.User.create({ email: 'second@join.test', password: 'Existing-pass123!', is_verified: true });
    const rejectedRequest = (await join(second, code)).body.data.request;
    const rejected = await request(`/api/organizations/${orgA.organization_id}/join-requests/${rejectedRequest.request_id}/reject`, owner, {});
    assert.equal(rejected.status, 200); assert.equal(rejected.body.data.request.status, 'rejected');
    const retry = await join(second, code); assert.equal(retry.status, 201);
    const cancelled = await request(`/api/organizations/join-requests/${retry.body.data.request.request_id}`, second, undefined, 'DELETE');
    assert.equal(cancelled.status, 200); assert.equal(cancelled.body.data.request.status, 'cancelled');
    assert.equal((await request(`/api/organizations/join-requests/${retry.body.data.request.request_id}`, requester, undefined, 'DELETE')).status, 404);

    await models.OrganizationMembership.update({ status: 'suspended' }, { where: { organization_id: orgA.organization_id, user_id: member.user_id } });
    assert.equal((await join(member, code)).body.code, 'MEMBERSHIP_SUSPENDED');
    await models.OrganizationMembership.update({ status: 'removed' }, { where: { organization_id: orgA.organization_id, user_id: member.user_id } });
    const rejoin = await join(member, code); assert.equal(rejoin.status, 201);
    assert.equal((await request(`/api/organizations/${orgA.organization_id}/join-requests/${rejoin.body.data.request.request_id}/approve`, owner, {})).status, 200);
    assert.equal((await models.OrganizationMembership.findOne({ where: { organization_id: orgA.organization_id, user_id: member.user_id } })).status, 'active');
  });

  test('disabled codes, unknown codes, suspended organizations and unverified identities are refused alike', async () => {
    const codeB = await enableCode(orgB, otherOwner);
    assert.equal((await join(unverified, codeB)).status, 403);
    assert.equal((await join(requester, 'ZZZZZ-ZZZZZ')).body.code, 'JOIN_CODE_INVALID');
    assert.equal((await join(requester, '')).status, 400);
    await orgB.update({ status: 'suspended' });
    assert.equal((await join(requester, codeB)).body.code, 'JOIN_CODE_INVALID');
    await orgB.update({ status: 'active' });
    assert.equal((await request(`/api/organizations/${orgB.organization_id}/join-code`, otherOwner, { enabled: false }, 'PATCH')).status, 200);
    const disabled = await join(requester, codeB); assert.equal(disabled.status, 404); assert.equal(disabled.body.code, 'JOIN_CODE_INVALID');
  });

  test('renaming a standard role refreshes everyone in that organization, any other change only the people who hold it', async () => {
    const events = require('../utils/events'), told = [], roles = {}, enforced = process.env.PRODUCT_ACCESS_ENFORCED;
    process.env.PRODUCT_ACCESS_ENFORCED = 'false'; // these organizations have HR profiles but no activated product
    for (const [org, key] of [[orgA, 'staff'], [orgA, 'project_manager'], [orgB, 'staff']]) roles[`${org.slug}:${key}`] = await models.Role.create({ organization_id: org.organization_id, role_key: key, name: `${key} at ${org.slug}` });
    for (const [user, org] of [[member, orgA], [otherOwner, orgB]]) {
      const membership = await models.OrganizationMembership.findOne({ where: { user_id: user.user_id, organization_id: org.organization_id } });
      await models.HRProfile.create({ organization_id: org.organization_id, membership_id: membership.membership_id, user_id: user.user_id, role_id: roles[`${org.slug}:staff`].role_id });
    }
    events.setRealtime({ to: (room) => ({ emit: (event) => { if (event === 'account_updated') told.push(room); } }) });
    // Events are sent after the commit, so wait a moment for them.
    const rename = async (role, values) => { told.length = 0; await role.update(values, { audit: false }); await new Promise((resolve) => setTimeout(resolve, 200)); return [...told]; };
    try {
      assert.deepEqual(await rename(roles['join-a:project_manager'], { name: 'Team Lead' }), [events.userRoom(member.user_id, orgA.organization_id)]);
      assert.deepEqual(await rename(roles['join-a:project_manager'], { description: 'Leads a team' }), [], 'nobody holds it');
      assert.deepEqual(await rename(roles['join-b:staff'], { description: 'Site crew' }), [events.userRoom(otherOwner.user_id, orgB.organization_id)]);
    } finally { events.setRealtime(undefined); if (enforced === undefined) delete process.env.PRODUCT_ACCESS_ENFORCED; else process.env.PRODUCT_ACCESS_ENFORCED = enforced; }
  });
}
