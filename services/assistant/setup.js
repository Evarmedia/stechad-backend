// Setup helper for the Assistant (chunk 13b, #35): what an organization has set up and what is missing,
// computed from records, each item with the page that fixes it. Read-only.
const { hasHRCapability } = require('../../utils/permissions');

const PAGES = { workforce: '/admin/workforce', settings: '/organization/settings', billing: '/organization/billing' };
const CORE = ['departments', 'holidays', 'people']; // missing any of these = a new organization: show the starter suggestion

// Owners and admins of the organization, and HR admins, set an organization up.
async function canSetUp(actor, organizationId) {
  const membership = await require('../../models').OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: actor.user_id, status: 'active' }, attributes: ['membership_role'] });
  return ['owner', 'admin'].includes(membership?.membership_role) || hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']);
}

async function checklist(organizationId, rolesPage = '/admin/workforce?tab=permissions') {
  const { Department, Holiday, Role, User } = require('../hrModels');
  const { Organization, Invite, BillingSubscription } = require('../../models');
  const today = new Date().toISOString().slice(0, 10);
  const [departments, holidays, customRoles, people, invites, organization, subscription] = await Promise.all([
    Department.count(), Holiday.count({ where: { date: { [require('sequelize').Op.gte]: today } } }), Role.count({ where: { is_system: false } }),
    User.findAll({ where: { is_active: true }, attributes: ['user_id', 'reports_to_user_id', 'leave_allowance_days'] }),
    Invite.unscoped().count({ where: { organization_id: organizationId, status: 'pending' } }),
    Organization.findByPk(organizationId, { attributes: ['settings'] }),
    BillingSubscription.findOne({ where: { organization_id: organizationId, product_key: 'hr' }, attributes: ['status', 'trial_end', 'period_end'] }),
  ]);
  const noManager = people.filter((person) => !person.reports_to_user_id).length;
  const onDefault = people.filter((person) => person.leave_allowance_days == null).length;
  const ai = organization?.settings?.ai_enabled !== false;
  const item = (key, done, detail, page, optional = false) => ({ key, done, detail, page, ...(optional ? { optional } : {}) });
  return [
    item('departments', departments > 0, departments ? `${departments} departments` : 'No departments yet', PAGES.workforce),
    item('holidays', holidays > 0, holidays ? `${holidays} upcoming holidays` : 'No upcoming holidays', PAGES.workforce),
    item('people', people.length > 1 || invites > 0, `${people.length} people in HR, ${invites} invitations waiting`, PAGES.workforce),
    item('line_managers', people.length <= 1 || noManager < people.length, noManager ? `${noManager} of ${people.length} people have no line manager (top managers need none)` : 'Everyone has a line manager', PAGES.workforce),
    item('leave_allowances', onDefault === 0, onDefault ? `${onDefault} people use the default 20 days` : 'Every allowance is set', PAGES.workforce, true),
    item('custom_roles', customRoles > 0, customRoles ? `${customRoles} custom roles` : 'Only the default roles', rolesPage, true),
    item('hr_policy', Boolean(organization?.settings?.hr_policy), organization?.settings?.hr_policy ? 'Saved' : 'Not added, so the Assistant cannot answer policy questions', PAGES.settings),
    item('ai', ai, ai ? 'On for this organization' : 'Turned off for this organization', PAGES.settings, true),
    item('billing', ['active', 'trialing'].includes(subscription?.status), subscription ? `HR plan ${subscription.status}${subscription.trial_end && subscription.status === 'trialing' ? `, trial ends ${subscription.trial_end.toISOString().slice(0, 10)}` : ''}` : 'No HR subscription', PAGES.billing),
  ];
}

async function setup(actor, input, { organizationId }) {
  const items = await checklist(organizationId, await require('./admin').rolesPage(actor));
  const next = items.find((entry) => !entry.done && !entry.optional) || items.find((entry) => !entry.done);
  return { data: { items, missing: items.filter((entry) => !entry.done).length }, ...(next ? { link: { label: 'Open the next step', path: next.page } } : {}) };
}

// The starter suggestion shows only while a core step is missing, so settled organizations aren't nagged.
async function suggestion(actor, { organizationId }) {
  const items = await checklist(organizationId);
  return items.some((entry) => CORE.includes(entry.key) && !entry.done) ? 'What should I set up next?' : null;
}

module.exports = { canSetUp, checklist, setup, suggestion };
