const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('HR enforcement HTTP/PostgreSQL', { skip: true }, () => {});
else {
  process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = 'product-enforcement-test'; process.env.JWT_REFRESH_SECRET = 'product-refresh-test';
  const { Sequelize } = require('sequelize');
  const schema = `product_enforcement_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema; db.afterDefine((m) => { m.options.schema = schema; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  const messages = []; const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async (message) => messages.push(message) };
  const m = require('../models'); let server, origin, org, owner, staff, ownerMembership, staffMembership, staffRole;
  async function request(path, body, method = body ? 'POST' : 'GET', actor = owner, organizationId = org.organization_id) {
    const response = await fetch(origin + path, { method, headers: { ...(actor ? { authorization: `Bearer ${actor.token}` } : {}), 'content-type': 'application/json', 'x-organization-id': organizationId }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  const base = () => `/api/organizations/${org.organization_id}/products/hr`;
  before(async () => {
    await db.createSchema(schema); await db.sync();
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122130000-hr-product-access-cutover').up(db.getQueryInterface(), Sequelize);
    org = await m.Organization.create({ slug: 'enforced', name: 'Enforced' });
    const identityRole = await m.Role.create({ organization_id: org.organization_id, role_key: 'legacy_identity', name: 'Identity compatibility', permission_keys: [] });
    for (const [name, membership_role] of [['owner', 'owner'], ['staff', 'member']]) {
      const user = await m.User.create({ email: name + '@enforcement.test', is_verified: true, role_id: identityRole.role_id });
      user.token = (await require('../services/authSessions').createSession(user)).token;
      const membership = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id, membership_role });
      if (name === 'owner') { owner = user; ownerMembership = membership; } else { staff = user; staffMembership = membership; }
    }
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/admin', require('../routes/adminRoutes')); app.use('/api/projects', require('../routes/projectRoutes')); app.use('/api/staff', require('../routes/staffRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes')); app.use('/api/auth', require('../routes/authRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((r) => server.close(r)); await db.dropSchema(schema, { cascade: true }); await db.close(); });
  test('HR profile is insufficient; management stays available and explicit assignment enables finite live capabilities', async () => {
    const activated = await request(base() + '/activate', {}); assert.equal(activated.status, 200);
    staffRole = activated.data.roles.find((r) => r.role_key === 'staff');
    await m.HRProfile.create({ organization_id: org.organization_id, membership_id: staffMembership.membership_id, user_id: staff.user_id, role_id: staffRole.role_id });
    assert.equal((await request('/api/staff/holidays', undefined, 'GET', staff)).code, 'PRODUCT_ASSIGNMENT_REQUIRED');
    assert.equal((await request(base() + '/access')).status, 200);
    assert.equal((await request(base() + '/assignments/' + staffMembership.membership_id, { role_id: staffRole.role_id, status: 'active' }, 'PUT')).status, 200);
    assert.equal((await request('/api/staff/holidays', undefined, 'GET', staff)).status, 200);
    const custom = await request(base() + '/roles', { name: 'Role librarian', permission_keys: ['hr.admin', 'hr.super_admin'] }); assert.equal(custom.status, 200);
    await request(base() + '/assignments/' + staffMembership.membership_id, { role_id: custom.data.role.role_id, status: 'active' }, 'PUT');
    assert.equal((await request('/api/admin/roles', undefined, 'GET', staff)).status, 200, 'custom Staff persona receives explicit admin role capability');
    const me = await request('/api/auth/me', undefined, 'GET', staff); assert.equal(me.data.user.role_details.permissions_managed, true); assert.equal(me.data.user.effective_permissions.includes('*'), false);
    await request(base() + '/roles/' + custom.data.role.role_id, { permission_keys: [] }, 'PATCH');
    assert.equal((await request('/api/admin/roles', undefined, 'GET', staff)).status, 403);
    await request(base() + '/assignments/' + staffMembership.membership_id, { role_id: custom.data.role.role_id, status: 'revoked' }, 'PUT');
    assert.equal((await request('/api/staff/holidays', undefined, 'GET', staff)).code, 'PRODUCT_ASSIGNMENT_REQUIRED');
    const identity = await request('/api/auth/me', undefined, 'GET', staff); assert.equal(identity.status, 200); assert.equal(identity.data.user.role, null);
  });
  test('custom project capabilities govern real routes and preserve creator/resource restrictions', async () => {
    const custom = await request(base() + '/roles', { name: 'Project supervisor', permission_keys: ['hr.projects.manage_all'] });
    await request(base() + '/assignments/' + staffMembership.membership_id, { role_id: custom.data.role.role_id, status: 'active' }, 'PUT');
    const foreign = await m.Project.create({ organization_id: org.organization_id, title: 'Other creator', created_by_user_id: owner.user_id });
    assert.equal((await request('/api/projects/' + foreign.projects_id, undefined, 'GET', staff)).status, 200);
    await request(base() + '/roles/' + custom.data.role.role_id, { permission_keys: ['create_projects'] }, 'PATCH');
    assert.equal((await request('/api/projects/' + foreign.projects_id, undefined, 'GET', staff)).status, 403);
    const own = await request('/api/projects', { title: 'Own creation' }, 'POST', staff); assert.equal(own.status, 201);
    assert.equal((await request('/api/projects/' + own.data.projects_id, { status: 'completed' }, 'PUT', staff)).status, 403);
    assert.equal((await request('/api/projects/' + own.data.projects_id, { title: 'Own changed' }, 'PUT', staff)).status, 200);
  });

  test('generic organization and membership invitations confer no HR profile or assignment', async () => {
    process.env.ENABLE_ORGANIZATION_CREATION = 'true';
    const created = await request('/api/organizations', { name: 'Membership only', slug: 'membership-only' }); assert.equal(created.status, 201);
    const id = created.data.organization.organization_id;
    assert.equal(await m.HRProfile.count({ where: { organization_id: id } }), 0);
    assert.equal((await request(`/api/organizations/${id}/invitations`, { email: 'new-member@enforcement.test', first_name: 'New' })).status, 400, 'select the newly created organization before its management request');
    const invitation = await request(`/api/organizations/${id}/invitations`, { email: 'new-member@enforcement.test', first_name: 'New' }, 'POST', owner, id); assert.equal(invitation.status, 201, JSON.stringify(invitation));
    const token = new URL(messages.at(-1).replacements.url).searchParams.get('token');
    const accepted = await request('/api/auth/accept-invite/' + token, { password: 'Membership-only-123!', confirm_password: 'Membership-only-123!' }, 'POST', null); assert.equal(accepted.status, 201, JSON.stringify(accepted));
    assert.equal(await m.HRProfile.count({ where: { organization_id: id } }), 0); assert.equal(await m.ProductAssignment.count({ where: { organization_id: id } }), 0);
    const joined = await m.User.unscoped().findOne({ where: { email: 'new-member@enforcement.test' } }); assert.equal(joined.role_id, null);
  });

  test('legacy role editor and matrix use the authoritative managed grants and role edits align assignments', async () => {
    const access = (await request(base() + '/access')).data;
    const highest = access.roles.find((r) => r.role_key === 'super_admin');
    await request(base() + '/assignments/' + ownerMembership.membership_id, { role_id: highest.role_id, status: 'active' }, 'PUT');
    const created = await request('/api/admin/roles', { name: 'Legacy role editor', permission_keys: ['hr.staff', 'approve_expenses'] }); assert.equal(created.status, 201, JSON.stringify(created));
    const row = await m.RolePermission.create({ organization_id: org.organization_id, permission_key: 'approve_expenses', name: 'Expenses', staff: false, admin: true });
    assert.equal((await request('/api/admin/role-permissions/' + row.role_permission_id, { staff: true }, 'PUT')).status, 200);
    const roles = (await request(base() + '/access')).data.roles; assert.equal(roles.find((r) => r.role_id === staffRole.role_id).permission_keys.includes('approve_expenses'), true);
    const change = await request('/api/admin/workforce/users/' + staff.user_id, { role_id: created.data.role_id }, 'PUT'); assert.equal(change.status, 200, JSON.stringify(change));
    const assignment = (await request(base() + '/access')).data.assignments.find((a) => a.membership_id === staffMembership.membership_id); assert.equal(assignment.role_id, created.data.role_id);
    const me = await request('/api/auth/me', undefined, 'GET', staff); assert.equal(me.data.user.effective_permissions.includes('approve_expenses'), true);
  });

  test('deliberate HR invitations enroll once and an older pending invite cannot resurrect a revoked assignment', async () => {
    const invited = await request('/api/admin/workforce/invite', { email: 'hr-invite@enforcement.test', first_name: 'HR', role: 'staff' }); assert.equal(invited.status, 201, JSON.stringify(invited));
    const firstToken = new URL(messages.at(-1).replacements.url).searchParams.get('token');
    const accepted = await request('/api/auth/accept-invite/' + firstToken, { password: 'HR-enrollment-123!', confirm_password: 'HR-enrollment-123!' }, 'POST', null); assert.equal(accepted.status, 201, JSON.stringify(accepted));
    const login = await request('/api/auth/login', { email: 'hr-invite@enforcement.test', password: 'HR-enrollment-123!' }, 'POST', null); assert.equal(login.status, 200);
    const invitee = { token: login.data.token };
    assert.equal((await request('/api/staff/holidays', undefined, 'GET', invitee)).status, 200);
    const memberId = accepted.data.membership_id;
    assert.equal((await request(`/api/organizations/${org.organization_id}/members/${memberId}`, { status: 'removed' }, 'PATCH')).status, 200);
    assert.equal((await request('/api/admin/workforce/invite', { email: 'hr-invite@enforcement.test', first_name: 'HR', role: 'staff' })).status, 201);
    const pendingToken = new URL(messages.at(-1).replacements.url).searchParams.get('token');
    assert.equal((await request(base() + '/assignments/' + memberId, { role_id: staffRole.role_id, status: 'revoked' }, 'PUT')).status, 200);
    const restored = await request('/api/auth/accept-invite/' + pendingToken, {}, 'POST', invitee); assert.equal(restored.status, 409, JSON.stringify(restored)); assert.equal(restored.code, 'PRODUCT_ASSIGNMENT_REVOKED');
    assert.equal((await request(base() + '/access')).data.assignments.find((a) => a.membership_id === memberId).status, 'revoked');
  });

  test('all retained HR personas use explicit grants, including a superadmin with no wildcard', async () => {
    const access = (await request(base() + '/access')).data;
    for (const roleKey of ['super_admin','admin','project_manager','talent','staff']) {
      const role = access.roles.find((r) => r.role_key === roleKey);
      const user = await m.User.create({ email: roleKey + '@parity.test', is_verified: true }); user.token = (await require('../services/authSessions').createSession(user)).token;
      const member = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id });
      if (roleKey === 'project_manager') await m.ProjectManager.create({ organization_id: org.organization_id, user_id: user.user_id });
      if (roleKey === 'talent') await m.Talent.create({ organization_id: org.organization_id, user_id: user.user_id });
      const assigned = await request(base() + '/assignments/' + member.membership_id, { role_id: role.role_id, status: 'active' }, 'PUT'); assert.equal(assigned.status, 200, JSON.stringify(assigned));
      assert.equal((await request('/api/staff/holidays', undefined, 'GET', user)).status, 200);
      assert.equal((await request('/api/admin/roles', undefined, 'GET', user)).status, roleKey === 'super_admin' ? 200 : 403);
      if (roleKey === 'super_admin') {
        assert.equal((await request('/api/projects', undefined, 'GET', user)).status, 200, 'superadmin all-project grant does not require PM employment');
        const me = (await request('/api/auth/me', undefined, 'GET', user)).data.user; assert.equal(me.effective_permissions.includes('*'), false); assert.equal(me.effective_permissions.includes('hr.users.manage_protected'), true);
      }
      if (roleKey === 'admin') {
        assert.equal((await request(base() + '/roles/' + role.role_id, { permission_keys: [] }, 'PATCH')).status, 200);
        assert.equal((await request('/api/admin/users', undefined, 'GET', user)).status, 403, 'admin persona cannot bypass removed capabilities');
      }
    }
  });
  test('public jobs remain allowlisted publications only while HR activation is active', async () => {
    await m.Job.create({ organization_id: org.organization_id, posted_by: owner.user_id, title: 'Public role', company: 'Example', location: 'Remote', description: 'Public description', status: 'active' });
    const published = await request('/api/jobs?organization_slug=enforced', undefined, 'GET', null); assert.equal(published.status, 200); assert.equal(published.data.jobs.length, 1); assert.equal(published.data.jobs[0].posted_by, undefined);
    await m.OrganizationProduct.update({ status: 'suspended' }, { where: { organization_id: org.organization_id } });
    assert.equal((await request('/api/jobs?organization_slug=enforced', undefined, 'GET', null)).status, 404);
    await m.OrganizationProduct.update({ status: 'active' }, { where: { organization_id: org.organization_id } });
  });

}
