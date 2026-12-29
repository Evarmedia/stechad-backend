const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.PRODUCT_TEST_DATABASE_URL;
if (!url) test('HR cutover public command/PostgreSQL', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `product_cutover_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  const m = require('../models'); let org, role, user, profile, originalPassword;
  const command = async (mode, allowReportErrors = false) => {
    try { return JSON.parse((await execute(process.execPath, ['scripts/migrate-product-access.js', `--${mode}`, '--database-url', url, '--schema', schema], { cwd: require('node:path').resolve(__dirname, '..') })).stdout); }
    catch (error) { if (allowReportErrors && error.stdout) return JSON.parse(error.stdout); throw error; }
  };
  before(async () => {
    await db.createSchema(schema); await db.sync();
    org = await m.Organization.create({ slug: 'retained', name: 'Retained' });
    role = await m.Role.create({ organization_id: org.organization_id, role_key: 'admin', name: 'Our administrator', is_system: true });
    user = await m.User.create({ role_id: role.role_id, email: 'cutover@example.test', password: 'Retained-secret-123' }); originalPassword = (await m.User.unscoped().findByPk(user.user_id)).password;
    const member = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id });
    profile = await m.HRProfile.create({ organization_id: org.organization_id, membership_id: member.membership_id, user_id: user.user_id, role_id: role.role_id, job_title: 'Preserved', workforce_permissions: ['create_projects'] });
    await m.RolePermission.create({ organization_id: org.organization_id, permission_key: 'approve_expenses', name: 'Expenses', admin: false });
    await require('../migrations/20261122120000-product-access').up(db.getQueryInterface(), Sequelize);
  });
  after(async () => { await db.dropSchema(schema, { cascade: true }); await db.close(); });
  test('explicit cutover preserves HR state and reruns never resurrect access or infer new profiles', async () => {
    await require('../migrations/20261122130000-hr-product-access-cutover').up(db.getQueryInterface(), Sequelize);
    const dry = await command('dry-run'); assert.equal(dry.completed, false); assert.equal(dry.inventory.profiles, 1); assert.equal(await m.ProductAssignment.count(), 0);
    assert.equal((await command('apply')).ok, true);
    await role.reload(); assert.equal(role.name, 'Our administrator'); assert.equal(role.permissions_managed, true); assert.equal(role.permission_keys.includes('hr.admin'), true); assert.equal(role.permission_keys.includes('approve_expenses'), false);
    const assignment = await m.ProductAssignment.findOne(); assert.equal(assignment.role_id, role.role_id);
    await assignment.update({ status: 'revoked' }); await m.OrganizationProduct.update({ status: 'suspended' }, { where: { organization_id: org.organization_id } });
    await role.update({ name: 'Customized', permission_keys: ['hr.staff'] });
    const later = await m.User.create({ email: 'later@example.test', role_id: role.role_id });
    const member = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: later.user_id });
    await m.HRProfile.create({ organization_id: org.organization_id, membership_id: member.membership_id, user_id: later.user_id, role_id: role.role_id });
    assert.equal((await command('apply')).ok, true); assert.equal((await command('verify')).ok, true);
    assert.equal(await m.ProductAssignment.count(), 1); assert.equal((await assignment.reload()).status, 'revoked'); assert.equal((await m.OrganizationProduct.findOne()).status, 'suspended'); assert.equal((await role.reload()).name, 'Customized'); assert.deepEqual(role.permission_keys, ['hr.staff']);
    assert.equal((await m.User.unscoped().findByPk(user.user_id)).password, originalPassword); assert.equal((await profile.reload()).job_title, 'Preserved'); assert.deepEqual(profile.workforce_permissions, ['create_projects']); assert.equal(await m.PlatformRoleGrant.count(), 0);
    await require('../seeders/roles').seedSystemRoles({ organizationId: org.organization_id });
    assert.equal((await role.reload()).name, 'Customized', 'startup role migration retains managed custom names');

    const older = await m.Role.findOne({ where: { organization_id: org.organization_id, role_key: 'project_manager' } }); assert.equal(older.name, 'Manager');
    await older.update({ name: 'Project Manager', permissions_managed: false }); await require('../seeders/roles').seedSystemRoles({ organizationId: org.organization_id });
    assert.equal((await older.reload()).name, 'Project Manager', 'the new default name is for new roles only'); await older.update({ permissions_managed: true });

    const changedRole = await m.Role.create({ organization_id: org.organization_id, role_key: 'custom_hr_role', name: 'Custom HR role', permissions_managed: true, permission_keys: ['hr.staff'] });
    await db.query(`UPDATE "${schema}"."hr_profiles" SET role_id=$1 WHERE hr_profile_id=$2`, { bind: [changedRole.role_id, profile.hr_profile_id] });
    const mismatch = await command('verify', true);
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.errors.some((error) => /role mismatch/i.test(error)));
    assert.equal((await profile.reload()).role_id, changedRole.role_id);
    assert.equal((await assignment.reload()).role_id, role.role_id, 'verification must not repair the assignment');

    await db.query(`UPDATE "${schema}"."product_assignments" SET role_id=$1 WHERE assignment_id=$2`, { bind: [changedRole.role_id, assignment.assignment_id] });
    assert.equal((await command('verify')).ok, true, 'aligned role changes are not compared to the frozen snapshot');
  });
}
