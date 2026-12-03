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
    const created = await User.unscoped().create({ ...values, role_id: role.role_id }, { transaction });
    await require('../../services/legacyHRBootstrap').ensureStechadMembership(created, { transaction });
    await Talent.findOrCreate({ where: { user_id: created.user_id, organization_id: role.organization_id }, transaction });
    return created;
  });
}
module.exports = { publicTalentRole, createPublicTalent };
