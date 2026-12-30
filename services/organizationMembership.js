const { STANDARD_ROLES } = require('./hrProductPermissions');
const { Op } = require('sequelize');
const { Organization, OrganizationMembership, HRProfile, Role } = require('../models');
const sequelize = require('../config/database');
const { isUUID, resolveTenantContext, runWithTenant, runWithoutTenant, getHRIdentity } = require('./tenantContext');
const fail = (message, status = 403, code) => Object.assign(new Error(message), { status, code });
const uuid = (id) => { if (!isUUID(id)) throw fail('Invalid organization identifier', 400); };
// Active organizations, plus deactivated ones for their owners (who can reactivate, export or delete them).
async function listOrganizations(userId, transaction) {
  const rows = await OrganizationMembership.findAll({ where: { user_id: userId, status: 'active', [Op.or]: [{ '$organization.status$': 'active' }, { '$organization.status$': 'deactivated', membership_role: 'owner' }] }, include: [{ model: Organization, as: 'organization', required: true }], order: [['created_at', 'ASC']], transaction });
  return rows.map((m) => ({ organization_id: m.organization_id, name: m.organization.name, slug: m.organization.slug, status: m.organization.status, deactivated_at: m.organization.deactivated_at, membership_id: m.membership_id, membership_role: m.membership_role, membership_status: m.status }));
}
// `deactivated: true` also accepts a deactivated organization, for its owners only.
async function requireMembership(userId, organizationId, { transaction, manage = false, deactivated = false } = {}) {
  uuid(organizationId);
  const membership = await OrganizationMembership.findOne({ where: { user_id: userId, organization_id: organizationId, status: 'active' }, include: [{ model: Organization, as: 'organization', where: { status: deactivated ? ['active', 'deactivated'] : 'active' } }], transaction });
  if (!membership || (membership.organization.status === 'deactivated' && membership.membership_role !== 'owner')) throw fail('Organization membership is unavailable', 403, 'MEMBERSHIP_UNAVAILABLE');
  if (manage && !['owner', 'admin'].includes(membership.membership_role)) throw fail('Organization administrator access is required');
  return membership;
}
async function requireHRStaffManagement(actor, organizationId, transaction) {
  const context = await resolveTenantContext({ userId: actor.user_id, organizationId, transaction });
  if (!await runWithTenant(context, () => require('../utils/permissions').hasPermission(getHRIdentity(actor, context), 'manage_staff', { transaction }))) throw fail('HR staff management permission is required');
}
async function sessionView(user, organizationId) {
  return runWithoutTenant(async () => {
    const organizations = await listOrganizations(user.user_id);
    // Preserve pre-cutover fixtures only. The server composition always enables
    // enforcement; any recorded membership also disables this legacy path.
    if (process.env.PRODUCT_ACCESS_ENFORCED !== 'true' && process.env.TENANCY_ENFORCED !== 'true' && organizationId === undefined && !await OrganizationMembership.count({ where: { user_id: user.user_id } })) {
      const legacy = await require('../models').User.findByPk(user.user_id);
      return { user: await require('../modules/hr/identity').formatUserResponse(legacy), organizations: [], active_organization_id: null };
    }
    if (organizationId !== undefined) uuid(organizationId);
    const selected = organizationId || (organizations.length === 1 ? organizations[0].organization_id : null);
    // get({ plain: true }) can return the instance's own dataValues; copy before deleting fields.
    const data = { ...(user.get ? user.get({ plain: true }) : user) };
    const hasPassword = Boolean(data.password);
    const { PROFILE_FIELDS } = require('./tenancyInventory');
    for (const field of PROFILE_FIELDS) delete data[field];
    delete data.password; delete data.reset_password_token; delete data.reset_password_expires;
    data.role = null; data.role_details = null; data.effective_permissions = []; data.has_password = hasPassword;
    let active = null;
    if (selected && organizations.some((org) => org.organization_id === selected)) {
      active = selected;
      try {
        const context = await resolveTenantContext({ userId: user.user_id, organizationId: selected });
        const hr = getHRIdentity(user, context);
        const { Talent, ProjectManager, Admin } = require('../models');
        for (const [Model, key] of [[Talent, 'talent'], [ProjectManager, 'project_manager'], [Admin, 'admin']]) {
          const row = await Model.findOne({ where: { organization_id: selected, user_id: user.user_id } });
          if (row) hr[key] = row;
        }
        Object.assign(data, await runWithTenant(context, () => require('../modules/hr/identity').formatUserResponse(hr)));
      } catch (error) { if (error.status !== 403) throw error; }
    }
    // What this organization calls the standard HR roles, for the screens that name them (data.role is null without HR access).
    if (data.role) data.role_names = Object.fromEntries((await Role.findAll({ where: { organization_id: active, role_key: STANDARD_ROLES }, attributes: ['role_key', 'name'] })).map((role) => [role.role_key, role.name]));
    // The plan's HR features, so the app shows nothing the plan doesn't include.
    const features = active && organizations.find((org) => org.organization_id === active).status === 'active' ? await require('./billing/subscriptions').enabledFeatures(active) : [];
    // Talent who joined from a talent page wait for approval with no HR access; the app shows them that.
    const pools = organizations.length ? await require('../models').Talent.findAll({ where: { user_id: user.user_id, organization_id: organizations.map((org) => org.organization_id) }, attributes: ['organization_id', 'pool_status', 'interested_job_id'] }) : [];
    // Only people whose one role is talent may leave a pool themselves (staff are removed by administrators).
    const pooled = pools.map((row) => row.organization_id);
    const assignments = pooled.length ? await require('../models').ProductAssignment.findAll({ where: { user_id: user.user_id, organization_id: pooled, product_key: 'hr', status: 'active' }, attributes: ['organization_id', 'role_id'] }) : [];
    const roles = assignments.length ? await require('../models').Role.findAll({ where: { role_id: assignments.map((row) => row.role_id) }, attributes: ['role_id', 'role_key'] }) : [];
    for (const org of organizations) {
      const pool = pools.find((row) => row.organization_id === org.organization_id);
      const assignment = assignments.find((row) => row.organization_id === org.organization_id);
      const talentOnly = org.membership_role === 'member' && (!assignment || roles.find((role) => role.role_id === assignment.role_id)?.role_key === 'talent');
      org.talent_pool = pool ? { status: pool.pool_status, interested_job_id: pool.interested_job_id || null, can_leave: talentOnly } : null;
    }
    const membershipRole = organizations.find((org) => org.organization_id === active)?.membership_role;
    data.can_publish_jobs = Boolean(active) && features.includes('hr.recruitment') && await require('./jobPublishing').canPublishJobs(data, { membershipRole, permissions: data.effective_permissions || [] });
    return { user: data, organizations, active_organization_id: active, features };
  });
}
async function createOrganization(actor, input, { transaction: outer } = {}) {
  // Enabled by default; ENABLE_ORGANIZATION_CREATION=false is the operator off switch.
  if (process.env.ENABLE_ORGANIZATION_CREATION === 'false') throw fail('Organization creation is disabled', 403, 'ORGANIZATION_CREATION_DISABLED');
  if (!actor.is_verified) throw fail('Verify your email address before creating an organization', 403, 'EMAIL_VERIFICATION_REQUIRED');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : '';
  if (!name || name.length > 200 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 100) throw fail('A valid organization name and slug are required', 400);
  const work = async (transaction) => {
    // No generic audit row here: audit rows require the actor's membership, which is created next.
    // The explicit organization.created audit below records this once the owner exists.
    const organization = await Organization.create({ name, slug }, { transaction, audit: false }).catch((error) => {
      if (error.name === 'SequelizeUniqueConstraintError') throw fail('That web address is already taken. Choose a different one.', 409, 'ORGANIZATION_SLUG_TAKEN');
      throw error;
    });
    const membership = await OrganizationMembership.create({ organization_id: organization.organization_id, user_id: actor.user_id, membership_role: 'owner' }, { transaction });
    await require('./publicHolidays').fillOrganization(organization.organization_id, transaction);
    if (process.env.PRODUCT_ACCESS_ENFORCED === 'true') {
      await audit(actor, organization.organization_id, 'organization.created', organization.organization_id, {}, transaction);
      return { organization, membership };
    }
    const role = await Role.create({ organization_id: organization.organization_id, role_key: 'staff', name: 'Staff', is_system: true, permission_keys: [] }, { transaction });
    await HRProfile.create({ organization_id: organization.organization_id, membership_id: membership.membership_id, user_id: actor.user_id, role_id: role.role_id }, { transaction });
    await audit(actor, organization.organization_id, 'organization.created', organization.organization_id, { hr_role_id: role.role_id }, transaction);
    return { organization, membership };
  };
  return outer ? work(outer) : sequelize.transaction(work);
}
async function audit(actor, organizationId, action, targetId, changes, transaction) {
  const recorded = await require('../utils/audit').organizationActor(organizationId, actor, changes, transaction);
  await require('../models/AuditLog').create({ organization_id: organizationId, actor_user_id: recorded.actor_user_id, actor_name: actor.email, action, target_type: 'OrganizationMembership', target_id: targetId, changes: recorded.changes }, { transaction });
}
async function changeMembership({ actor, organizationId, membershipId, updates, transaction, leave = false, authority }) {
  uuid(organizationId); if (!isUUID(membershipId)) throw fail('Invalid membership identifier', 400);
  const work = async (tx) => {
    const org = await Organization.findByPk(organizationId, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (!org || org.status !== 'active') throw fail('Organization is unavailable', 403, 'MEMBERSHIP_UNAVAILABLE');
    const acting = await requireMembership(actor.user_id, organizationId, { transaction: tx, manage: !leave && authority !== 'hr' });
    if (authority === 'hr') await requireHRStaffManagement(actor, organizationId, tx);
    const target = await OrganizationMembership.findOne({ where: { organization_id: organizationId, membership_id: membershipId }, transaction: tx, lock: tx.LOCK.UPDATE });
    if (!target) throw fail('Membership not found', 404);
    if (leave && target.user_id !== actor.user_id) throw fail('Only your own membership can be left');
    if (!leave && acting.membership_role !== 'owner' && (target.membership_role === 'owner' || updates.membership_role === 'owner')) throw fail('Only owners can change organization owners');
    if (authority === "hr" && updates.membership_role !== undefined) throw fail("HR permissions cannot change organization management roles");
    const values = {};
    if (updates.status !== undefined) { if (!['active', 'suspended', 'removed'].includes(updates.status)) throw fail('Invalid membership status', 400); values.status = updates.status; }
    if (updates.membership_role !== undefined) { if (!['owner', 'admin', 'member'].includes(updates.membership_role)) throw fail('Invalid membership role', 400); values.membership_role = updates.membership_role; }
    if (!Object.keys(values).length) throw fail('A membership change is required', 400);
    if (target.membership_role === 'owner' && target.status === 'active' && ((values.status && values.status !== 'active') || (values.membership_role && values.membership_role !== 'owner'))) {
      const owners = await OrganizationMembership.count({ where: { organization_id: organizationId, status: 'active', membership_role: 'owner' }, transaction: tx });
      if (owners <= 1) throw fail('The last active owner cannot be removed or demoted', 409, 'LAST_OWNER_REQUIRED');
    }
    if (process.env.PRODUCT_ACCESS_ENFORCED === 'true' && target.status === 'active' && values.status && values.status !== 'active') {
      const assignment = await require('../models').ProductAssignment.findOne({ where: { organization_id: organizationId, membership_id: target.membership_id, product_key: 'hr', status: 'active' }, transaction: tx });
      if (assignment) await require('./productAccess').assertAdminSurvives(organizationId, { excludingAssignmentId: assignment.assignment_id, transaction: tx });
    }
    if (target.status !== 'active' && values.status === 'active') await require('./billing/subscriptions').assertMembershipRestore(organizationId, target.membership_id, tx);
    await target.update(values, { transaction: tx });
    // Ask your data history is private to the member: it goes when they leave or are removed.
    if (values.status === 'removed') {
      const { AiAskThread, AiAskPin } = require('../models');
      for (const saved of [AiAskThread, AiAskPin]) await saved.destroy({ where: { organization_id: organizationId, user_id: target.user_id }, transaction: tx });
    }
    await audit(actor, organizationId, leave ? 'membership.left' : 'membership.updated', target.membership_id, values, tx);
    if (values.status && values.status !== 'active') tx.afterCommit(() => require('../utils/events').disconnectMembership?.(target.user_id, organizationId));
    return target;
  };
  return transaction ? work(transaction) : sequelize.transaction(work);
}
module.exports = { fail, uuid, listOrganizations, requireMembership, requireHRStaffManagement, sessionView, createOrganization, changeMembership, audit };
