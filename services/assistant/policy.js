// HR policy questions (8f, #23): the organization's own policy text (Org settings) plus the person's leave
// balance and the next holidays. The AI answers from these alone and names the section it used.
const workforce = require('../workforceActions');

const HR_POLICY_MAX = 20000;

async function read(actor, { organizationId }) {
  const { Organization, OrganizationMembership } = require('../../models');
  const [organization, leave, holidays] = await Promise.all([
    Organization.findByPk(organizationId, { attributes: ['settings'] }),
    workforce.leave(actor).catch(() => null),
    workforce.holidays().catch(() => []),
  ]);
  const extra = { leave_balance: leave?.balance || null, next_holidays: holidays.slice(0, 10).map(({ name, date, type, expected }) => ({ name, date, type, expected })) };
  const policy = organization?.settings?.hr_policy || '';
  if (policy) return { data: { policy, ...extra } };
  const membership = await OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: actor.user_id, status: 'active' }, attributes: ['membership_role'] });
  const admin = ['owner', 'admin'].includes(membership?.membership_role);
  return {
    data: { policy: null, note: admin ? 'No HR policy is saved. Say so, and that they can add it in Organization settings.' : 'No HR policy is saved. Say so, and suggest asking HR or an organization admin to add one.', ...extra },
    ...(admin ? { link: { label: 'Add an HR policy', path: '/organization/settings' } } : {}),
  };
}

module.exports = { HR_POLICY_MAX, read };
