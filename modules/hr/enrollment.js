const { User, Talent } = require('../../models');
const sequelize = require('../../config/database');
async function publicTalentRole() {
  const { Role, Organization } = require('../../models');
  const { STECHAD_ORGANIZATION_ID } = require('../../services/tenancyInventory');
  const organization = await Organization.findByPk(STECHAD_ORGANIZATION_ID);
  if (organization || process.env.TENANCY_ENFORCED === 'true') return Role.findOne({ where: { organization_id: STECHAD_ORGANIZATION_ID, role_key: 'talent', is_system: true } });
  return Role.findOne({ where: { role_key: 'talent', is_system: true } });
}

// Called only after the identity adapter has validated the enrollment channel.
async function createPublicTalent(values, role) {
  return sequelize.transaction(async transaction => {
    // HR state belongs to the organization's HR profile, never the global identity.
    const { PROFILE_FIELDS } = require('../../services/tenancyInventory');
    const identity = Object.fromEntries(Object.entries(values).filter(([key]) => !PROFILE_FIELDS.includes(key)));
    const profile = Object.fromEntries(Object.entries(values).filter(([key]) => PROFILE_FIELDS.includes(key) && key !== 'role_id'));
    const created = await User.unscoped().create(identity, { transaction });
    await enrollPublicTalent(created, role, { transaction, profile });
    return created;
  });
}
// Talent pool enrollment for an existing global identity (Google sign-in outside the account flow).
async function enrollPublicTalent(user, role, { transaction, profile = {} } = {}) {
  await require('../../services/legacyHRBootstrap').ensureStechadMembership(user, { transaction, roleId: role.role_id, profile });
  await Talent.findOrCreate({ where: { user_id: user.user_id, organization_id: role.organization_id }, transaction });
}
// A business account: a global identity with no organization, product or talent membership.
async function createAccount({ email, password, first_name, last_name, terms_version, terms_accepted_at, pending_organization_name = null }) {
  return User.unscoped().create({ email, password, first_name, last_name, terms_version, terms_accepted_at, pending_organization_name });
}
module.exports = { publicTalentRole, createPublicTalent, enrollPublicTalent, createAccount };
