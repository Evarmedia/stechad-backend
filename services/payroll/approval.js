// Approving a payroll, or a Pay again (docs/payroll.md, "Approving"). This decides what may be paid; payments.js
// sends it. What is approved is exactly what the approver looked at: their revision, their emailed code, the bank
// accounts on the payslips, and money that is there. Fairsure is asked before the transaction, never inside it.
const { randomUUID } = require('node:crypto');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { afterCommit } = require('../../utils/events');
const codes = require('../confirmationCodes');
const access = require('./access');
const payments = require('./payments');
const runs = require('./runs');
const wallets = require('./wallets');

const models = () => require('../../models');
const PURPOSE = 'payroll_approval';
const subjectOf = (run) => `${run.run_id}:${run.revision}`;

// The payroll, if it waits for approval, and is still what the approver saw.
async function waiting(organizationId, id, revision, options) {
  const run = await runs.find(organizationId, id, options);
  if (!run) throw runs.runNotFound();
  if (run.status !== 'submitted' && !(run.status === 'part_paid' && run.pay_again_payslips)) throw runs.wrongStatus(run);
  if (revision !== undefined && run.revision !== revision) throw runs.stale();
  return run;
}
const askerOf = (run) => (run.status === 'part_paid' ? run.pay_again_by_user_id : run.preparer_user_id);
// Why this person may not approve it, or null: a second person has to, unless an owner is alone with it.
async function whyNot(req, run, transaction) {
  if (!(await access.rights(req, transaction)).can_approve) return { code: 'PAYROLL_FORBIDDEN', message: 'You need permission to approve payroll' };
  const again = run.status === 'part_paid';
  if (askerOf(run) !== req.user.user_id || await access.ownerAlone(run.organization_id, req.user.user_id, ['approve'], transaction)) return null;
  return { code: 'PAYROLL_OWN_RUN', message: again ? 'You asked to pay these people again, so someone else must approve it' : 'You submitted this payroll, so someone else must approve it' };
}
async function requireApprover(req, run, transaction) {
  const refused = await whyNot(req, run, transaction);
  if (refused) throw fail(403, refused.code, refused.message);
}
// The payslips approving would pay, and what is in the way. `wallet` is what `wallets.state` said from `since` on.
async function assess(run, wallet, { since, transaction } = {}) {
  const again = run.status === 'part_paid', { organization_id } = run;
  const chosen = (await runs.payslipsOf(run, transaction)).filter((row) => !row.paid_outside && Number(row.net_minor) > 0 && (!again || run.pay_again_payslips.includes(row.payslip_id)));
  const amounts = chosen.map((row) => Number(row.net_minor)), net_minor = amounts.reduce((sum, amount) => sum + amount, 0), total_minor = payments.withFees(amounts);
  const blockers = [], block = (code, message, rows = []) => blockers.push({ code, message, people: rows.map((row) => ({ user_id: row.user_id, payslip_id: row.payslip_id, name: row.person.name })) });
  if (chosen.length) {
    if (await payments.unfinished(organization_id, transaction, since)) {
      const paying = await models().PayrollRun.findOne({ where: { organization_id, status: 'paying' }, attributes: ['period'], transaction });
      block('payments_unfinished', `${paying ? `The payroll for ${runs.monthName(paying.period)} is still being paid. Wait until it is` : 'Payments of this organization are still being made. Wait until they are'} done, then try again.`);
    }
    const problem = payments.walletProblem(wallet, total_minor);
    if (problem) block(problem.code, problem.message);
    // Locked, so an account can't be replaced between this check and the payment.
    const active = new Map((await models().PayrollBankAccount.findAll({ where: { organization_id, user_id: chosen.map((row) => row.user_id), status: 'active' }, transaction, ...(transaction ? { lock: transaction.LOCK.SHARE } : {}) })).map((row) => [row.user_id, row]));
    const moved = chosen.filter((row) => !payments.sameAccount(row.bank, active.get(row.user_id)));
    if (moved.length) block('bank_changed', `${moved.length === 1 ? `${moved[0].person.name}'s bank account has` : `${moved.length} people's bank accounts have`} changed since this was prepared. ${again ? 'Ask to pay them again, so the new account is used.' : 'Return it to draft and refresh it.'}`, moved);
    const over = chosen.filter((row) => Number(row.net_minor) > runs.PAYOUT_LIMIT_MINOR);
    if (over.length) block('over_limit', `One transfer can carry at most ₦1,000,000. ${again ? "These people can't be paid from the wallet." : 'Return this payroll to draft and mark these people as paid outside.'}`, over);
  }
  return { chosen, net_minor, total_minor, blockers };
}
const blocked = ({ blockers }) => Object.assign(fail(409, 'PAYROLL_APPROVAL_BLOCKED', blockers[0].message), { blockers });

async function preview(req, organizationId, id) {
  await waiting(organizationId, id);
  const wallet = await wallets.state(organizationId);
  // Read after the bank answered, so the page and its revision are as new as they can be.
  const run = await waiting(organizationId, id), { chosen, net_minor, total_minor, blockers } = await assess(run, wallet);
  const balance_minor = wallet?.balance_minor ?? null, why_not = await whyNot(req, run);
  const failed = run.status === 'part_paid' && await runs.paymentsOf(run);
  return {
    run: await runs.runView(run), payslips: failed ? chosen.map((row) => runs.payslipView(row, failed.get(row.payslip_id))).sort((a, b) => a.name.localeCompare(b.name)) : null,
    transfers: chosen.length, net_minor, fees_minor: total_minor - net_minor, total_minor, balance_minor, shortfall_minor: balance_minor === null ? null : Math.max(0, total_minor - balance_minor),
    blockers, may_approve: !why_not, why_not,
  };
}
async function sendCode(req, organizationId, id, input) {
  const { user } = req;
  const { run, issued } = await db.transaction(async (transaction) => {
    const row = await waiting(organizationId, id, runs.seen(input), { transaction, lock: transaction.LOCK.UPDATE });
    await requireApprover(req, row, transaction);
    const code = await codes.issue({ purpose: PURPOSE, user, organizationId, subject: subjectOf(row), transaction });
    await runs.audit(user, row, 'approval_code_sent', {}, transaction);
    return { run: row, issued: code };
  });
  const month = runs.monthName(run.period), { name } = await models().Organization.findByPk(organizationId, { attributes: ['name'] });
  try {
    await codes.send({ user, code: issued.code, subject: `Your code to approve payroll for ${month}`, heading: 'Confirm approving payroll', message: `Use this code to approve the ${month} payroll of ${name} on STECHAD. Money is sent as soon as you do. If you didn't ask for this, change your STECHAD password now.` });
  } catch (error) {
    console.error('Payroll code email failed:', error.message);
    throw fail(502, 'EMAIL_UNAVAILABLE', "We couldn't send the code. Try again in a minute.");
  }
  return { email: user.email, expires_at: issued.expires_at };
}

// One payment for each payslip, for exactly what was approved.
async function createPayments(run, chosen, actor, transaction) {
  const last = await runs.paymentsOf(run, transaction), again = run.status === 'part_paid', now = new Date();
  const rows = chosen.map((row) => ({
    organization_id: run.organization_id, kind: 'salary', run_id: run.run_id, payslip_id: row.payslip_id, user_id: row.user_id, attempt: (last.get(row.payslip_id)?.attempt || 0) + 1,
    reference: `SAL-${randomUUID().replaceAll('-', '')}`, amount_minor: Number(row.net_minor), bank: row.bank, approved_by_user_id: actor.user_id, approved_at: now, next_check_at: now,
  }));
  const sum = rows.reduce((total, row) => total + row.amount_minor, 0), { wallet_net_minor, wallet_people } = run.totals;
  // Neither can happen. If one ever does, no money moves.
  if (!again && (sum !== wallet_net_minor || rows.length !== wallet_people)) throw new Error("The payments don't add up to the payroll");
  if (again && (rows.length !== run.pay_again_payslips.length || rows.some((row) => last.get(row.payslip_id)?.status !== 'failed' || Number(last.get(row.payslip_id).amount_minor) !== row.amount_minor))) throw new Error("The payments don't match the ones that failed");
  await models().PayrollPayment.bulkCreate(rows, { transaction });
}
async function approve(req, organizationId, id, input) {
  const { user } = req, revision = runs.seen(input);
  // Everything is checked before the code is used up, and all of it again under lock.
  const seen = await waiting(organizationId, id, revision);
  await requireApprover(req, seen);
  const since = new Date(), wallet = await wallets.state(organizationId), first = await assess(seen, wallet);
  if (first.blockers.length) throw blocked(first);
  await codes.consume({ purpose: PURPOSE, userId: user.user_id, organizationId, subject: subjectOf(seen), code: input?.code });
  const approved = await db.transaction(async (transaction) => {
    // The organization first, so two approvals of one organization wait for each other. NO KEY: audits point at this row.
    const organization = await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    if (organization?.status !== 'active') throw fail(403, 'ORGANIZATION_INACTIVE', 'This organization is not active');
    const run = await waiting(organizationId, id, revision, { transaction, lock: transaction.LOCK.UPDATE });
    await access.requireOn(transaction);
    await require('../billing/subscriptions').requireAccess(organizationId, 'hr', { feature: access.FEATURE, transaction });
    await requireApprover(req, run, transaction);
    const now = await models().PayrollWallet.findByPk(organizationId, { transaction, lock: transaction.LOCK.SHARE });
    const checked = await assess(run, wallet && { ...wallet, status: now.status, restricted: now.spend_restricted }, { since, transaction });
    if (checked.blockers.length) throw blocked(checked);
    await createPayments(run, checked.chosen, user, transaction);
    await runs.audit(user, run, 'run_approved', { pay_again: run.status === 'part_paid', ...(askerOf(run) === user.user_id ? { alone: true } : {}) }, transaction);
    await run.update({ status: 'paying', approver_user_id: user.user_id, approved_at: new Date(), pay_again_payslips: null, revision: run.revision + 1 }, { transaction });
    if (!checked.chosen.length) await payments.updateRun(run, transaction);
    // Not waited for: paying a whole payroll takes minutes.
    afterCommit(transaction, () => { void payments.kick(); });
    return run;
  });
  return runs.runView(approved);
}

const payAgain = (actor, organizationId, id, input) => runs.change(organizationId, id, ['part_paid'], runs.seen(input), async (run, transaction) => {
  const ids = input.payslip_ids;
  if (!Array.isArray(ids) || !ids.length || ids.some((one) => typeof one !== 'string') || new Set(ids).size !== ids.length) throw fail(400, 'PAYROLL_PAY_AGAIN_INVALID', 'Choose the people to pay again');
  const slips = new Map((await runs.payslipsOf(run, transaction)).map((row) => [row.payslip_id, row])), last = await runs.paymentsOf(run, transaction);
  if (ids.some((one) => !slips.has(one))) throw runs.payslipNotFound();
  const chosen = ids.map((one) => slips.get(one)), paid = chosen.find((row) => last.get(row.payslip_id)?.status !== 'failed');
  if (paid) throw fail(409, 'PAYROLL_PAYSLIP_NOT_FAILED', `${paid.person.name} has no failed payment. Reload to see the latest.`);
  const accounts = await models().PayrollBankAccount.findAll({ where: { organization_id: organizationId, user_id: chosen.map((row) => row.user_id), status: 'active' }, transaction });
  const banks = new Map(accounts.map(({ user_id, bank_code, bank_name, account_number, account_name }) => [user_id, { bank_code, bank_name, account_number, account_name }]));
  const problems = chosen.filter((row) => !banks.has(row.user_id)).map((row) => ({ user_id: row.user_id, payslip_id: row.payslip_id, name: row.person.name, code: 'missing_bank', message: `${row.person.name} has no bank account. They add it on their profile.` }));
  if (problems.length) throw Object.assign(fail(422, 'PAYROLL_HAS_PROBLEMS', problems[0].message), { problems });
  for (const row of chosen) await models().PayrollPayslip.update({ bank: banks.get(row.user_id), revision: row.revision + 1 }, { where: { organization_id: organizationId, payslip_id: row.payslip_id }, transaction });
  await runs.audit(actor, run, 'pay_again_requested', { user_ids: chosen.map((row) => row.user_id) }, transaction);
  await access.notifyHolders(organizationId, ['approve'], actor.user_id, { title: 'Payments to approve', message: `${chosen.length === 1 ? 'A payment' : `${chosen.length} payments`} that failed in the payroll for ${runs.monthName(run.period)} should be made again and need your approval.`, path: `/admin/payroll/runs/${run.run_id}`, kind: 'payroll.pay_again_requested' }, transaction);
  return { pay_again_by_user_id: actor.user_id, pay_again_at: new Date(), pay_again_payslips: ids };
});

module.exports = { preview, sendCode, approve, payAgain };
