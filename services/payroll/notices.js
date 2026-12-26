// Emails and in-app notices about wallet applications and wallets. They go out after the change commits, and
// one that fails never undoes it. They never carry BVN, NIN, dates of birth or account numbers.
const path = require('node:path');
const { Op } = require('sequelize');
const escapeHtml = require('../../utils/escapeHtml');
const { afterCommit } = require('../../utils/events');

const models = () => require('../../models');
const SCREEN = '/admin/payroll/wallet';
// The same wallet for owners, whatever happened to their plan, HR or payroll. It names the organization, because another one may be selected.
const ownersScreen = (organizationId) => `/organization/settings?organization=${encodeURIComponent(organizationId)}#payroll-wallet`;
// Reasons are typed by people, so an account number, BVN or NIN in one is hidden before it is kept or sent,
// however it was split up. What replaces it is shorter than any of them, so a reason never outgrows its column.
const hideNumbers = (text) => text.replace(/\d(?:[\s.,/_–—-]{0,5}\d){9,}/g, '(hidden)');

async function email(user, organizationName, { subject, heading, message, detail }, link) {
  await require('../../utils/sendEmail')({
    to: user.email, subject, htmlFilePath: path.join(__dirname, '..', '..', 'templates', 'organizationStatus.html'),
    replacements: { heading, firstName: escapeHtml(user.first_name || 'there'), message: escapeHtml(message), detail: escapeHtml(detail), link: escapeHtml(`${require('../talentPreview').appOrigin() || ''}${link}`), organization: escapeHtml(organizationName) },
  }).catch((error) => console.error('Payroll email failed:', error.message));
}

const COPY = {
  approved: (name) => ({ type: 'success', subject: `${name}'s payroll wallet is open`, heading: 'Payroll wallet open', message: `STECHAD approved ${name}'s wallet application and its payroll wallet is open.`, detail: 'Open Payroll to see the account to send money to before you pay your team.' }),
  rejected: (name, reason) => ({ type: 'warning', subject: `${name}'s wallet application needs changes`, heading: 'Wallet application not approved', message: `STECHAD did not approve ${name}'s payroll wallet application. You can correct it and submit it again.`, detail: `Reason: ${reason}` }),
  frozen: (name) => ({ type: 'warning', subject: `${name}'s payroll wallet is frozen`, heading: 'Payroll wallet frozen', message: `STECHAD froze ${name}'s payroll wallet. No one can be paid from it for now. The money in it is still yours.`, detail: 'Contact STECHAD support to find out what to do next.' }),
  active: (name) => ({ type: 'success', subject: `${name}'s payroll wallet works again`, heading: 'Payroll wallet unfrozen', message: `STECHAD unfroze ${name}'s payroll wallet. You can pay your team from it again.`, detail: 'You do not need to do anything.' }),
  account_changed: (name) => ({ type: 'warning', forOwners: true, subject: `${name}'s payroll withdrawal account was changed`, heading: 'Withdrawal account changed', message: `STECHAD changed the company account that money withdrawn from ${name}'s payroll wallet goes to.`, detail: 'Check the account. If nobody in your organization asked for this, contact STECHAD support now.' }),
};
// The organization's owners, and the person who submitted the application while they are still a member.
function tellOrganization(transaction, organizationId, notice, { reason, submitterId } = {}) {
  afterCommit(transaction, async () => {
    const { Organization, OrganizationMembership, Notification, User } = models();
    const { name } = await Organization.findByPk(organizationId, { attributes: ['name'] });
    const members = await OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active', [Op.or]: [{ membership_role: 'owner' }, ...(submitterId ? [{ user_id: submitterId }] : [])] }, include: [{ model: User.unscoped(), as: 'user', attributes: ['user_id', 'email', 'first_name'], where: { is_active: true } }] });
    const copy = COPY[notice](name, reason), link = copy.forOwners ? ownersScreen(organizationId) : SCREEN;
    await Notification.bulkCreate(members.map(({ user }) => ({ organization_id: organizationId, user_id: user.user_id, title: copy.heading, message: `${copy.message} ${copy.detail}`, type: copy.type, action_url: link, metadata: { kind: `payroll.wallet_${notice}` } })))
      .catch((error) => console.error('Payroll wallet notice failed:', error.name));
    for (const { user } of members) await email(user, name, copy, link);
  });
}
// Everyone at STECHAD who runs payroll. `copyOf` gets the organization's name.
function tellOperators(transaction, organizationId, copyOf, link) {
  afterCommit(transaction, async () => {
    const { Organization, PlatformRole, PlatformRoleGrant, User } = models();
    const { name } = await Organization.findByPk(organizationId, { attributes: ['name'] });
    const keys = require('../platformCatalog').ROLES.filter((role) => role.permission_keys.includes('platform.payroll.manage')).map((role) => role.role_key);
    const roles = await PlatformRole.findAll({ where: { role_key: keys }, attributes: ['role_id'] });
    const grants = await PlatformRoleGrant.findAll({ where: { role_id: roles.map((role) => role.role_id), status: 'active' }, attributes: ['user_id'] });
    const users = await User.unscoped().findAll({ where: { user_id: grants.map((grant) => grant.user_id), is_active: true }, attributes: ['email', 'first_name'] });
    for (const user of users) await email(user, 'the STECHAD platform team', copyOf(name), link);
  });
}
// A new application, to everyone who can decide it.
const tellReviewers = (transaction, organizationId, applicationId) => tellOperators(transaction, organizationId, (name) => ({ subject: `${name} applied for a payroll wallet`, heading: 'New wallet application', message: `${name} submitted a payroll wallet application.`, detail: 'Check the company, the director and the documents in platform admin, then approve or reject it.' }), `/platform-admin.html?view=payroll&application=${applicationId}`);

module.exports = { SCREEN, ownersScreen, hideNumbers, email, tellOrganization, tellOperators, tellReviewers };
