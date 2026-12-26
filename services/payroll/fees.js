// The payroll fee (docs/payroll.md, "Payroll fee"): one `hr.payroll` unit for each payslip paid from the wallet.
// A payment only leaves a mark on its payslip (`fee_due_at`). This job reads the marks on its own, so whatever
// billing does, no payment waits for it or fails because of it. The usage entry and the cleared mark commit
// together, so a unit is counted once however often this is tried.
const { createHash } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../../config/database');
const subscriptions = require('../billing/subscriptions');
const usage = require('../billing/usage');
const { lockOrganization } = require('../productAccess');
const { runWithoutTenant } = require('../tenantContext');
const { FEATURE } = require('./access');
const people = require('./people');

const models = () => require('../../models');
const AGAIN_MS = 60 * 60000;
// A payslip's entries: +1 under its own ID, then, if its payment comes back, -1, +1 when it is paid again, and so on.
function entryId(payslipId, n) {
  if (!n) return payslipId;
  const hex = createHash('sha256').update(`${payslipId}:${n}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
async function settle(organizationId, payslipId) {
  await db.transaction(async (transaction) => {
    await lockOrganization(organizationId, transaction);
    // Never waits for a payslip: a payment being recorded holds it, and may itself need the organization.
    const slip = await models().PayrollPayslip.findOne({ where: { organization_id: organizationId, payslip_id: payslipId, fee_due_at: { [Op.ne]: null } }, transaction, lock: transaction.LOCK.UPDATE, skipLocked: true });
    if (!slip) return;
    const n = slip.fee_entries, counted = n % 2 === 1, paid = slip.paid_at !== null;
    let written = false;
    if (subscriptions.enabled() && paid && !counted) {
      await usage.record({ organizationId, feature: FEATURE, resourceId: entryId(payslipId, n), transaction, limit: null });
      written = true;
    } else if (!paid && counted) written = await usage.giveBack({ organizationId, feature: FEATURE, resourceId: entryId(payslipId, n - 1), entryId: entryId(payslipId, n), transaction });
    await slip.update({ fee_due_at: null, fee_entries: n + Number(written) }, { transaction });
  });
}
// Everything that is due, once. What billing refuses is refused for the whole organization, so its payslips wait together.
async function run() {
  const slips = people.table('payroll_payslips');
  const due = await people.select(`SELECT organization_id, payslip_id FROM ${slips} WHERE fee_due_at <= :now ORDER BY fee_due_at, payslip_id LIMIT 500`, { now: new Date() });
  const refused = new Set();
  for (const { organization_id: organizationId, payslip_id: payslipId } of due) {
    if (refused.has(organizationId)) continue;
    try { await settle(organizationId, payslipId); } catch (error) {
      if (error.status) refused.add(organizationId); else console.error('Payroll fee failed:', payslipId, error.name, error.message);
      await db.query(`UPDATE ${slips} SET fee_due_at = :later WHERE payslip_id IN (SELECT payslip_id FROM ${slips} WHERE organization_id = :organizationId AND fee_due_at IS NOT NULL ${error.status ? '' : 'AND payslip_id = :payslipId'} FOR UPDATE SKIP LOCKED)`, { replacements: { later: new Date(Date.now() + AGAIN_MS), organizationId, payslipId } });
    }
  }
}
function startScheduler() {
  let running = false;
  const tick = async () => { if (running) return; running = true; try { await runWithoutTenant(run); } catch (error) { console.error('Payroll fees failed:', error.name, error.message); } finally { running = false; } };
  const timer = setInterval(tick, 60000); timer.unref(); return timer;
}

module.exports = { run, startScheduler };
