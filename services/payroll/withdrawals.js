// Withdrawals: money going back from an organization's wallet to the company account STECHAD verified, and nowhere
// else (docs/payroll.md, "Withdrawals"). This decides what may leave; payments.js sends it, as it sends salaries.
// Two doors lead here, so that money can always get out:
//   HR's, for people with a payroll permission;
//   the owners', open whatever happened to the plan, HR or payroll.
// Whoever asked never approves through either, except an owner while nobody else could through one of them.
const { randomUUID } = require('node:crypto');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { afterCommit } = require('../../utils/events');
const { pagination } = require('../../utils/http');
const { recordAudit } = require('../../utils/audit');
const authorization = require('../platformAuthorization');
const codes = require('../confirmationCodes');
const access = require('./access');
const applications = require('./applications');
const bankAccounts = require('./bankAccounts');
const notices = require('./notices');
const payments = require('./payments');
const people = require('./people');
const runs = require('./runs');
const wallets = require('./wallets');

const models = () => require('../../models');
const PURPOSE = 'payroll_withdrawal';
const LIMITS = { min: 100, max: 100000000 }; // ₦1 to the ₦1,000,000 one transfer can carry
const subjectOf = (row) => `${row.withdrawal_id}:${row.revision}`;
const audit = (actor, row, action, transaction, changes = {}) => recordAudit({ action: `payroll.withdrawal_${action}`, target_type: 'PayrollWithdrawal', target_id: row.withdrawal_id, organizationId: row.organization_id, actor, changes }, transaction);

// ---- The two doors ----
// The owners here now who can sign in.
async function ownersOf(organizationId, transaction) {
  const { OrganizationMembership, User } = models();
  const rows = await OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active', membership_role: 'owner' }, include: [{ model: User, as: 'user', required: true, attributes: ['user_id', 'email', 'first_name'], where: { is_active: true } }], transaction });
  return rows.map((row) => row.user);
}
// Of these people, the ones HR is open to now. The check is in a savepoint, so one that breaks leaves the transaction
// around it whole. `broken` says what an error other than a no means; without it, it is thrown.
async function openTo(organizationId, userIds, transaction, broken = (error) => { throw error; }) {
  const open = [];
  for (const userId of userIds) {
    const check = (inside) => require('../productAccess').requireHRAccess({ userId, organizationId, transaction: inside });
    await (transaction ? db.transaction({ transaction }, check) : check()).then(() => open.push(userId), (error) => { if (error.status !== 403) broken(error); });
  }
  return open;
}
// Who could approve a withdrawal this person asked for, right now, and through which door.
async function othersOf(organizationId, askerId, transaction) {
  const inHR = await openTo(organizationId, await access.holdersOf(organizationId, ['approve'], askerId, transaction), transaction);
  const owners = (await ownersOf(organizationId, transaction)).map((owner) => owner.user_id).filter((userId) => userId !== askerId && !inHR.includes(userId));
  return { inHR, owners };
}
// Who comes in, and whether they may approve.
const fromHR = (req) => {
  const { organizationId } = req.tenant, { user } = req;
  return {
    user, organizationId, statuses: ['active'], forbidden: 'You need permission to approve payroll',
    mayApprove: async (transaction) => (await access.rights(req, transaction)).can_approve,
  };
};
const asOwner = (req) => {
  const { organizationId } = req.params, { user } = req;
  return {
    user, organizationId, statuses: ['active', 'deactivated'], forbidden: 'Only organization owners can do this',
    mayApprove: async (transaction) => (await ownersOf(organizationId, transaction)).some((owner) => owner.user_id === user.user_id),
  };
};
async function requireAsker(req) {
  await wallets.requireReader(req);
  if (!(await access.rights(req)).can_prepare) throw fail(403, 'PAYROLL_FORBIDDEN', 'You need permission to prepare payroll');
}
async function requireOwner(req) {
  const { organizationId } = req.params;
  await require('../organizationLifecycle').lockOwned(req.user, organizationId);
  if (!await models().PayrollWallet.count({ where: { organization_id: organizationId, status: ['active', 'frozen', 'closed'] } })) throw wallets.notFound();
}

// ---- What people see ----
async function views(organizationId, rows) {
  const verified = await wallets.withdrawalAccount(organizationId);
  const sent = new Map((await models().PayrollPayment.findAll({ where: { organization_id: organizationId, payment_id: rows.map((row) => row.payment_id).filter(Boolean) } })).map((row) => [row.payment_id, row]));
  const named = await people.names([...new Set(rows.flatMap((row) => [row.asked_by_user_id, row.approved_by_user_id]).filter(Boolean))]);
  return rows.map((row) => {
    const payment = sent.get(row.payment_id), { bank_code, ...account } = payment?.bank || {};
    return {
      id: row.withdrawal_id, status: !payment ? row.status : payments.UNFINISHED.includes(payment.status) ? 'sending' : payment.status, amount_minor: Number(row.amount_minor), fee_minor: payment?.fee_minor == null ? null : Number(payment.fee_minor),
      account: payment ? account : verified, asked_by: named.get(row.asked_by_user_id) ?? null, asked_at: row.asked_at, approved_by: named.get(row.approved_by_user_id) ?? null, approved_at: row.approved_at,
      settled_at: payment?.settled_at ?? null, failure_reason: payment?.failure_reason ?? null, revision: row.revision,
    };
  });
}
const view = async (row) => (await views(row.organization_id, [row]))[0];
async function list({ organizationId }, query = {}) {
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const { rows, count } = await models().PayrollWithdrawal.findAndCountAll({ where: { organization_id: organizationId }, order: [['asked_at', 'DESC'], ['withdrawal_id', 'ASC']], limit, offset });
  return { withdrawals: await views(organizationId, rows), total: count };
}

// ---- Who is told ----
const COPY = {
  requested: { title: 'Withdrawal to approve', message: 'Someone asked to withdraw money from the payroll wallet to the company account, and it needs your approval.' },
  succeeded: { title: 'Withdrawal paid', message: 'Money withdrawn from the payroll wallet was paid into the company account.' },
  failed: { title: 'Withdrawal failed', message: 'A withdrawal from the payroll wallet was not paid. Open it to see why.' },
  returned: { title: 'A withdrawal came back', message: 'The bank returned a withdrawal from the payroll wallet. Open it to see why, and ask for it again.' },
  unconfirmed: { title: 'A withdrawal is not confirmed yet', message: 'FairsurePay has not confirmed a withdrawal from the payroll wallet. STECHAD is looking into it, and it is still being checked.' },
};
// In the app for people who can open the wallet in HR. Owners who can't get an email that leads to their own page.
async function tell(organizationId, userIds, notice, transaction) {
  // An owner who can only prepare in HR has to approve through their own door, so that is where they are sent.
  const { title, message } = COPY[notice], holders = await access.holdersOf(organizationId, notice === 'requested' ? ['approve'] : ['prepare', 'approve'], null, transaction);
  // Money may have moved: whatever is wrong with the plan or HR, that is still recorded.
  const inApp = await openTo(organizationId, userIds.filter((one) => holders.includes(one)), transaction, (error) => console.error('Payroll notice: HR access not checked:', error.name, error.message));
  await access.notify(organizationId, inApp, { title, message, path: notices.SCREEN, kind: `payroll.withdrawal_${notice}` }, transaction);
  const owners = (await ownersOf(organizationId, transaction)).filter(({ user_id }) => userIds.includes(user_id) && !inApp.includes(user_id));
  if (owners.length) afterCommit(transaction, async () => {
    const { name } = await models().Organization.findByPk(organizationId, { attributes: ['name'] });
    for (const owner of owners) await notices.email(owner, name, { subject: `${title}: ${name}`, heading: title, message, detail: 'Open the payroll wallet in your organization settings to see it.' }, notices.ownersScreen(organizationId));
  });
}
const tellManagers = (row, notice, transaction) => tell(row.organization_id, [...new Set([row.asked_by_user_id, row.approved_by_user_id])], notice, transaction);
// Its payment moved (payments.js). The withdrawal is locked.
async function landed(row, payment, before, transaction) {
  if (payment.status === before || payment.status === 'pending') return;
  const what = before === 'succeeded' ? 'returned' : payment.status;
  await audit({ first_name: 'STECHAD' }, row, what, transaction);
  await tellManagers(row, what, transaction);
}

// ---- Asking ----
const invalid = (message) => fail(400, 'PAYROLL_WITHDRAWAL_INVALID', message);
const inactive = () => fail(403, 'ORGANIZATION_INACTIVE', 'This organization is not active');
// One change at a time per organization. NO KEY: audits point at this row.
async function lockOrganization({ organizationId, statuses }, transaction) {
  const organization = await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
  if (!statuses.includes(organization?.status)) throw inactive();
}
async function requireNone(organizationId, transaction) {
  const where = { organization_id: organizationId };
  if (await models().PayrollWithdrawal.count({ where: { ...where, status: 'waiting' }, transaction }) || await models().PayrollPayment.count({ where: { ...where, kind: 'withdrawal', status: payments.UNFINISHED }, transaction })) throw fail(409, 'PAYROLL_WITHDRAWAL_UNFINISHED', 'There is a withdrawal waiting for approval or being sent already. Finish or cancel it first.');
}
// What withdrawing this much takes, and what is in the way. `wallet` is what `wallets.state` said from `since` on.
async function assess(organizationId, amount_minor, wallet, { since, transaction } = {}) {
  const total_minor = payments.withFees([amount_minor]), blockers = [], block = ({ code, message }) => blockers.push({ code, message, people: [] });
  if (await payments.unfinished(organizationId, transaction, since)) block({ code: 'payments_unfinished', message: await payments.whyUnfinished(organizationId, transaction) });
  const problem = payments.walletProblem(wallet, total_minor);
  if (problem) block(problem.code === 'wallet_short' ? { code: problem.code, message: "The wallet doesn't hold enough for this amount and FairsurePay's fee. Ask for a smaller amount." } : problem);
  return { total_minor, blockers };
}
const blocked = ({ blockers }) => Object.assign(fail(409, 'PAYROLL_WITHDRAWAL_BLOCKED', blockers[0].message), { blockers });

async function ask(door, input) {
  const { organizationId, user } = door, everything = input?.everything === true, asked = input?.amount_minor;
  if (everything ? asked !== undefined : !Number.isSafeInteger(asked)) throw invalid('Say how much to withdraw, or everything');
  if (!everything && (asked < LIMITS.min || asked > LIMITS.max)) throw invalid('Withdraw from ₦1 to ₦1,000,000 at a time');
  await requireNone(organizationId);
  const wallet = await wallets.state(organizationId), amount_minor = everything ? Math.min(payments.most(wallet.balance_minor ?? 0), LIMITS.max) : asked;
  const checked = await assess(organizationId, amount_minor, wallet);
  if (checked.blockers.length) throw blocked(checked);
  if (amount_minor < LIMITS.min) throw invalid("Nothing is left to withdraw after FairsurePay's fee");
  return view(await db.transaction(async (transaction) => {
    await lockOrganization(door, transaction);
    await requireNone(organizationId, transaction);
    const row = await models().PayrollWithdrawal.create({ organization_id: organizationId, amount_minor, asked_by_user_id: user.user_id, asked_at: new Date() }, { transaction });
    await audit(user, row, 'requested', transaction);
    const { inHR, owners } = await othersOf(organizationId, user.user_id, transaction);
    await tell(organizationId, [...inHR, ...owners], 'requested', transaction);
    return row;
  }));
}

// ---- Deciding ----
// The withdrawal, if it waits for approval, and is still what the person saw.
async function waiting({ organizationId }, id, revision, options) {
  const row = isUUID(id) && await models().PayrollWithdrawal.findOne({ where: { withdrawal_id: id, organization_id: organizationId }, ...options });
  if (!row) throw fail(404, 'PAYROLL_WITHDRAWAL_NOT_FOUND', 'Withdrawal not found');
  if (row.status !== 'waiting') throw fail(409, 'PAYROLL_WRONG_STATUS', `This withdrawal was already ${row.status}. Reload to see the latest.`);
  if (revision !== undefined && row.revision !== revision) throw runs.stale();
  return row;
}
const change = (door, id, input, action) => db.transaction(async (transaction) => {
  await lockOrganization(door, transaction);
  return action(await waiting(door, id, runs.seen(input), { transaction, lock: transaction.LOCK.UPDATE }), transaction);
});
// Why this person may not approve it, with who can, or null.
async function whyNot(door, row, transaction) {
  const allowed = await door.mayApprove(transaction), own = row.asked_by_user_id === door.user.user_id;
  if (allowed && !own) return null;
  const { inHR, owners } = await othersOf(door.organizationId, row.asked_by_user_id, transaction), nobody = !inHR.length && !owners.length;
  // As for a payroll, only an owner stands in for a second person.
  if (allowed && nobody && (await ownersOf(door.organizationId, transaction)).some((owner) => owner.user_id === door.user.user_id)) return null;
  const named = await people.names([...inHR, ...owners], transaction), or = new Intl.ListFormat('en-GB', { type: 'disjunction' });
  const where = [[inHR, 'Payroll'], [owners, 'Organization settings']].filter(([ids]) => ids.length).map(([ids, place]) => `${or.format(ids.map((id) => named.get(id).name).sort())} can approve it in ${place}.`).join(' ');
  return { code: allowed ? 'PAYROLL_OWN_WITHDRAWAL' : 'PAYROLL_FORBIDDEN', message: `${allowed ? 'You asked for this withdrawal, so someone else must approve it' : door.forbidden}${!nobody ? `. ${where}` : allowed ? '. Nobody else can right now, so contact STECHAD support.' : ''}` };
}
async function requireApprover(door, row, transaction) {
  const refused = await whyNot(door, row, transaction);
  if (refused) throw fail(403, refused.code, refused.message);
}
const cancel = async (door, id, input) => view(await change(door, id, input, async (row, transaction) => {
  await audit(door.user, row, 'cancelled', transaction);
  return row.update({ status: 'cancelled', revision: row.revision + 1 }, { transaction });
}));
async function preview(door, id) {
  const { organizationId } = door;
  await waiting(door, id);
  const wallet = await wallets.state(organizationId);
  // Read after the bank answered, so the page and its revision are as new as they can be.
  const row = await waiting(door, id), amount = Number(row.amount_minor), { total_minor, blockers } = await assess(organizationId, amount, wallet);
  const balance_minor = wallet?.balance_minor ?? null, why_not = await whyNot(door, row);
  return { withdrawal: await view(row), fees_minor: total_minor - amount, total_minor, balance_minor, shortfall_minor: balance_minor === null ? null : Math.max(0, total_minor - balance_minor), blockers, may_approve: !why_not, why_not };
}
async function sendCode(door, id, input) {
  const { user, organizationId } = door;
  const issued = await change(door, id, input, async (row, transaction) => {
    await requireApprover(door, row, transaction);
    await audit(user, row, 'approval_code_sent', transaction);
    return codes.issue({ purpose: PURPOSE, user, organizationId, subject: subjectOf(row), transaction });
  });
  const { name } = await models().Organization.findByPk(organizationId, { attributes: ['name'] });
  try {
    await codes.send({ user, code: issued.code, subject: 'Your code to approve a payroll wallet withdrawal', heading: 'Confirm the withdrawal', message: `Use this code to approve the withdrawal from the payroll wallet of ${name} on STECHAD. Money is sent as soon as you do. If you didn't ask for this, change your STECHAD password now.` });
  } catch (error) {
    console.error('Withdrawal code email failed:', error.message);
    throw fail(502, 'EMAIL_UNAVAILABLE', "We couldn't send the code. Try again in a minute.");
  }
  return { email: user.email, expires_at: issued.expires_at };
}
async function approve(door, id, input) {
  const { user, organizationId } = door;
  // Everything is checked before the code is used up, and all of it again under lock.
  const seen = await waiting(door, id, runs.seen(input));
  await requireApprover(door, seen);
  const since = new Date(), wallet = await wallets.state(organizationId), first = await assess(organizationId, Number(seen.amount_minor), wallet);
  if (first.blockers.length) throw blocked(first);
  await codes.consume({ purpose: PURPOSE, userId: user.user_id, organizationId, subject: subjectOf(seen), code: input?.code });
  return view(await change(door, id, input, async (row, transaction) => {
    await requireApprover(door, row, transaction);
    const locked = { transaction, lock: transaction.LOCK.SHARE }, now = await models().PayrollWallet.findByPk(organizationId, locked);
    const checked = await assess(organizationId, Number(row.amount_minor), { ...wallet, status: now.status, restricted: now.spend_restricted }, { since, transaction });
    if (checked.blockers.length) throw blocked(checked);
    const application = await models().PayrollApplication.findOne({ where: { organization_id: organizationId }, ...locked }), at = new Date();
    const payment = await models().PayrollPayment.create({
      organization_id: organizationId, kind: 'withdrawal', reference: `WDR-${randomUUID().replaceAll('-', '')}`, amount_minor: Number(row.amount_minor), bank: applications.accountView(application),
      approved_by_user_id: user.user_id, approved_at: at, next_check_at: at,
    }, { transaction });
    await audit(user, row, 'approved', transaction, row.asked_by_user_id === user.user_id ? { alone: true } : {});
    afterCommit(transaction, () => { void payments.kick(); });
    return row.update({ status: 'approved', approved_by_user_id: user.user_id, approved_at: at, payment_id: payment.payment_id, revision: row.revision + 1 }, { transaction });
  }));
}

// ---- STECHAD ----
async function platformLookup({ organization_id, ...input }) {
  const { account_name } = await bankAccounts.lookup(input);
  const application = isUUID(organization_id) && await models().PayrollApplication.findOne({ where: { organization_id } });
  return { account_name, ...(application ? { name_differs: applications.nameDiffers(application, account_name) } : {}) };
}
// Never while a withdrawal waits or is being sent: what was approved goes where the approver saw it would.
async function changeAccount(req) {
  const { organizationId } = req.params, reason = notices.hideNumbers(authorization.reason(req.body?.reason));
  const account = await bankAccounts.resolve(req.body);
  await db.transaction(async (transaction) => {
    await wallets.requireManager(req, transaction);
    if (isUUID(organizationId)) await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    await wallets.lockOpen(organizationId, transaction);
    await requireNone(organizationId, transaction);
    const application = await models().PayrollApplication.findOne({ where: { organization_id: organizationId }, transaction, lock: transaction.LOCK.UPDATE });
    await application.update({ ...Object.fromEntries(Object.entries(account).map(([key, value]) => [`withdrawal_${key}`, value])), revision: application.revision + 1 }, { transaction });
    await wallets.record(req, organizationId, 'withdrawal_account_changed', { reason }, transaction);
    notices.tellOrganization(transaction, organizationId, 'account_changed');
  });
  return wallets.platformRow(organizationId);
}

module.exports = { fromHR, asOwner, requireAsker, requireOwner, list, ask, cancel, preview, sendCode, approve, landed, tellManagers, platformLookup, changeAccount };
