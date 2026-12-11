// Compatibility writers retain old HR endpoints while using product roles as
// their single authority. Request payloads cannot select trusted authority.
const db = require('../config/database');
const { randomUUID } = require('node:crypto');
const { getTenantContext, revalidateTenantContext, getHRIdentity } = require('./tenantContext');
const { normalizeProductPermissions, catalog } = require('./hrProductPermissions');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
async function lockActor(transaction, permission) {
  const tenant = getTenantContext();
  await require('../models').Organization.findByPk(tenant.organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  const context = await revalidateTenantContext(tenant, { transaction });
  if (!await require('../utils/permissions').hasPermission(getHRIdentity({ user_id: tenant.userId }, context), permission, { transaction })) throw fail('HR role management permission is required', 403);
  return context;
}
async function audit(context, action, id, changes, transaction) {
  await require('../models').AuditLog.create({ organization_id: context.organizationId, actor_user_id: context.userId, action, target_type: 'ProductAccess', target_id: id, changes: { product_key: 'hr', ...changes } }, { transaction });
}
async function editRole(actor, roleId, input) {
  if (roleId) require('./productAccess').uuid(roleId);
  return db.transaction(async (transaction) => {
    const context = await lockActor(transaction, 'hr.super_admin');
    const { Role } = require('../models');
    if (['role_key', 'is_system', 'organization_id', 'product_key', 'template_key', 'template_version', 'permissions_managed'].some((key) => input[key] !== undefined)) throw fail('Product role metadata cannot be changed');
    const values = {};
    if (!roleId || input.name !== undefined) values.name = require('./productAccess').text(input.name, 100);
    if (input.description !== undefined) values.description = require('./productAccess').text(input.description, 1000, true);
    if (!roleId || input.permission_keys !== undefined) values.permission_keys = normalizeProductPermissions(!roleId && input.permission_keys === undefined ? [] : input.permission_keys);
    if (!Object.keys(values).length) throw fail('A role change is required');
    let role;
    if (roleId) {
      role = await Role.findOne({ where: { organization_id: context.organizationId, product_key: 'hr', role_id: roleId }, transaction });
      if (!role) throw fail('Role not found', 404);
      if (values.permission_keys) await require('./productAccess').assertAdminSurvives(context.organizationId, { roleOverride: { role_id: roleId, permissions_managed: true, permission_keys: values.permission_keys }, transaction });
      await role.update({ ...values, permissions_managed: true }, { transaction, audit: false });
    } else role = await Role.create({ ...values, role_key: `custom_${randomUUID().replaceAll('-', '')}`, organization_id: context.organizationId, product_key: 'hr', permissions_managed: true, is_system: false }, { transaction, audit: false });
    await audit(context, 'product.role.updated', role.role_id, { changed_fields: Object.keys(values) }, transaction);
    return role;
  });
}
async function deleteRole(roleId) {
  require('./productAccess').uuid(roleId);
  return db.transaction(async (transaction) => {
    const context = await lockActor(transaction, 'hr.super_admin');
    const { Role, ProductAssignment, HRProfile, Invite } = require('../models');
    const role = await Role.findOne({ where: { role_id: roleId, organization_id: context.organizationId, product_key: 'hr' }, transaction });
    if (!role) throw fail('Role not found', 404);
    if (role.is_system) throw fail('System roles cannot be deleted', 409);
    for (const model of [ProductAssignment, HRProfile, Invite]) if (await model.unscoped().count({ where: { organization_id: context.organizationId, role_id: roleId }, transaction })) throw fail('Role is retained by assignments, profiles or invitations', 409);
    await role.destroy({ transaction, audit: false }); await audit(context, 'product.role.deleted', roleId, {}, transaction);
  });
}
async function matrixRows() {
  const { Role, RolePermission } = require('./hrModels');
  const roles = await Role.findAll();
  return (await RolePermission.findAll({ order: [['name', 'ASC']] })).map((row) => {
    const data = row.get({ plain: true });
    for (const key of ['super_admin', 'admin', 'project_manager', 'staff']) data[key] = Boolean(roles.find((r) => r.role_key === key)?.permission_keys.includes(row.permission_key));
    return data;
  });
}
async function setMatrix(permissionId, input) {
  require('./productAccess').uuid(permissionId);
  return db.transaction(async (transaction) => {
    const context = await lockActor(transaction, 'hr.admin');
    if (input.super_admin !== undefined && !await require('../utils/permissions').hasPermission(getHRIdentity({ user_id: context.userId }, context), 'hr.super_admin', { transaction })) throw fail('Protected HR role management is required', 403);
    const { Role, RolePermission } = require('../models');
    const row = await RolePermission.findOne({ where: { organization_id: context.organizationId, role_permission_id: permissionId }, transaction });
    if (!row || !require('../utils/permissions').catalog.some((p) => p.permission_key === row.permission_key)) throw fail('Permission not found', 404);
    const values = {};
    for (const key of ['super_admin', 'admin', 'project_manager', 'staff']) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== 'boolean') throw fail('Permission settings must be boolean');
      const role = await Role.findOne({ where: { organization_id: context.organizationId, product_key: 'hr', role_key: key }, transaction });
      if (!role) throw fail('The HR role is unavailable', 409);
      const grants = role.permission_keys.filter((p) => p !== row.permission_key); if (input[key]) grants.push(row.permission_key);
      await role.update({ permission_keys: normalizeProductPermissions(grants), permissions_managed: true }, { transaction, audit: false }); values[key] = input[key];
    }
    if (!Object.keys(values).length) throw fail('A permission change is required');
    await row.update(values, { transaction, audit: false }); await audit(context, 'product.role.matrix_updated', row.role_permission_id, values, transaction);
    return row;
  });
}
module.exports = { editRole, deleteRole, matrixRows, setMatrix, catalog };
