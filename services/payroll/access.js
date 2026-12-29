// Who may do what in Payroll, decided in one place (docs/payroll.md, "Access").
//   preparers and approvers  the HR permissions below; an HR super admin has both, because roles saved
//                            before payroll existed don't hold the new keys. Other admins see nothing.
//   payees                   every HR member except talent, for their own bank account and payslips.
const { fail } = require('../billing/domain');

const FEATURE = 'hr.payroll';
const models = () => require('../../models');

async function platformEnabled(transaction) {
  return Boolean((await models().PayrollSettings.findByPk('platform', { transaction }))?.enabled);
}
async function rights(req, transaction) {
  const granted = await require('../../utils/permissions').effectivePermissions(req.user, { transaction });
  const can = (action) => granted.includes('hr.super_admin') || granted.includes(`hr.payroll.${action}`);
  return { can_prepare: can('prepare'), can_approve: can('approve'), is_payee: req.tenant.role.role_key !== 'talent' };
}
// For the menus: says what is missing instead of refusing.
async function status(req) {
  const features = await require('../billing/subscriptions').enabledFeatures(req.tenant.organizationId);
  const wallet = await models().PayrollWallet.findByPk(req.tenant.organizationId, { attributes: ['status'] });
  return { enabled: await platformEnabled(), included: features.includes(FEATURE), ...await rights(req), wallet: wallet && { status: wallet.status } };
}
async function requireOn(transaction) {
  if (!await platformEnabled(transaction)) throw fail(403, 'PAYROLL_OFF', 'Payroll is not available right now');
}
// The payroll pages. Changing pay needs `prepare`; reading it and deciding bank changes need either permission.
async function requirePayroll(req, { prepare = false } = {}) {
  const granted = await rights(req);
  const { can_prepare, can_approve } = granted;
  if (!can_prepare && (prepare || !can_approve)) throw fail(403, 'PAYROLL_FORBIDDEN', 'You need payroll permission to do this');
  await requireOn();
  await require('../billing/subscriptions').requireAccess(req.tenant.organizationId, 'hr', { feature: FEATURE });
  return granted;
}
// A person's own pay pages, which don't depend on the plan.
async function requirePayee(req, { on = false } = {}) {
  if (!(await rights(req)).is_payee) throw fail(403, 'PAYROLL_FORBIDDEN', 'Your role has no payslips or bank details in payroll');
  if (on) await requireOn();
}

// Everyone here now who holds one of these rights ('prepare', 'approve'), except this person (null leaves nobody out).
async function holdersOf(organizationId, actions, exceptUserId, transaction) {
  const { select, payable, LEFT } = require('./people');
  const keys = ['hr.super_admin', ...actions.map((action) => `hr.payroll.${action}`)];
  const holders = await select(`SELECT u.user_id ${payable()} AND NOT ${LEFT} AND u.is_active AND r.permissions_managed AND jsonb_exists_any(r.permission_keys, ARRAY[:keys]::text[])`, { organizationId, keys }, transaction);
  return holders.map((row) => row.user_id).filter((userId) => userId !== exceptUserId);
}
// Payroll needs a second person. Only an organization owner may stand in for one, and only while nobody else
// here holds any of these rights.
async function ownerAlone(organizationId, userId, actions, transaction) {
  const owner = await models().OrganizationMembership.count({ where: { organization_id: organizationId, user_id: userId, status: 'active', membership_role: 'owner' }, transaction });
  return Boolean(owner) && !(await holdersOf(organizationId, actions, userId, transaction)).length;
}
// An in-app notice to everyone holding one of these rights, except the person who caused it. Notices never
// carry amounts or account numbers.
async function notifyHolders(organizationId, actions, exceptUserId, notice, transaction) {
  await notify(organizationId, await holdersOf(organizationId, actions, exceptUserId, transaction), notice, transaction);
}
async function notify(organizationId, userIds, { title, message, path, kind }, transaction) {
  await models().Notification.bulkCreate(userIds.map((user_id) => ({ organization_id: organizationId, user_id, title, message, type: 'info', action_url: path, metadata: { kind } })), { transaction });
}

module.exports = { FEATURE, platformEnabled, status, rights, requireOn, requirePayroll, requirePayee, ownerAlone, holdersOf, notifyHolders, notify };
