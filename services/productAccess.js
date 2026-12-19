const { Op } = require('sequelize');
const { randomUUID } = require('node:crypto');
const db = require('../config/database');
const { Product, ProductRoleTemplate, OrganizationProduct, ProductAssignment, Organization, OrganizationMembership, HRProfile, Role, User, Talent, ProjectManager } = require('../models');
const { catalog, normalizeProductPermissions } = require('./hrProductPermissions');
const platform = require('./platformAuthorization');
const fail = platform.fail;
const uuid = (value) => { if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw fail(400, 'PRODUCT_IDENTIFIER_INVALID'); return value; };
function productKey(key, executable = false) { if (!['hr', 'crm', 'finance', 'projects'].includes(key)) throw fail(404, 'PRODUCT_NOT_FOUND'); if (executable && key !== 'hr') throw fail(409, 'PRODUCT_UNAVAILABLE'); return key; }
const roleView = (role) => Object.fromEntries(['role_id', 'role_key', 'name', 'description', 'permission_keys', 'template_key', 'template_version', 'is_system', 'permissions_managed', 'product_key'].map((key) => [key, role[key]]));
const assignmentView = (row) => row ? Object.fromEntries(['assignment_id', 'membership_id', 'user_id', 'role_id', 'status'].map((key) => [key, row[key]])) : null;
const activationView = (row) => row ? Object.fromEntries(['activation_id', 'status', 'source', 'eligibility', 'template_version'].map((key) => [key, row[key]])) : null;
const catalogView = (row) => Object.fromEntries(['product_key', 'name', 'description', 'status', 'self_service', 'template_version'].map((key) => [key, row[key]]));
async function requireMember(userId, organizationId, { transaction, manage = false } = {}) {
  uuid(organizationId);
  const user = await User.unscoped().findByPk(userId, { transaction });
  const org = await Organization.findByPk(organizationId, { transaction });
  const member = await OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: userId, status: 'active' }, transaction });
  if (!user?.is_active || user.deleted_at || !org || org.status !== 'active' || !member) throw fail(403, 'MEMBERSHIP_UNAVAILABLE');
  if (manage && !['owner', 'admin'].includes(member.membership_role)) throw fail(403, 'PRODUCT_MANAGEMENT_DENIED');
  return member;
}
async function lockOrganization(organizationId, transaction) {
  uuid(organizationId); const org = await Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!org || org.status !== 'active') throw fail(403, 'ORGANIZATION_UNAVAILABLE'); return org;
}
async function audit(actor, organizationId, action, targetId, changes, transaction) {
  await require('../models').AuditLog.create({ organization_id: organizationId, actor_user_id: actor?.user_id || null, actor_name: actor?.email || null, action, target_type: 'ProductAccess', target_id: targetId, changes: { product_key: 'hr', ...changes } }, { transaction });
}
async function rolesFor(organizationId, transaction) { return Role.findAll({ where: { organization_id: organizationId, product_key: 'hr' }, order: [['role_key', 'ASC']], transaction }); }
async function listCatalog(transaction) { return (await Product.findAll({ transaction, order: [['created_at', 'ASC'], ['product_key', 'ASC']] })).map(catalogView).sort((a, b) => ['hr', 'crm', 'finance', 'projects'].indexOf(a.product_key) - ['hr', 'crm', 'finance', 'projects'].indexOf(b.product_key)); }
async function listOrganization(userId, organizationId, { platformRead = false } = {}) {
  const member = platformRead ? null : await requireMember(userId, organizationId);
  if (platformRead) uuid(organizationId);
  const products = await listCatalog();
  const activations = await OrganizationProduct.findAll({ where: { organization_id: organizationId } });
  const assignments = member ? await ProductAssignment.findAll({ where: { organization_id: organizationId, membership_id: member.membership_id } }) : [];
  const canManage = member ? ['owner', 'admin'].includes(member.membership_role) : false;
  let hrAccess = false, accessReason = null, accessRole = null, subscription = null;
  if (member) {
    try {
      const access = await requireHRAccess({ userId, organizationId });
      hrAccess = true; accessRole = access.role.name;
    } catch (error) { if (error.status !== 403) throw error; accessReason = error.code; }
    // A small commercial projection for the workspace, never invoices,
    // payment methods, other members' roles or private HR records.
    if (canManage && require('./billing/subscriptions').enabled()) {
      try {
        const current = await require('./billing/subscriptions').context(organizationId);
        subscription = { status: current.state.status, can_access: current.state.allowed, plan_name: current.effectivePlan.name, seat_quantity: current.effectivePlan.plan_id !== current.plan.plan_id ? current.subscription.pending_seat_quantity : current.subscription.seat_quantity, seats_used: await require('./billing/subscriptions').seatCount(organizationId), period_end: current.subscription.period_end, trial_end: current.state.status === 'trialing' ? current.subscription.trial_end : null };
      } catch (error) { if (error.code !== 'SUBSCRIPTION_REQUIRED') throw error; }
    }
  }
  return { can_manage: canManage, products: products.map((p) => {
    const activation = activations.find((row) => row.product_key === p.product_key);
    const assignment = assignments.find((row) => row.product_key === p.product_key);
    return { ...p, activation: activationView(activation), ...(platformRead ? {} : {
      assignment: assignmentView(assignment), can_access: p.product_key === 'hr' && p.status === 'available' && hrAccess,
      access_reason: p.status !== 'available' || p.product_key !== 'hr' ? 'PRODUCT_UNAVAILABLE' : accessReason,
      access_role: p.product_key === 'hr' ? accessRole : null,
      subscription: p.product_key === 'hr' ? subscription : null,
    }) };
  }) };
}
async function initializeRoles(organizationId, version, transaction) {
  const template = await ProductRoleTemplate.findOne({ where: { product_key: 'hr', version }, transaction });
  if (!template) throw fail(409, 'PRODUCT_TEMPLATE_UNAVAILABLE');
  for (const definition of template.roles) {
    const existing = await Role.findOne({ where: { organization_id: organizationId, [Op.or]: [{ role_key: definition.role_key }, { product_key: 'hr', template_key: definition.template_key }] }, transaction });
    if (!existing) await Role.create({ ...definition, organization_id: organizationId, product_key: 'hr', is_system: ['super_admin', 'admin', 'project_manager', 'talent', 'staff'].includes(definition.role_key), permissions_managed: true, template_version: version }, { transaction, audit: false });
    // Existing roles and their IDs/settings are never overwritten by activation.
  }
  return rolesFor(organizationId, transaction);
}
// Free/manual eligibility is the explicit Phase 3 seam for future billing policy.
async function activationEligibility(product) { if (product.product_key !== 'hr' || product.status !== 'available') throw fail(409, 'PRODUCT_UNAVAILABLE'); return 'free_manual'; }
async function activate({ actor, organizationId, productKey: key = 'hr', source = 'self_service', status = 'active', req, reason, transaction }) {
  productKey(key, true);
  const work = async (tx) => {
    if (source === 'platform') { await platform.serialize(tx); await platform.requireAccess(req, 'platform.products.provision', tx); await require('./platformMfa').requireAssurance(req, tx); reason = platform.reason(reason); }
    await lockOrganization(organizationId, tx);
    if (source !== 'platform') await requireMember(actor.user_id, organizationId, { transaction: tx, manage: true });
    const product = await Product.findByPk(key, { transaction: tx, lock: tx.LOCK.SHARE });
    if (!product) throw fail(404, 'PRODUCT_NOT_FOUND');
    let activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: key }, transaction: tx });
    if (source !== 'platform' && activation?.status === 'suspended') throw fail(409, 'PRODUCT_SUSPENDED');
    if (source !== 'platform' && !product.self_service) throw fail(403, 'PRODUCT_SELF_SERVICE_DISABLED');
    if (!activation) {
      if (status !== 'active') throw fail(409, 'PRODUCT_NOT_ACTIVATED');
      const eligibility = await activationEligibility(product);
      activation = await OrganizationProduct.create({ organization_id: organizationId, product_key: key, status, source, eligibility, template_version: product.template_version }, { transaction: tx });
      await initializeRoles(organizationId, product.template_version, tx);
    } else if (source === 'platform') await activation.update({ status }, { transaction: tx });
    if (process.env.BILLING_ENFORCED === 'true') await require('./billing/subscriptions').ensureSubscription(activation, tx);
    if (source === 'platform') await platform.audit(actor, 'platform.product.provisioned', 'OrganizationProduct', activation.activation_id, { organization_id: organizationId, product_key: key, source, status: activation.status, reason }, tx);
    else await audit(actor, organizationId, 'product.activation.updated', activation.activation_id, { source, status: activation.status }, tx);
    if (activation.status === 'suspended') {
      const affected = await ProductAssignment.findAll({ where: { organization_id: organizationId, product_key: key, status: 'active' }, transaction: tx });
      tx.afterCommit(() => { for (const member of affected) require('../utils/events').disconnectMembership?.(member.user_id, organizationId); });
    }
    return { activation: activationView(activation), roles: (await rolesFor(organizationId, tx)).map(roleView) };
  };
  return transaction ? work(transaction) : db.transaction(work);
}
async function requireHRAccess({ userId, organizationId, membershipId, transaction }) {
  const membership = await requireMember(userId, organizationId, { transaction });
  if (membershipId && membership.membership_id !== membershipId) throw fail(403, 'MEMBERSHIP_UNAVAILABLE');
  const activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction });
  if (!activation) throw fail(403, 'PRODUCT_ACTIVATION_REQUIRED');
  await require('./billing/subscriptions').requireAccess(organizationId, 'hr', { transaction });
  const assignment = await ProductAssignment.findOne({ where: { organization_id: organizationId, product_key: 'hr', membership_id: membership.membership_id, user_id: userId, activation_id: activation.activation_id, status: 'active' }, transaction });
  if (!assignment) throw fail(403, 'PRODUCT_ASSIGNMENT_REQUIRED');
  const role = await Role.findOne({ where: { organization_id: organizationId, product_key: 'hr', role_id: assignment.role_id }, transaction });
  if (!role) throw fail(403, 'PRODUCT_ROLE_UNAVAILABLE');
  const profile = await HRProfile.findOne({ where: { organization_id: organizationId, membership_id: membership.membership_id, user_id: userId }, transaction });
  if (!profile || profile.archived_at || profile.deleted_at || profile.role_id !== role.role_id) throw fail(403, 'PRODUCT_PROFILE_UNAVAILABLE');
  return { activation, assignment, role, membership, profile };
}
async function management(userId, organizationId, key) {
  productKey(key, true); await requireMember(userId, organizationId, { manage: true });
  const activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: key } });
  const members = await OrganizationMembership.findAll({ where: { organization_id: organizationId }, include: [{ model: User.unscoped(), as: 'user', required: true, attributes: ['user_id', 'email', 'first_name', 'last_name'] }] });
  return { activation: activationView(activation), roles: (await rolesFor(organizationId)).map(roleView), assignments: (await ProductAssignment.findAll({ where: { organization_id: organizationId, product_key: key } })).map(assignmentView), members: members.map((m) => ({ membership_id: m.membership_id, user_id: m.user_id, status: m.status, email: m.user.email, first_name: m.user.first_name, last_name: m.user.last_name })), permissions: catalog, can_manage: true };
}
function usableAdmin(role) { return role?.permissions_managed ? ['hr.super_admin', 'hr.admin', 'hr.users.manage_protected'].every((key) => role.permission_keys.includes(key)) : role?.role_key === 'super_admin'; }
async function assertAdminSurvives(organizationId, { excludingAssignmentId, roleOverride, transaction }) {
  const assignments = await ProductAssignment.findAll({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction });
  const roles = await rolesFor(organizationId, transaction);
  const usable = [];
  for (const a of assignments) {
    const role = roles.find((r) => r.role_id === a.role_id);
    if (!usableAdmin(role)) continue;
    const member = await OrganizationMembership.findOne({ where: { membership_id: a.membership_id, organization_id: organizationId, status: 'active' }, transaction });
    const user = member && await User.unscoped().findByPk(a.user_id, { transaction });
    const profile = member && await HRProfile.findOne({ where: { organization_id: organizationId, membership_id: a.membership_id, user_id: a.user_id, role_id: a.role_id }, transaction });
    if (member && user?.is_active && !user.deleted_at && profile && !profile.archived_at && !profile.deleted_at) usable.push(a);
  }
  if (!usable.length) return; // Intentional initial grants remain possible.
  if (!usable.some((a) => a.assignment_id !== excludingAssignmentId && (!roleOverride || a.role_id !== roleOverride.role_id || usableAdmin(roleOverride)))) throw fail(409, 'LAST_HR_ADMIN_REQUIRED');
}
async function setAssignment({ actor, organizationId, membershipId, roleId, status = 'active', transaction, authority }) {
  uuid(organizationId); uuid(membershipId); uuid(roleId);
  if (!['active', 'revoked'].includes(status)) throw fail(400, 'PRODUCT_ASSIGNMENT_INVALID');
  const work = async (tx) => {
    await lockOrganization(organizationId, tx);
    // Enrollment and an open talent page (no approval step) assign the talent role without an administrator.
    if (!['legacy_enrollment', 'talent_page'].includes(authority)) await requireMember(actor.user_id, organizationId, { manage: true, transaction: tx });
    const activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction: tx });
    if (!activation) throw fail(409, 'PRODUCT_ACTIVATION_REQUIRED');
    const target = await OrganizationMembership.findOne({ where: { organization_id: organizationId, membership_id: membershipId }, transaction: tx });
    if (!target || (status === 'active' && target.status !== 'active')) throw fail(400, 'PRODUCT_MEMBER_INVALID');
    const user = await User.unscoped().findByPk(target.user_id, { transaction: tx });
    if (status === 'active' && (!user?.is_active || user.deleted_at)) throw fail(400, 'PRODUCT_MEMBER_INVALID');
    const role = await Role.findOne({ where: { organization_id: organizationId, product_key: 'hr', role_id: roleId }, transaction: tx });
    if (!role) throw fail(400, 'PRODUCT_ROLE_INVALID');
    if (status === 'active') await require('./billing/subscriptions').assertSeats(organizationId, { membershipId, roleId, transaction: tx });
    let row = await ProductAssignment.findOne({ where: { organization_id: organizationId, product_key: 'hr', membership_id: membershipId }, transaction: tx });
    if (row && (status !== 'active' || !usableAdmin(role))) await assertAdminSurvives(organizationId, { excludingAssignmentId: row.assignment_id, transaction: tx });
    if (status === 'active') {
      if (['talent', 'project_manager'].includes(role.role_key)) {
        const Persona = role.role_key === 'talent' ? Talent : ProjectManager;
        if (!await Persona.findOne({ where: { organization_id: organizationId, user_id: target.user_id }, transaction: tx })) throw fail(409, 'PRODUCT_PERSONA_PROFILE_REQUIRED');
      }
      const [profile] = await HRProfile.findOrCreate({ where: { organization_id: organizationId, membership_id: membershipId, user_id: target.user_id }, defaults: { role_id: roleId }, transaction: tx, productAssignmentWrite: true });
      if (profile.archived_at || profile.deleted_at) throw fail(409, 'PRODUCT_PROFILE_ARCHIVED');
      await profile.update({ role_id: roleId }, { transaction: tx, audit: false, productAssignmentWrite: true });
    }
    if (row) await row.update({ role_id: roleId, status }, { transaction: tx });
    else row = await ProductAssignment.create({ organization_id: organizationId, product_key: 'hr', activation_id: activation.activation_id, membership_id: membershipId, user_id: target.user_id, role_id: roleId, status }, { transaction: tx });
    await audit(actor, organizationId, 'product.assignment.updated', row.assignment_id, { membership_id: membershipId, role_id: roleId, status }, tx);
    tx.afterCommit(() => require('../utils/events').disconnectMembership?.(target.user_id, organizationId));
    return row;
  };
  return transaction ? work(transaction) : db.transaction(work);
}
function text(value, max, nullable = false) { if (nullable && value === null) return null; if (typeof value !== 'string' || (!nullable && !value.trim()) || value.trim().length > max) throw fail(400, 'PRODUCT_TEXT_INVALID'); return value.trim(); }
function roleValues(input, create = false) {
  if (['role_key', 'product_key', 'is_system', 'template_key', 'template_version', 'permissions_managed', 'organization_id', 'organizationId'].some((key) => input[key] !== undefined)) throw fail(400, 'PRODUCT_ROLE_METADATA_IMMUTABLE');
  const values = {};
  if (create || input.name !== undefined) values.name = text(input.name, 100);
  if (input.description !== undefined) values.description = text(input.description, 1000, true);
  if (create || input.permission_keys !== undefined) values.permission_keys = normalizeProductPermissions(input.permission_keys);
  if (!Object.keys(values).length) throw fail(400, 'PRODUCT_ROLE_CHANGE_REQUIRED');
  return values;
}
async function editRole({ actor, organizationId, roleId, input }) {
  if (roleId) uuid(roleId);
  const values = roleValues(input, !roleId);
  return db.transaction(async (transaction) => {
    await lockOrganization(organizationId, transaction); await requireMember(actor.user_id, organizationId, { manage: true, transaction });
    if (!await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction })) throw fail(409, 'PRODUCT_ACTIVATION_REQUIRED');
    let role;
    if (roleId) {
      role = await Role.findOne({ where: { organization_id: organizationId, product_key: 'hr', role_id: roleId }, transaction });
      if (!role) throw fail(404, 'PRODUCT_ROLE_NOT_FOUND');
      if (values.permission_keys) await assertAdminSurvives(organizationId, { roleOverride: { role_id: roleId, permissions_managed: true, permission_keys: values.permission_keys }, transaction });
      await role.update({ ...values, permissions_managed: true }, { transaction, audit: false });
    } else role = await Role.create({ ...values, organization_id: organizationId, product_key: 'hr', role_key: `custom_${randomUUID().replaceAll('-', '')}`, is_system: false, permissions_managed: true }, { transaction, audit: false });
    await audit(actor, organizationId, 'product.role.updated', role.role_id, { changed_fields: Object.keys(values), ...(values.permission_keys ? { permission_keys: values.permission_keys } : {}) }, transaction);
    return { role: roleView(role) };
  });
}
async function preview(userId, organizationId, key) {
  productKey(key, true); await requireMember(userId, organizationId, { manage: true });
  const product = await Product.findByPk(key); const activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: key } });
  if (!activation) throw fail(409, 'PRODUCT_ACTIVATION_REQUIRED');
  const template = await ProductRoleTemplate.findOne({ where: { product_key: key, version: product.template_version } });
  const roles = await rolesFor(organizationId);
  return { current_version: activation.template_version, latest_version: template.version, changes: roles.filter((r) => r.template_key && template.roles.some((d) => d.template_key === r.template_key)).map((r) => { const d = template.roles.find((d) => d.template_key === r.template_key); return { role_id: r.role_id, template_key: r.template_key, from_version: r.template_version, revision: r.updated_at.toISOString(), to_version: template.version, current: { name: r.name, description: r.description, permission_keys: r.permission_keys }, proposed: { name: d.name, description: d.description || null, permission_keys: d.permission_keys } }; }), additions: template.roles.filter((d) => !roles.some((r) => r.template_key === d.template_key || r.role_key === d.role_key)).map(({ template_key, name, description, permission_keys }) => ({ template_key, name, description: description || null, permission_keys })) };
}
async function adopt({ actor, organizationId, input }) {
  if (!Number.isInteger(input.version) || input.version < 1 || !Array.isArray(input.role_ids) || input.role_ids.length > 100 || typeof input.add_missing !== 'boolean' || (!input.role_ids.length && !input.add_missing)) throw fail(400, 'PRODUCT_ADOPTION_INVALID');
  input.role_ids.forEach(uuid);
  return db.transaction(async (transaction) => {
    await lockOrganization(organizationId, transaction); await requireMember(actor.user_id, organizationId, { manage: true, transaction });
    const activation = await OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction }); if (!activation) throw fail(409, 'PRODUCT_ACTIVATION_REQUIRED');
    const template = await ProductRoleTemplate.findOne({ where: { product_key: 'hr', version: input.version }, transaction }); if (!template) throw fail(400, 'PRODUCT_TEMPLATE_INVALID');
    const roles = await rolesFor(organizationId, transaction);
    for (const id of [...new Set(input.role_ids)]) {
      const role = roles.find((r) => r.role_id === id); const definition = role && template.roles.find((d) => d.template_key === role.template_key);
      if (!definition) throw fail(400, 'PRODUCT_TEMPLATE_ROLE_INVALID');
      if (!input.expected_revisions || input.expected_revisions[id] !== role.updated_at.toISOString()) throw fail(409, 'PRODUCT_TEMPLATE_PREVIEW_STALE');
      await assertAdminSurvives(organizationId, { roleOverride: { role_id: id, permissions_managed: true, permission_keys: definition.permission_keys }, transaction });
      await role.update({ name: definition.name, description: definition.description || null, permission_keys: definition.permission_keys, permissions_managed: true, template_version: input.version }, { transaction, audit: false });
    }
    if (input.add_missing) await initializeRoles(organizationId, input.version, transaction);
    await activation.update({ template_version: Math.max(activation.template_version, input.version) }, { transaction });
    await audit(actor, organizationId, 'product.template.adopted', activation.activation_id, { version: input.version, role_ids: [...new Set(input.role_ids)], add_missing: input.add_missing }, transaction);
    return { roles: (await rolesFor(organizationId, transaction)).map(roleView) };
  });
}
module.exports = { fail, uuid, productKey, requireMember, requireHRAccess, listCatalog, listOrganization, management, activate, setAssignment, editRole, preview, adopt, activationView, assignmentView, roleView, text, assertAdminSurvives, lockOrganization };
