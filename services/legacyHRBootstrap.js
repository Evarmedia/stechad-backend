// Explicit identity/bootstrap path. Normal HR writes use tenantRepository.
const { STECHAD_ORGANIZATION_ID, PROFILE_FIELDS } = require('./tenancyInventory');
// Callers pass the HR role and profile values explicitly; reading them from the
// legacy global user columns remains only for the pre-cutover super-admin seeder.
async function ensureStechadMembership(user, { transaction, roleId = user.get('role_id'), profile } = {}) {
  const { Organization, OrganizationMembership, HRProfile, Role } = require('../models');
  const sequelize = Organization.sequelize;
  const schema = sequelize.schema || sequelize.options.schema || 'public';
  if (!await sequelize.getQueryInterface().tableExists({ schema, tableName: 'tenancy_migration_state' }, { transaction })) return null;
  const organization = await Organization.findByPk(STECHAD_ORGANIZATION_ID, { transaction, ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (!organization || organization.status !== 'active') throw new Error('Stechad organization is unavailable');
  const role = await Role.findOne({ where: { role_id: roleId, organization_id: organization.organization_id }, transaction });
  if (!role) throw new Error('Bootstrap role must belong to stechad');
  const [membership] = await OrganizationMembership.findOrCreate({
    where: { organization_id: organization.organization_id, user_id: user.user_id },
    defaults: { membership_role: role.role_key === 'super_admin' ? 'owner' : role.role_key === 'admin' ? 'admin' : 'member', status: user.deleted_at ? 'removed' : user.is_active === false ? 'suspended' : 'active' }, transaction,
  });
  const fields = profile ? { ...profile, role_id: role.role_id } : Object.fromEntries(PROFILE_FIELDS.map((field) => [field, user.get(field)]));
  const [, createdProfile] = await HRProfile.findOrCreate({ where: { organization_id: organization.organization_id, user_id: user.user_id }, defaults: { ...fields, membership_id: membership.membership_id }, transaction });
  if (process.env.PRODUCT_ACCESS_ENFORCED === 'true') {
    const existing = await require('../models').ProductAssignment.findOne({ where: { organization_id: organization.organization_id, membership_id: membership.membership_id, product_key: 'hr' }, transaction });
    if (existing?.status === 'revoked') throw Object.assign(new Error('Revoked HR access requires explicit assignment'), { status: 409, code: 'PRODUCT_ASSIGNMENT_REVOKED' });
    if (existing) return membership; // Enrollment reruns retain later explicit role assignments.
    if (!createdProfile) throw Object.assign(new Error('Existing HR profiles require explicit product assignment'), { status: 409, code: 'PRODUCT_ASSIGNMENT_REQUIRED' });
    const Persona = role.role_key === 'talent' ? require('../models').Talent : role.role_key === 'project_manager' ? require('../models').ProjectManager : null;
    if (Persona) await Persona.findOrCreate({ where: { organization_id: organization.organization_id, user_id: user.user_id }, defaults: role.role_key === 'project_manager' ? { status: 'active' } : {}, transaction });
    await require('./productAccess').setAssignment({ actor: user, organizationId: organization.organization_id, membershipId: membership.membership_id, roleId: role.role_id, transaction, authority: 'legacy_enrollment' });
  }
  return membership;
}
module.exports = { ensureStechadMembership };
