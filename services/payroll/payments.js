// Sending an organization's payments and finding out what became of them (docs/payroll.md, "Paying").
// This moves real money, and must send each payment once or not at all through crashes, timeouts and several
// server processes:
//   1. claim one payment and commit it as `sending`. While the claim lasts nobody else touches it;
//   2. ask Fairsure, outside any transaction. Every try of a payment carries the same reference, so Fairsure
//      refuses a repeat. No clear answer: ask for its record under our reference. Nothing is guessed;
//   3. commit what Fairsure said, only while the claim is still ours. If we die on the way the claim runs out,
//      and the next worker starts by asking for the record.
// The payroll's row, or the withdrawal's, is always locked before its payments, so workers never wait for each other
// in a circle. Salaries and withdrawals (withdrawals.js) go through here alike. What differs: a payroll that can't be
// paid goes on hold and waits, a withdrawal has failed as soon as it certainly didn't go out.
const { createHmac } = require('node:crypto');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { equalHex } = require('../billing/providers');
const { runWithoutTenant } = require('../tenantContext');
const { afterCommit } = require('../../utils/events');
const { personalFeaturePath } = require('../../utils/roleUtils');
const access = require('./access');
const applications = require('./applications');
const fairsure = require('./fairsure');
const notices = require('./notices');
const people = require('./people');
const runs = require('./runs');
const wallets = require('./wallets');

const models = () => require('../../models');
const withdrawals = () => require('./withdrawals');
const LANES = 3; // payments in flight at once, per server process
const CLAIM_MS = 120000; // longer than the calls one payment can need, at 20 s each
const HOLD_MS = 5 * 60000; // before a wallet that couldn't pay is asked about again; a deposit cuts it short
const DAY = 86400000;
const UNFINISHED = ['queued', 'sending', 'pending'];
const SYSTEM = { first_name: 'STECHAD' }; // who audits name for what happens by itself
// When a payment is looked at next: unfinished ones after growing gaps, for as long as it takes. A settled one once
// more, a day later, in case the news that a bank returned it never reaches us.
const later = (payment) => ({ checks: payment.checks + 1, next_check_at: new Date(Date.now() + Math.min(30000 * 2 ** payment.checks, 3600000)) });
const dayAfter = (settledAt) => ({ next_check_at: +settledAt + DAY > Date.now() ? new Date(+settledAt + DAY) : null });

// ---- What a payment needs ----
// Fairsure's fee table: up to this amount, this fee. What it really charged comes back with the payment.
const FEES = [[2000000, 1000], [4999999, 2500], [Infinity, 5000]];
const expectedFee = (amountMinor) => FEES.find(([upTo]) => amountMinor <= upTo)[1];
const withFees = (amounts) => amounts.reduce((sum, amount) => sum + amount + expectedFee(amount), 0);
// The most one payment can take from this balance and still leave its fee: the best of what each fee allows.
const most = (balanceMinor) => Math.max(...FEES.map(([upTo, fee]) => Math.min(balanceMinor - fee, upTo)));
const naira = (minor) => `₦${(minor / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
const CLOSED = {
  creating: ['wallet_missing', 'This organization has no payroll wallet yet.'],
  frozen: ['wallet_frozen', 'STECHAD froze this wallet, so nothing can be paid from it for now. Contact STECHAD support.'],
  closed: ['wallet_closed', 'This wallet is closed.'],
};
// What stops this wallet (as `wallets.state` gives it) from paying this much, or null. Approvers and the worker get the same answer.
function walletProblem(wallet, neededMinor) {
  const [code, message] = CLOSED[wallet ? wallet.status : 'creating']
    || (!wallet.live && ['wallet_unreachable', "We couldn't reach FairsurePay to check the wallet. Try again in a minute."])
    || (wallet.restricted && ['wallet_restricted', wallets.spending(wallet).explanation])
    || (wallet.balance_minor < neededMinor && ['wallet_short', `The wallet is ${naira(neededMinor - wallet.balance_minor)} short, with FairsurePay's fees. FairsurePay keeps about 1% of what you add, at most ₦350, so send a little more.`])
    || [];
  return code ? { code, message } : null;
}
// Whether an account copied onto a payslip is still the person's active one.
const sameAccount = (bank, active) => ['bank_code', 'account_number'].every((key) => bank?.[key] && bank[key] === active?.[key]);
// Payments not finished yet. With `since`, also those approved or settled after that moment: a balance read before then is out of date.
const unfinished = (organizationId, transaction, since = null) => {
  const { Op } = require('sequelize');
  return models().PayrollPayment.count({ where: { organization_id: organizationId, [Op.or]: [{ status: UNFINISHED }, ...(since ? [{ approved_at: { [Op.gte]: since } }, { settled_at: { [Op.gte]: since } }] : [])] }, transaction });
};
// What to tell whoever has to wait for them. Waiting is not enough while a payroll is on hold, and most holds only STECHAD can end.
async function whyUnfinished(organizationId, transaction) {
  const { PayrollRun, PayrollWithdrawal, PayrollPayment } = models(), where = { organization_id: organizationId };
  const run = await PayrollRun.findOne({ where: { ...where, status: 'paying' }, attributes: ['period', 'hold_code', 'hold_reason'], transaction });
  if (run?.hold_code) {
    const support = run.hold_code === 'wallet_short' || run.hold_reason.includes('STECHAD support') ? '' : ' Contact STECHAD support.';
    return `The payroll for ${runs.monthName(run.period)} is ${run.hold_code === 'unconfirmed' ? 'still being paid' : 'on hold'}. ${run.hold_reason}${support}`;
  }
  if (run) return `The payroll for ${runs.monthName(run.period)} is still being paid. Wait until it is done, then try again.`;
  const sending = await PayrollPayment.findOne({ where: { ...where, kind: 'withdrawal', status: UNFINISHED }, attributes: ['payment_id'], transaction });
  const withdrawal = sending && await PayrollWithdrawal.findOne({ where: { payment_id: sending.payment_id }, attributes: ['holds_told'], transaction });
  if (withdrawal?.holds_told?.length) return "FairsurePay hasn't confirmed a withdrawal from the payroll wallet. STECHAD is looking into it. Contact STECHAD support.";
  return 'Payments of this organization are still being made. Wait until they are done, then try again.';
}

// ---- Holds ----
const REFUSED = {
  wallet_restricted: 'FairsurePay has stopped payments from this wallet. Contact STECHAD support.',
  wallet_short: "The wallet doesn't hold enough for the payments that are left, with FairsurePay's fees. Add money and they are sent by themselves.",
  refused: 'FairsurePay refused a payment and did not say clearly why. STECHAD is looking into it. The rest wait until it is solved.',
  record_mismatch: "FairsurePay's record of a payment doesn't match ours. STECHAD is looking into it. The rest wait until it is solved.",
  unconfirmed: 'A day after approval some payments are still not confirmed by FairsurePay. STECHAD is looking into it. Nothing is stopped, and they are still being checked.',
};
const FROM_WALLET = ['wallet_restricted', 'wallet_short'];
const FOR_OPERATORS = { wallet_restricted: 'FairsurePay allows no payments from its wallet.', refused: 'FairsurePay refused a payment for a reason we do not recognise.', record_mismatch: "FairsurePay's record of a payment doesn't match ours, or is gone.", unconfirmed: 'a day after approval a payment is still not confirmed. It may wait for someone in the FairsurePay dashboard, or FairsurePay cannot be reached.' };
const managers = (run) => [...new Set([run.preparer_user_id, run.approver_user_id, run.pay_again_by_user_id].filter(Boolean))];
const tellManagers = (run, title, message, kind, transaction) => access.notify(run.organization_id, managers(run), { title, message, path: `/admin/payroll/runs/${run.run_id}`, kind: `payroll.${kind}` }, transaction);
function tellOperators(transaction, run, problem, reference) {
  notices.tellOperators(transaction, run.organization_id, (name) => ({ subject: `${name}'s payroll needs you`, heading: 'A payroll needs STECHAD', message: `${name}: ${problem}`, detail: reference ? `Look up payment ${reference} in the FairsurePay dashboard.` : "Look at the organization's wallet in the FairsurePay dashboard." }), '/platform-admin.html?view=payroll');
}
// What a payment is for: its payroll or its withdrawal, locked.
const purposeOf = (payment, transaction) => {
  const locked = { transaction, lock: transaction.LOCK.UPDATE };
  return payment.kind === 'withdrawal' ? models().PayrollWithdrawal.findOne({ where: { payment_id: payment.payment_id }, ...locked }) : models().PayrollRun.findByPk(payment.run_id, locked);
};
// Why a payroll isn't getting on. People hear about each reason once until it is over, also when several take turns. The payroll is locked.
// A withdrawal only gets here with a problem STECHAD must look at, and has no hold to show: people are told once, whatever it is.
async function hold(run, { code, message = REFUSED[code] }, transaction, reference) {
  if (run.withdrawal_id) {
    const told = run.holds_told || [];
    if (told.includes(code) || !await models().PayrollPayment.count({ where: { payment_id: run.payment_id, status: UNFINISHED }, transaction })) return;
    await run.update({ holds_told: [...told, code] }, { transaction });
    if (!told.length) await withdrawals().tellManagers(run, 'unconfirmed', transaction);
    return tellOperators(transaction, run, FOR_OPERATORS[code], reference);
  }
  if (run.status !== 'paying') return; // another worker just finished it
  if (FROM_WALLET.includes(code)) await models().PayrollPayment.update({ next_check_at: new Date(Date.now() + HOLD_MS) }, { where: { organization_id: run.organization_id, run_id: run.run_id, status: 'queued', sent_at: null }, transaction });
  if (run.hold_code === code && run.hold_reason === message) return;
  const told = run.holds_told || [];
  await run.update({ hold_code: code, hold_reason: message, ...(run.hold_code === code ? {} : { held_at: new Date() }), holds_told: [...new Set([...told, code])], revision: run.revision + 1 }, { transaction });
  if (told.includes(code)) return;
  await runs.audit(SYSTEM, run, 'run_held', { code }, transaction);
  const month = runs.monthName(run.period);
  if (code === 'unconfirmed') await tellManagers(run, 'Some payments are not confirmed yet', `A day after approval, some payments in the payroll for ${month} are still not confirmed. Nothing is stopped, and STECHAD is looking into it.`, 'run_held', transaction);
  else await tellManagers(run, 'Payroll on hold', `The payroll for ${month} is on hold. Open it to see why.`, 'run_held', transaction);
  if (FOR_OPERATORS[code]) tellOperators(transaction, run, FOR_OPERATORS[code], reference);
}

// ---- Where a payroll stands ----
// After one of its payments moved, or when there was nothing to send. The payroll is locked. `released`: a payment got through, so a hold is over.
// `solved`: one that needed STECHAD did. If another still does, the next look says so, and that is news.
async function updateRun(run, transaction, { released = false, solved = false } = {}) {
  const [counts] = await people.select(`SELECT
    (SELECT COUNT(*) FROM ${people.table('payroll_payments')} WHERE organization_id = :organizationId AND run_id = :runId AND status IN (:unfinished)) AS moving,
    (SELECT COUNT(*) FROM ${people.table('payroll_payments')} WHERE organization_id = :organizationId AND run_id = :runId AND problem IS NOT NULL) AS stuck,
    (SELECT COUNT(*) FROM ${people.table('payroll_payslips')} WHERE organization_id = :organizationId AND run_id = :runId AND NOT paid_outside AND net_minor > 0 AND paid_at IS NULL) AS unpaid`,
  { organizationId: run.organization_id, runId: run.run_id, unfinished: UNFINISHED }, transaction);
  const [moving, stuck, unpaid] = [counts.moving, counts.stuck, counts.unpaid].map(Number);
  const before = run.status, status = moving ? 'paying' : unpaid ? 'part_paid' : 'paid';
  // `unconfirmed` is about time, so another payment getting through doesn't make it news again.
  const told = status === 'paying' && run.holds_told?.includes('unconfirmed') ? ['unconfirmed'] : null;
  await run.update({ status, revision: run.revision + 1, ...(status !== 'paying' || solved || (released && !stuck) ? { hold_code: null, hold_reason: null, held_at: null, holds_told: told } : {}) }, { transaction });
  if (status === 'paying') return;
  await tellPeople(run, transaction);
  if (status === before) return;
  const month = runs.monthName(run.period);
  await runs.audit(SYSTEM, run, `run_${status}`, {}, transaction);
  if (status === 'paid') await tellManagers(run, 'Payroll paid', `Everyone in the payroll for ${month} has been paid.`, 'run_paid', transaction);
  else await tellManagers(run, 'Payroll partly paid', `${unpaid === 1 ? '1 person' : `${unpaid} people`} in the payroll for ${month} could not be paid. Open it to see why and pay them again.`, 'run_part_paid', transaction);
}
// Of these people, the ones who can still open their payslips, with where each one's are.
async function readers(organizationId, userIds, transaction) {
  if (!userIds.length) return [];
  const rows = await people.select(`SELECT u.user_id, u.email, u.first_name, r.role_key ${people.payable()} AND NOT ${people.LEFT} AND p.user_id IN (:userIds)`, { organizationId, userIds }, transaction);
  return rows.map((row) => ({ ...row, path: personalFeaturePath({ role: { role_key: row.role_key } }, 'payslips') }));
}
// In the app with the change itself, by email after it. Neither says how much.
async function tell(run, userIds, { title, message, kind, detail, copy }, transaction) {
  const everyone = await readers(run.organization_id, userIds, transaction);
  for (const path of new Set(everyone.map((one) => one.path))) await access.notify(run.organization_id, everyone.filter((one) => one.path === path).map((one) => one.user_id), { title, message, path, kind }, transaction);
  if (everyone.length) afterCommit(transaction, async () => {
    const { name } = await models().Organization.findByPk(run.organization_id, { attributes: ['name'] });
    // Not waited for: a large payroll is hundreds of emails, and one that fails changes nothing.
    void (async () => { for (const one of everyone) await notices.email(one, name, { ...copy(name), detail }, one.path); })();
  });
}
async function tellPeople(run, transaction) {
  const { Op } = require('sequelize'), { PayrollPayslip } = models(), month = runs.monthName(run.period);
  const ready = { organization_id: run.organization_id, run_id: run.run_id, told_at: null, [Op.or]: [{ paid_outside: true }, { paid_at: { [Op.ne]: null } }] };
  const slips = await PayrollPayslip.findAll({ where: ready, attributes: ['user_id'], raw: true, transaction });
  if (!slips.length) return;
  await PayrollPayslip.update({ told_at: new Date() }, { where: ready, transaction });
  await tell(run, slips.map((slip) => slip.user_id), {
    title: 'Payslip ready', message: `Your payslip for ${month} is ready.`, kind: 'payroll.payslip_ready', detail: 'Open STECHAD to see it and download the PDF.',
    copy: (name) => ({ subject: `Your ${month} payslip from ${name} is ready`, heading: 'Your payslip is ready', message: `Your payslip from ${name} for ${month} is ready.` }),
  }, transaction);
}
async function tellReturned(run, payment, transaction) {
  const month = runs.monthName(run.period);
  await runs.audit(SYSTEM, run, 'payment_returned', { user_id: payment.user_id }, transaction, { target_type: 'PayrollPayment', target_id: payment.payment_id });
  await tellManagers(run, 'A payment came back', `A bank returned a payment from the payroll for ${month}. Open it to see whose, and pay them again.`, 'payment_returned', transaction);
  await tell(run, [payment.user_id], {
    title: 'Your pay came back', message: `Your bank returned your pay for ${month}. Check your bank details and talk to HR.`, kind: 'payroll.payment_returned', detail: 'Check that your bank details are right and talk to HR. They can pay you again.',
    copy: (name) => ({ subject: `Your ${month} pay from ${name} came back`, heading: 'Your pay came back', message: `Your bank returned your pay from ${name} for ${month}.` }),
  }, transaction);
}

// ---- One payment ----
// The bank's own words, without numbers long enough to be an account.
function bankSaid(said, before) {
  const words = notices.hideNumbers((said || '').toWellFormed().replace(/^\s*\w{1,4}\s*\|\s*/, '').replace(/\p{Cc}+/gu, ' ').trim()).slice(0, 200);
  return `${before === 'succeeded' ? 'The bank returned this payment.' : 'The bank could not make this payment.'}${words ? ` It said: ${words}` : ''}`;
}
const NOT_ACCEPTED = { account: 'FairsurePay refused these bank details. Check them with the person, then pay them again.', amount: 'The amount is more than FairsurePay sends in one payment.', moved: 'The bank account changed after this was approved. Pay them again to use the new one.' };
// Why a withdrawal that didn't go out has failed. The rest have a sentence of their own.
const NOT_WITHDRAWN = {
  wallet_short: "The wallet didn't hold enough for this amount and FairsurePay's fee, so nothing was sent. Ask for a smaller amount.",
  wallet_restricted: 'FairsurePay has stopped payments from this wallet, so nothing was sent. Contact STECHAD support.',
  wallet_suspended: 'FairsurePay has stopped payments from this wallet, so nothing was sent. Contact STECHAD support.',
  account: 'FairsurePay refused the company account, so nothing was sent. Contact STECHAD support.',
  amount: NOT_ACCEPTED.amount,
  moved: 'The company account changed after this was approved, so nothing was sent. Ask for it again.',
  unknown: 'FairsurePay refused this and did not say clearly why, so nothing was sent. STECHAD is looking into it.',
};
// What Fairsure only says after it has looked for the reference, so it proves that it doesn't have the payment. Bad
// details, and words we don't know, may come before that.
const PROVES_UNSENT = ['wallet_short', 'wallet_restricted', 'wallet_suspended', 'amount'];
// Records what Fairsure's own record says. The payroll (or the withdrawal) and the payment are locked, and the record is known to be ours.
async function land(run, payment, { status, fee_minor, transaction_id, said, reason }, transaction) {
  const before = payment.status, finished = !UNFINISHED.includes(before), settles = status !== 'pending';
  const facts = { claimed_until: null, fee_minor: fee_minor ?? payment.fee_minor, provider_transaction_id: transaction_id ?? payment.provider_transaction_id };
  if (finished && (status === before || (before === 'succeeded' && !settles))) return payment.update({ ...facts, ...dayAfter(payment.settled_at) }, { transaction });
  if (status === before && !payment.problem) return payment.update({ ...facts, ...later(payment) }, { transaction });
  if (before === 'failed' && payment.kind === 'salary') {
    const { Op } = require('sequelize');
    const other = await models().PayrollPayment.findOne({ where: { payslip_id: payment.payslip_id, status: { [Op.ne]: 'failed' } }, transaction });
    // It asks about this one before it is sent, and is dropped then.
    if (other?.status === 'queued') return payment.update({ claimed_until: null, ...later(payment) }, { transaction });
    if (other) {
      await runs.audit(SYSTEM, run, 'payment_doubled', { user_id: payment.user_id }, transaction, { target_type: 'PayrollPayment', target_id: payment.payment_id });
      tellOperators(transaction, run, 'a payment FairsurePay had reported as failed went through after all, and a second one was already sent. Someone may have been paid twice.', payment.reference);
      return payment.update({ ...facts, next_check_at: null }, { transaction });
    }
  }
  const now = new Date(), solved = Boolean(payment.problem), released = +payment.sent_at > +run.held_at;
  await payment.update({
    ...facts, status, problem: null, settled_at: settles ? now : null, failure_reason: status === 'failed' ? reason || bankSaid(said, before) : null,
    ...(settles ? dayAfter(now) : later(payment)),
  }, { transaction });
  if (payment.kind === 'withdrawal') return withdrawals().landed(run, payment, before, transaction);
  // The account it really went to, whatever was chosen for another try since.
  await models().PayrollPayslip.update({ ...(status === 'succeeded' ? { paid_at: now, bank: payment.bank } : { paid_at: null, told_at: null }), fee_due_at: now }, { where: { organization_id: run.organization_id, payslip_id: payment.payslip_id }, transaction });
  if (run.pay_again_payslips?.includes(payment.payslip_id)) await run.update({ pay_again_payslips: null }, { transaction });
  if (before === 'succeeded') await tellReturned(run, payment, transaction);
  return updateRun(run, transaction, { released, solved });
}
// The right amount, from the organization's wallet: never from STECHAD's own, nor from one Fairsure doesn't name.
const isOurs = (payment, record, externalRef) => record.amount_minor === Number(payment.amount_minor)
  && (record.wallet_ref === null ? record.wallet_type === 'MERCHANT_SUB_USER' : record.wallet_ref === externalRef && record.wallet_type !== 'MERCHANT_MAIN');
// Commits the outcome of one look or one try:
//   record      Fairsure's record of it
//   absent      looked up, and Fairsure has none
//   refused     why Fairsure refused it, with no record of it; `tried` when an earlier try may still have gone out
//   replaces    an earlier payment that went through after all, with its record; this one was not sent
//   mismatched  an earlier payment's record isn't ours, or is gone; this one was not sent
//   missing     Fairsure says it knows the reference, and has no record of it
//   moved       HR replaced the account before this was ever sent
//   notSent     not sent this time, for no lasting reason
//   none of them: no clear answer
async function apply(claimed, externalRef, outcome) {
  const { PayrollPayment } = models();
  await db.transaction(async (transaction) => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const run = await purposeOf(claimed, transaction), payment = await PayrollPayment.findByPk(claimed.payment_id, locked);
    // Our claim ran out and another worker has it. That one asks Fairsure itself, so this answer may be old.
    if (+payment.claimed_until !== +claimed.claimed_until) return;
    const save = (values) => payment.update({ claimed_until: null, ...values }, { transaction });
    const { record, refused, replaces, tried } = outcome;
    // Without `sent_at` it certainly never went out. With it, it is looked up before anything else is done with it.
    const unsent = { status: 'queued', sent_at: tried ? payment.sent_at : null };
    const stuck = async (code, values = {}) => { await save({ ...values, ...later(payment), problem: code }); await hold(run, { code }, transaction, payment.reference); };
    // When a withdrawal has failed: refused before anything can have gone out, or refused under the same reference a day
    // after its approval. That Fairsure has no record of it never proves that, nor does any refusal once Fairsure said it
    // knows the reference. One that waited for a day may have been sent only just now, so it also gets five looks, as in `work`.
    const back = payment.kind === 'withdrawal', dayOld = +payment.approved_at <= Date.now() - DAY && payment.checks >= 5;
    const lost = back && (outcome.moved ? 'moved' : refused && (!tried || (dayOld && payment.problem !== 'record_mismatch' && PROVES_UNSENT.includes(refused))) ? refused : null);

    if (record && !isOurs(payment, record, externalRef)) {
      if (UNFINISHED.includes(payment.status)) await stuck('record_mismatch');
      else { await save(dayAfter(payment.settled_at)); tellOperators(transaction, run, FOR_OPERATORS.record_mismatch, payment.reference); }
    } else if (record) await land(run, payment, record, transaction);
    else if (replaces) {
      // The earlier one counts again.
      const now = new Date();
      await save({ status: 'failed', settled_at: now, ...dayAfter(now), problem: null, failure_reason: `An earlier payment to this person went through after all${tried ? '. FairsurePay has no record of this one.' : ', so this one was not sent.'}` });
      await land(run, await PayrollPayment.findByPk(replaces.payment_id, locked), replaces.record, transaction);
    } else if (outcome.mismatched) await stuck('record_mismatch', unsent);
    else if (lost) {
      await land(run, payment, { status: 'failed', reason: NOT_WITHDRAWN[lost] }, transaction);
      if (lost === 'unknown') tellOperators(transaction, run, FOR_OPERATORS.refused, payment.reference);
    } else if (back && refused) await save({ ...unsent, ...later(payment) });
    else if (outcome.moved) await land(run, payment, { status: 'failed', reason: NOT_ACCEPTED.moved }, transaction);
    else if (NOT_ACCEPTED[refused] && !tried) await land(run, payment, { status: 'failed', reason: NOT_ACCEPTED[refused] }, transaction);
    else if (NOT_ACCEPTED[refused] || refused === 'unknown') await stuck('refused', unsent);
    else if (refused) {
      await save({ ...unsent, ...later(payment), problem: null });
      await hold(run, { code: refused === 'wallet_suspended' ? 'wallet_restricted' : refused }, transaction);
    } else if (outcome.notSent) await save({ ...unsent, ...later(payment) });
    else if (outcome.absent && payment.status === 'sending') await save({ status: 'queued', next_check_at: new Date() });
    else if (outcome.absent && payment.status === 'queued') await save(later(payment));
    // Fairsure had it and now has no record: people have to look. One it accepted is never sent again.
    else if (outcome.missing || (outcome.absent && payment.status === 'pending')) await stuck('record_mismatch');
    else if (outcome.absent) await save(dayAfter(payment.settled_at));
    else await save(later(payment));
  });
}
// Fairsure's record under a reference: null when it has none, undefined when it gives no clear answer.
const lookUp = (reference) => fairsure.findPayout(reference).catch((error) => { if (error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') throw error; });
async function look(payment) {
  const record = await lookUp(payment.reference);
  return record ? { record } : { absent: record === null };
}
async function send(payment, externalRef, tried) {
  // An earlier try may have gone out without an answer: then its own record decides everything.
  const own = tried ? await lookUp(payment.reference) : null;
  if (own || own === undefined) return own ? { record: own } : { notSent: true };
  // Before a second payment the first must still have failed: Fairsure can try one again from its own dashboard.
  for (const earlier of payment.attempt === 1 ? [] : await models().PayrollPayment.findAll({ where: { organization_id: payment.organization_id, payslip_id: payment.payslip_id, status: 'failed' } })) {
    const record = await lookUp(earlier.reference);
    if (record === undefined) return { notSent: true };
    if (record ? !isOurs(earlier, record, externalRef) : earlier.provider_transaction_id) return { mismatched: true };
    if (record && record.status !== 'failed') return { replaces: { payment_id: earlier.payment_id, record } };
  }
  const run = payment.kind === 'salary' && await models().PayrollRun.findByPk(payment.run_id, { attributes: ['period'] });
  // A process that was asleep since its claim must not send: someone else may have finished this payment meanwhile.
  if (payment.claimed_until - Date.now() < CLAIM_MS / 2) return { notSent: true };
  const answer = await fairsure.payout({ externalUserRef: externalRef, reference: payment.reference, amountMinor: Number(payment.amount_minor), bank: payment.bank, narration: run ? `Salary ${runs.monthName(run.period)}` : 'Payroll wallet withdrawal' })
    .catch((error) => { if (error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') throw error; return {}; });
  if (answer.record) return answer;
  // Repeated, refused or no clear answer: only its record says whether money moved.
  const record = await lookUp(payment.reference);
  if (record) return { record };
  // A clear refusal: nothing went out, whatever the lookup says. It is tried again.
  if (record === undefined && answer.refused) return { notSent: true };
  // No record right after an unclear answer proves nothing, because the first try may still be on its way in. It is looked up again later.
  // But a withdrawal must remember that Fairsure knows it, also when the lookup got no answer: no later refusal may call it failed.
  return record === null ? { refused: answer.refused, missing: answer.repeated } : { missing: payment.kind === 'withdrawal' && answer.repeated };
}

// ---- The worker ----
// Our side's reasons not to send, read again for every payment. Locking the wallet makes a freeze wait for this
// claim, or this claim see the freeze. Withdrawals go on while payroll is off or the organization is deactivated.
async function stopped({ organization_id: organizationId, kind }, transaction) {
  if (kind === 'salary' && !await access.platformEnabled(transaction)) return { code: 'payroll_off', message: 'STECHAD has switched payroll off for now. The payments that are left are sent by themselves once it is back.' };
  const organization = await models().Organization.findByPk(organizationId, { transaction });
  if (organization?.status !== 'active' && !(kind === 'withdrawal' && organization?.status === 'deactivated')) return { code: 'organization_inactive', message: 'This organization is not active, so nothing is sent for it.' };
  const wallet = await models().PayrollWallet.findByPk(organizationId, { transaction, ...(transaction ? { lock: transaction.LOCK.SHARE } : {}) });
  return wallet?.status === 'active' ? null : walletProblem(wallet, 0);
}
// Payments of an organization that was erased have no payroll or withdrawal any more: they are only kept.
const due = () => `p.next_check_at <= :now AND (p.claimed_until IS NULL OR p.claimed_until <= :now) AND (p.run_id IS NOT NULL OR EXISTS (SELECT 1 FROM ${people.table('payroll_withdrawals')} w WHERE w.payment_id = p.payment_id))`;
// Queued, and nothing else in its payroll needs STECHAD first. The payment with the problem is itself what is tried again.
const sendable = () => `p.status = 'queued' AND (p.problem IS NOT NULL OR NOT EXISTS (SELECT 1 FROM ${people.table('payroll_payments')} other WHERE other.organization_id = p.organization_id AND other.run_id = p.run_id AND other.problem IS NOT NULL))`;
const holdFor = (payment, problem, reference) => db.transaction(async (transaction) => { await hold(await purposeOf(payment, transaction), problem, transaction, reference); });
// Our side can't send this: its payroll goes on hold. A withdrawal has failed, unless it may have gone out: that one is looked up.
async function refuse(payment, problem) {
  if (payment.kind === 'salary') return holdFor(payment, problem);
  await db.transaction(async (transaction) => {
    const withdrawal = await purposeOf(payment, transaction), row = await models().PayrollPayment.findByPk(payment.payment_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (row.status !== 'queued' || row.sent_at || +row.claimed_until > Date.now()) return;
    await land(withdrawal, row, { status: 'failed', reason: NOT_WITHDRAWN[problem.code] || problem.message }, transaction);
  });
}
// Our side no longer stops it, and Fairsure can't say whether the wallet does. So an earlier reason may be over, and
// must not hide that nothing is confirmed. If it isn't over it comes back, and nobody is told twice.
const forgetHold = (runId) => models().PayrollRun.update({ hold_code: null, hold_reason: null, held_at: null, revision: db.literal('revision + 1') }, { where: { run_id: runId, status: 'paying', hold_code: ['payroll_off', 'organization_inactive', 'wallet_missing', 'wallet_frozen', 'wallet_closed', ...FROM_WALLET] } });
// Whether this organization's wallet can pay everything it still has to send.
async function ready(payment) {
  const { organization_id: organizationId } = payment;
  let problem = await stopped(payment);
  if (!problem) {
    // The balance first: a payment that leaves in between then counts for less, never for more.
    const wallet = await wallets.state(organizationId);
    const queued = await models().PayrollPayment.findAll({ where: { organization_id: organizationId, status: 'queued' }, attributes: ['amount_minor', 'sent_at', 'next_check_at'], raw: true });
    problem = walletProblem(wallet, withFees(queued.map((row) => Number(row.amount_minor))));
    // A withdrawal that may have gone out is sent again all the same: Fairsure's answer to its reference decides.
    if (payment.kind === 'withdrawal' && FROM_WALLET.includes(problem?.code) && queued.some((row) => row.sent_at)) return true;
    // One that may have gone out can be exactly what the wallet lacks. It is looked up first.
    if (problem?.code === 'wallet_short' && queued.some((row) => row.sent_at && row.next_check_at <= new Date())) return false;
  }
  // A withdrawal has no hold to forget.
  if (problem?.code === 'wallet_unreachable') await forgetHold(payment.run_id);
  else if (problem) await refuse(payment, problem);
  return !problem;
}
// The account a payment has to match: the person's active one, or the company's as STECHAD verified it. Locked, so it can't change meanwhile.
async function rightAccount({ organization_id, user_id, kind }, transaction) {
  const locked = { transaction, lock: transaction.LOCK.SHARE };
  if (kind === 'salary') return models().PayrollBankAccount.findOne({ where: { organization_id, user_id, status: 'active' }, ...locked });
  const application = await models().PayrollApplication.findOne({ where: { organization_id }, ...locked });
  return application && applications.accountView(application);
}
const NOBODY = '00000000-0000-0000-0000-000000000000';
// The next payment that was due when this round began: to send when it may go, to look up when it may have gone.
async function claim(paying, now) {
  return db.transaction(async (transaction) => {
    const { PayrollPayment } = models(), may = `(p.organization_id IN (:paying) AND ${sendable()})`;
    const [found] = await people.select(`SELECT p.payment_id, ${may} AS may_go FROM ${people.table('payroll_payments')} p WHERE ${due()} AND (p.status <> 'queued' OR p.sent_at IS NOT NULL OR ${may})
      ORDER BY p.next_check_at, p.payment_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`, { now, paying: [NOBODY, ...paying] }, transaction);
    if (!found) return null;
    const payment = await PayrollPayment.findByPk(found.payment_id, { transaction }), tried = Boolean(payment.sent_at), claimed_until = new Date(Date.now() + CLAIM_MS);
    if (!found.may_go) return { payment: await payment.update({ claimed_until }, { transaction }), action: look };
    const problem = await stopped(payment, transaction);
    if (problem) return { payment, problem };
    // The same check as when it was approved. One that may have gone out keeps its account and its reference.
    if (!tried && !sameAccount(payment.bank, await rightAccount(payment, transaction))) return { payment: await payment.update({ claimed_until }, { transaction }), action: () => ({ moved: true }) };
    return { payment: await payment.update({ status: 'sending', sent_at: new Date(), claimed_until }, { transaction }), action: send, tried };
  });
}
async function step(paying, now) {
  const job = await claim(paying, now);
  if (!job) return false;
  const { payment, action, problem, tried } = job;
  if (problem) { paying.delete(payment.organization_id); await refuse(payment, problem); return true; }
  try {
    const { external_ref } = await models().PayrollWallet.findByPk(payment.organization_id, { attributes: ['external_ref'] });
    await apply(payment, external_ref, { ...await action(payment, external_ref, tried), tried });
  } catch (error) {
    // The claim runs out by itself, and the payment is looked up then.
    console.error('Payroll payment step failed:', error.name, error.message);
  }
  return true;
}
const inLanes = (next) => Promise.all(Array.from({ length: LANES }, async () => { while (await next()); }));
// Everything that is due, once. Safe to run anywhere, any number of times at once.
async function work() {
  const now = new Date(), table = people.table('payroll_payments');
  const waiting = await people.select(`SELECT DISTINCT p.organization_id, p.kind, p.run_id, CASE WHEN p.run_id IS NULL THEN p.payment_id END AS payment_id FROM ${table} p WHERE ${due()} AND ${sendable()}`, { now });
  const paying = new Set();
  await inLanes(async () => {
    const one = waiting.pop();
    if (!one) return false;
    if (await ready(one).catch((error) => { console.error('Payroll wallet check failed:', error.name, error.message); return false; })) paying.add(one.organization_id);
    return true;
  });
  await inLanes(() => step(paying, now));
  // Whatever the reason, no payroll or withdrawal stays unfinished for long without anyone hearing of it. One that waited for a
  // day may have been sent only just now: after five looks, about a quarter of an hour, it counts.
  const late = await people.select(`SELECT p.kind, p.run_id, NULL::uuid AS payment_id, MIN(p.reference) AS reference FROM ${table} p JOIN ${people.table('payroll_runs')} run ON run.run_id = p.run_id AND run.organization_id = p.organization_id
    WHERE p.status IN (:unfinished) AND p.approved_at <= :dayAgo AND (p.sent_at IS NULL OR p.checks >= 5) AND run.status = 'paying' AND run.hold_code IS NULL GROUP BY p.kind, p.run_id
    UNION ALL SELECT p.kind, NULL, p.payment_id, p.reference FROM ${table} p JOIN ${people.table('payroll_withdrawals')} w ON w.payment_id = p.payment_id
    WHERE p.status IN (:unfinished) AND p.approved_at <= :dayAgo AND (p.sent_at IS NULL OR p.checks >= 5) AND (COALESCE(jsonb_array_length(w.holds_told), 0) = 0 OR (p.problem IS NULL AND NOT jsonb_exists(w.holds_told, 'unconfirmed')))`, { unfinished: UNFINISHED, dayAgo: new Date(Date.now() - DAY) });
  for (const payment of late) await holdFor(payment, { code: 'unconfirmed' }, payment.reference);
}
// One round at a time in this process. Asking during a round starts another when it ends.
let running = null, again = false;
function kick() {
  again = true;
  running ||= runWithoutTenant(async () => { while (again) { again = false; await work(); } })
    .catch((error) => console.error('Payroll payments failed:', error.name, error.message)).finally(() => { running = null; });
  return running;
}
function startScheduler() {
  const timer = setInterval(kick, 60000); timer.unref(); void kick(); return timer;
}

// ---- Webhook ----
// Only says where to look: whatever it claims, Fairsure's own record decides. The payout events aren't documented
// field by field, so any value that is one of our references counts.
async function webhook(raw, headers) {
  const key = process.env.FAIRSURE_PRIVATE_KEY;
  if (!key || !Buffer.isBuffer(raw) || !equalHex(createHmac('sha512', key).update(raw).digest(), headers['x-paysure-signature'], 128)) throw fail(401, 'PAYROLL_WEBHOOK_SIGNATURE_INVALID', 'Signature is missing or wrong');
  let event = null;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return; }
  const named = Object.values(Object(event?.data ?? event)).filter((value) => typeof value === 'string' && /^[\w-]{8,80}$/.test(value));
  if (!named.length) return;
  const { PayrollPayment, PayrollWallet } = models(), now = { next_check_at: new Date() };
  let [woken] = await PayrollPayment.update(now, { where: { reference: named } });
  const wallet = event.event === 'wallet.funded' && await PayrollWallet.findOne({ where: { external_ref: named }, attributes: ['organization_id'] });
  if (wallet) woken += (await PayrollPayment.update(now, { where: { organization_id: wallet.organization_id, status: 'queued' } }))[0];
  if (woken) void kick();
}

module.exports = { whyUnfinished, UNFINISHED, withFees, most, walletProblem, sameAccount, unfinished, updateRun, kick, startScheduler, webhook };
