const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('product management HTTP/PostgreSQL (set PRODUCT_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `product_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 19).toString('base64');
  const models = require('../models'); let server, origin, owner, member, org, other, membership, legacyRole;
  const token = (user) => user.accessToken;
  async function request(path, body, method = body ? 'POST' : 'GET', user = owner, headers = {}) {
    const response = await fetch(origin + path, { method, headers: { authorization: `Bearer ${typeof user === 'string' ? user : token(user)}`, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...await response.json() };
  }
  const base = () => `/api/organizations/${org.organization_id}/products/hr`;
  before(async () => {
    await db.createSchema(schema); await db.sync();
    await require('../migrations/20261122100000-managed-auth-sessions').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122110000-explicit-platform-authority').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
    // Match deployment DDL defaults before exercising the public tenancy CLI.
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    const { execFile } = require('node:child_process');
    await require('node:util').promisify(execFile)(process.execPath, ['scripts/migrate-tenancy.js', '--database-url', url, '--schema', schema, '--apply'], { cwd: require('node:path').resolve(__dirname, '..'), env: process.env });
    org = await models.Organization.create({ slug: 'alpha', name: 'Alpha' }); other = await models.Organization.create({ slug: 'beta', name: 'Beta' });
    legacyRole = await models.Role.create({ organization_id: require('../services/tenancyInventory').STECHAD_ORGANIZATION_ID, role_key: 'staff', name: 'Legacy identity compatibility' });
    owner = await models.User.create({ email: 'owner@products.test', is_verified: true, role_id: legacyRole.role_id }); member = await models.User.create({ email: 'member@products.test', is_verified: true, role_id: legacyRole.role_id });
    owner.accessToken = (await require('../services/authSessions').createSession(owner)).token; member.accessToken = (await require('../services/authSessions').createSession(member)).token;
    await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: owner.user_id, membership_role: 'owner' });
    membership = await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: member.user_id });
    await models.OrganizationMembership.create({ organization_id: other.organization_id, user_id: owner.user_id, membership_role: 'owner' });
    const app = require('express')(); app.use(require('express').json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/platform', require('../routes/platformRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });
  test('organization manager without HR activates once concurrently without assigning anyone', async () => {
    const catalog = await request('/api/products'); assert.equal(catalog.status, 200); assert.equal(catalog.data.products.length, 4);
    const results = await Promise.all([request(base() + '/activate', {}), request(base() + '/activate', {})]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(results[0].data.activation.activation_id, results[1].data.activation.activation_id);
    assert.equal(results[0].data.roles.length, 5);
    const access = await request(base() + '/access'); assert.equal(access.status, 200); assert.equal(access.data.assignments.length, 0);
    const list = await request(`/api/organizations/${org.organization_id}/products`); assert.equal(list.data.products[0].can_access, false);
    assert.equal((await request(base() + '/activate', {}, 'POST', member)).status, 403);
    assert.equal((await request(base().replace('/hr', '/crm') + '/activate', {})).status, 409);
    assert.equal((await request(base() + '/activate', {}, 'POST', owner, { 'x-organization-id': other.organization_id })).status, 400);
  });
  test('explicit assignments align retained profiles, reject foreign roles and protect the last usable HR administrator', async () => {
    const access = (await request(base() + '/access')).data;
    const staff = access.roles.find((r) => r.role_key === 'staff'); const superadmin = access.roles.find((r) => r.role_key === 'super_admin');
    const ownMembership = access.members.find((m) => m.user_id === owner.user_id);
    assert.equal((await request(base() + '/assignments/' + ownMembership.membership_id, { role_id: superadmin.role_id, status: 'active' }, 'PUT')).status, 200);
    assert.equal((await request(base() + '/assignments/' + ownMembership.membership_id, { role_id: staff.role_id, status: 'active' }, 'PUT')).code, 'LAST_HR_ADMIN_REQUIRED');
    const assigned = await request(base() + '/assignments/' + membership.membership_id, { role_id: staff.role_id, status: 'active' }, 'PUT');
    assert.equal(assigned.status, 200, JSON.stringify(assigned));
    const list = await request(`/api/organizations/${org.organization_id}/products`, undefined, 'GET', member); assert.equal(list.data.products[0].can_access, true);
    const foreign = await request(`/api/organizations/${other.organization_id}/products/hr/activate`, {});
    assert.equal((await request(base() + '/assignments/' + membership.membership_id, { role_id: foreign.data.roles[0].role_id, status: 'active' }, 'PUT')).code, 'PRODUCT_ROLE_INVALID');
    assert.equal((await request(base() + '/assignments/' + membership.membership_id, { role_id: staff.role_id, status: 'revoked' }, 'PUT')).status, 200);
    assert.equal((await request(`/api/organizations/${org.organization_id}/products`, undefined, 'GET', member)).data.products[0].can_access, false);
    assert.equal((await request(base() + '/activate', {})).data.activation.status, 'active');
    assert.equal((await request(`/api/organizations/${org.organization_id}/products`, undefined, 'GET', member)).data.products[0].can_access, false, 'activation never resurrects revoked assignment');
    const custom = await request(base() + '/roles', { name: 'Payroll reviewer', permission_keys: ['approve_expenses', 'hr.staff'] });
    assert.equal(custom.status, 200); assert.equal(custom.data.role.is_system, false); assert.ok(custom.data.role.role_key.startsWith('custom_'));
    assert.equal((await request(base() + '/roles', { name: 'Unsafe', permission_keys: ['*'] })).status, 400);
    assert.equal((await request(base() + '/roles/' + superadmin.role_id, { permission_keys: ['hr.super_admin'] }, 'PATCH')).code, 'LAST_HR_ADMIN_REQUIRED');
  });

  test('new organizations get a role called Manager, from a new template version that touches no organization', async () => {
    const roles = (await request(base() + '/access')).data.roles; assert.equal(roles.find((r) => r.role_key === 'project_manager').name, 'Manager');
    const migrate = () => require('../migrations/20261229100000-manager-role-name').up(db.getQueryInterface());
    const latest = async () => (await models.Product.findByPk('hr')).template_version, versions = () => models.ProductRoleTemplate.findAll({ where: { product_key: 'hr' }, order: [['version', 'ASC']] });
    await migrate(); assert.equal(await latest(), 1, 'a new installation already has the name');
    const [first] = await versions(), current = structuredClone(first.roles), called = (name) => current.map((r) => (r.role_key === 'project_manager' ? { ...r, name } : r));
    await first.update({ roles: called('Site lead') }); await migrate(); assert.equal(await latest(), 1, 'a name someone chose is kept');
    await first.update({ roles: called('Project Manager') }); await migrate(); await migrate();
    assert.equal(await latest(), 2); assert.deepEqual((await versions()).map((row) => row.roles), [called('Project Manager'), current]);
    assert.deepEqual((await request(base() + '/access')).data.roles, roles);
    const later = await models.Organization.create({ slug: 'gamma', name: 'Gamma' }); await models.OrganizationMembership.create({ organization_id: later.organization_id, user_id: owner.user_id, membership_role: 'owner' });
    const activated = (await request(`/api/organizations/${later.organization_id}/products/hr/activate`, {})).data;
    assert.equal(activated.activation.template_version, 2); assert.equal(activated.roles.find((r) => r.role_key === 'project_manager').name, 'Manager');
    // Back to one version for the tests below.
    await models.ProductRoleTemplate.destroy({ where: { product_key: 'hr', version: 2 } }); await models.Product.update({ template_version: 1 }, { where: { product_key: 'hr' } }); await first.update({ roles: current });
  });

  test('MFA platform provisioning has no membership, versioned templates require preview and preserve unselected copies', async () => {
    const operator = await models.User.create({ email: 'platform@products.test', role_id: legacyRole.role_id, is_verified: true });
    const accessToken = (await require('../services/authSessions').createSession(operator)).token;
    const { execFile } = require('node:child_process');
    await require('node:util').promisify(execFile)(process.execPath, ['scripts/bootstrap-platform-super-admin.js', '--database-url', url, '--schema', schema, '--email', operator.email, '--reason', 'Disposable product HTTP fixture', '--apply'], { cwd: require('node:path').resolve(__dirname, '..'), env: process.env });
    const platform = (path, body, method = body ? 'POST' : 'GET') => request('/api/platform' + path, body, method, accessToken);
    assert.equal((await platform('/products')).code, 'MFA_SETUP_REQUIRED');
    const enrollment = await platform('/mfa/enroll', {});
    assert.equal((await platform('/mfa/confirm', { code: require('./support/platformAuthenticator')(enrollment.data.secret) })).status, 200);
    assert.equal((await platform('/products')).data.products.length, 4);
    const provision = await platform(`/organizations/${other.organization_id}/products/hr`, { status: 'active', reason: 'Manual free access' }, 'PUT');
    assert.equal(provision.status, 200, JSON.stringify(provision));
    const globalAudit = await platform('/audit-log?action=platform.product.provisioned'); assert.equal(globalAudit.data.entries.length, 1);
    assert.equal(globalAudit.data.entries[0].changes.organization_id, other.organization_id);
    const deniedTenant = await request(`/api/organizations/${other.organization_id}/products`, undefined, 'GET', accessToken); assert.equal(deniedTenant.status, 403);
    const templates = await platform('/products/hr/templates'); const v1 = templates.data.versions[0];
    const v2 = v1.roles.map((r) => r.template_key === 'staff' ? { ...r, name: 'Workforce member', description: 'Published staff guidance', permission_keys: ['hr.staff', 'submit_expenses', 'approve_expenses'] } : r);
    v2.push({ template_key: 'auditor', role_key: 'custom_auditor', name: 'Auditor', permission_keys: ['hr.staff'] });
    assert.equal((await platform('/products/hr/templates', { version: 2, roles: v2, reason: 'Publish reviewed defaults' })).status, 200);
    assert.equal((await platform('/products/hr/templates', { version: 2, roles: v2, reason: 'Cannot overwrite' })).status, 409);
    assert.equal((await platform('/products/crm', { status: 'available', self_service: true, reason: 'No implementation' }, 'PATCH')).status, 400);
    const access = (await request(base() + '/access')).data; const staff = access.roles.find((r) => r.role_key === 'staff');
    assert.equal((await request(base() + '/roles/' + staff.role_id, { name: 'Local staff', description: 'Local staff guidance' }, 'PATCH')).status, 200);
    const preview = await request(base() + '/template-preview'); assert.equal(preview.data.latest_version, 2); assert.equal(preview.data.additions[0].template_key, 'auditor');
    const change = preview.data.changes.find((r) => r.role_id === staff.role_id); assert.equal(change.current.name, 'Local staff'); assert.equal(change.proposed.name, 'Workforce member');
    assert.equal(change.current.description, 'Local staff guidance'); assert.equal(change.proposed.description, 'Published staff guidance');
    const adoptBody = { version: 2, role_ids: [staff.role_id], add_missing: true, expected_revisions: { [staff.role_id]: change.revision } };
    assert.equal((await request(base() + '/roles/' + staff.role_id, { name: 'Concurrent edit' }, 'PATCH')).status, 200);
    assert.equal((await request(base() + '/template-adoptions', adoptBody)).code, 'PRODUCT_TEMPLATE_PREVIEW_STALE');
    const fresh = (await request(base() + '/template-preview')).data.changes.find((r) => r.role_id === staff.role_id); adoptBody.expected_revisions[staff.role_id] = fresh.revision;
    const adopted = await request(base() + '/template-adoptions', adoptBody); assert.equal(adopted.status, 200, JSON.stringify(adopted));
    assert.equal(adopted.data.roles.find((r) => r.role_id === staff.role_id).name, 'Workforce member');
    assert.equal(adopted.data.roles.find((r) => r.role_id === staff.role_id).description, 'Published staff guidance');
    assert.equal(adopted.data.roles.find((r) => r.template_key === 'auditor').is_system, false);
    assert.equal(adopted.data.roles.find((r) => r.role_key === 'admin').template_version, 1);
    const otherRoles = (await request(`/api/organizations/${other.organization_id}/products/hr/access`)).data.roles;
    assert.equal(otherRoles.find((r) => r.role_key === 'staff').name, 'Staff'); assert.equal(otherRoles.some((r) => r.template_key === 'auditor'), false);
    const auditor = adopted.data.roles.find((r) => r.template_key === 'auditor');
    assert.equal((await request(base() + '/roles/' + auditor.role_id, { name: 'Local auditor', description: 'Keep local review rules', permission_keys: ['approve_expenses'] }, 'PATCH')).status, 200);
    const custom = (await request(base() + '/access')).data.roles.find((r) => r.template_key == null && !r.is_system);
    const v3 = v2.map((r) => r.template_key === 'auditor' ? { ...r, role_key: 'custom_auditor_revised', name: 'Revised auditor', description: 'New auditor default', permission_keys: ['hr.admin'] } : r);
    v3.push({ template_key: 'reviewer', role_key: 'custom_reviewer', name: 'Reviewer', description: 'Review records', permission_keys: ['hr.staff'] });
    assert.equal((await platform('/products/hr/templates', { version: 3, roles: v3, reason: 'Revise optional defaults' })).status, 200);
    const nextPreview = (await request(base() + '/template-preview')).data;
    assert.deepEqual(nextPreview.additions.map((r) => r.template_key), ['reviewer']);
    assert.equal(nextPreview.additions[0].description, 'Review records');
    const added = await request(base() + '/template-adoptions', { version: 3, role_ids: [], add_missing: true });
    assert.equal(added.status, 200, JSON.stringify(added));
    assert.equal(added.data.roles.filter((r) => r.template_key === 'auditor').length, 1, 'add missing does not duplicate an existing template copy after its default role key changes');
    const kept = added.data.roles.find((r) => r.role_id === auditor.role_id);
    assert.equal(kept.name, 'Local auditor'); assert.equal(kept.description, 'Keep local review rules'); assert.deepEqual(kept.permission_keys, ['approve_expenses']); assert.equal(kept.template_version, 2);
    assert.deepEqual(added.data.roles.find((r) => r.role_id === custom.role_id), custom);
    assert.equal(added.data.roles.find((r) => r.template_key === 'reviewer').description, 'Review records');
    const unchangedOther = (await request(`/api/organizations/${other.organization_id}/products/hr/access`)).data.roles;
    assert.deepEqual(unchangedOther, otherRoles);
    assert.equal((await platform(`/organizations/${org.organization_id}/products/hr`, { status: 'suspended', reason: 'Temporary operational suspension' }, 'PUT')).status, 200);
    assert.equal((await request(base() + '/activate', {})).code, 'PRODUCT_SUSPENDED');
    assert.equal((await request(`/api/organizations/${org.organization_id}/products`)).data.products[0].can_access, false);
    assert.equal((await platform(`/organizations/${org.organization_id}/products/hr`, { status: 'active', reason: 'Restore explicit activation' }, 'PUT')).status, 200);
    assert.equal((await request(base() + '/access')).data.roles.find((r) => r.role_id === staff.role_id).name, 'Workforce member');
  });

  test('role persona metadata is immutable and concurrent revocations retain one administrator', async () => {
    const access = (await request(base() + '/access')).data;
    const staff = access.roles.find((r) => r.role_key === 'staff'); const admin = access.roles.find((r) => r.role_key === 'super_admin');
    assert.equal((await request(base() + '/roles/' + staff.role_id, { name: 'Renamed', role_key: 'super_admin' }, 'PATCH')).status, 400);
    const own = access.members.find((m) => m.user_id === owner.user_id);
    assert.equal((await request(base() + '/assignments/' + membership.membership_id, { role_id: admin.role_id, status: 'active' }, 'PUT')).status, 200);
    const results = await Promise.all([own.membership_id, membership.membership_id].map((id) => request(base() + '/assignments/' + id, { role_id: admin.role_id, status: 'revoked' }, 'PUT')));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await request(base() + '/access')).data.assignments.filter((a) => a.status === 'active' && a.role_id === admin.role_id).length, 1);
  });

}
