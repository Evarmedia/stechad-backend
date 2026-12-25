// Who may do what in Payroll, decided in one place (docs/payroll.md, "Access").
//   preparers and approvers  the HR permissions below; an HR super admin has both, because roles saved
//                            before payroll existed don't hold the new keys. Other admins see nothing.
//   payees                   every HR member except talent, for their own bank account and payslips.
const { fail } = require('../billing/domain');

const FEATURE = 'hr.payroll';
const models = () => require('../../models');

async function platformEnabled() {
  return Boolean((await models().PayrollSettings.findByPk('platform'))?.enabled);
}
async function rights(req) {
  const granted = await require('../../utils/permissions').effectivePermissions(req.user);
  const can = (action) => granted.includes('hr.super_admin') || granted.includes(`hr.payroll.${action}`);
  return { can_prepare: can('prepare'), can_approve: can('approve'), is_payee: req.tenant.role.role_key !== 'talent' };
}
// For the menus: says what is missing instead of refusing.
async function status(req) {
  const features = await require('../billing/subscriptions').enabledFeatures(req.tenant.organizationId);
  return { enabled: await platformEnabled(), included: features.includes(FEATURE), ...await rights(req), wallet: null };
}
async function requireOn() {
  if (!await platformEnabled()) throw fail(403, 'PAYROLL_OFF', 'Payroll is not available right now');
}
// The payroll pages. Changing pay needs `prepare`; reading it and deciding bank changes need either permission.
async function requirePayroll(req, { prepare = false } = {}) {
  const { can_prepare, can_approve } = await rights(req);
  if (!can_prepare && (prepare || !can_approve)) throw fail(403, 'PAYROLL_FORBIDDEN', 'You need payroll permission to do this');
  await requireOn();
  await require('../billing/subscriptions').requireAccess(req.tenant.organizationId, 'hr', { feature: FEATURE });
}
// A person's own pay pages, which don't depend on the plan.
async function requirePayee(req, { on = false } = {}) {
  if (!(await rights(req)).is_payee) throw fail(403, 'PAYROLL_FORBIDDEN', 'Payroll is for staff');
  if (on) await requireOn();
}

module.exports = { status, requireOn, requirePayroll, requirePayee };
