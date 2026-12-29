// The bank accounts people are paid into. The bank's own name for an account is always looked up here,
// never taken from the browser. A person's first account is used at once; changing it waits until someone
// else with payroll access decides (an owner decides their own when nobody else can), and the old account
// keeps being paid meanwhile.
// Account numbers never reach audits, logs or emails.
const path = require('node:path');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { recordAudit } = require('../../utils/audit');
const escapeHtml = require('../../utils/escapeHtml');
const fairsure = require('./fairsure');
const { requireOn, notifyHolders, ownerAlone } = require('./access');
const { payees } = require('./people');

const models = () => require('../../models');
const DECIDERS = ['prepare', 'approve']; // who may decide a bank change
const audit = (actor, organizationId, action, userId, transaction) => recordAudit({ action, target_type: 'PayrollBankAccount', target_id: userId, organizationId, actor }, transaction);

async function resolve(input) {
  const { bank_code, account_number } = input || {};
  if (typeof account_number !== 'string' || !/^\d{10}$/.test(account_number)) throw fail(400, 'PAYROLL_ACCOUNT_INVALID', 'Account numbers have 10 digits');
  const bank = (await fairsure.banks()).find(({ code }) => code === bank_code);
  if (!bank) throw fail(400, 'PAYROLL_ACCOUNT_INVALID', 'Choose a bank from the list');
  return { bank_code, bank_name: bank.name, account_number, account_name: await fairsure.nameEnquiry({ bankCode: bank_code, accountNumber: account_number }) };
}
const lookup = async (input) => ({ account_name: (await resolve(input)).account_name });

const accountView = (row) => row && { bank_code: row.bank_code, bank_name: row.bank_name, account_number: row.account_number, account_name: row.account_name, requested_at: row.created_at };
async function mine(organizationId, userId) {
  const rows = await models().PayrollBankAccount.findAll({ where: { organization_id: organizationId, user_id: userId, status: ['active', 'pending'] } });
  const find = (status) => accountView(rows.find((row) => row.status === status) || null);
  return { active: find('active'), pending: find('pending') };
}
async function saveMine(actor, organizationId, input) {
  const account = await resolve(input);
  const { PayrollBankAccount, OrganizationMembership } = models();
  const owner = { organization_id: organizationId, user_id: actor.user_id };
  await db.transaction(async (transaction) => {
    // One request at a time per person. The bank lookup can take seconds, so access is checked again here.
    const member = await OrganizationMembership.findOne({ where: { ...owner, status: 'active' }, transaction, lock: transaction.LOCK.UPDATE });
    if (!member) throw fail(403, 'PAYROLL_FORBIDDEN', 'Your role has no payslips or bank details in payroll');
    await requireOn(transaction);
    const active = await PayrollBankAccount.findOne({ where: { ...owner, status: 'active' }, transaction });
    if (active?.bank_code === account.bank_code && active.account_number === account.account_number) throw fail(400, 'PAYROLL_BANK_UNCHANGED', 'You are already paid into this account');
    // Asking again replaces the change that was waiting, so nobody approves an account that has moved on.
    await PayrollBankAccount.update({ status: 'replaced' }, { where: { ...owner, status: 'pending' }, transaction });
    await PayrollBankAccount.create({ ...owner, ...account, status: active ? 'pending' : 'active', requested_by_user_id: actor.user_id }, { transaction });
    await audit(actor, organizationId, active ? 'payroll.bank_change_requested' : 'payroll.bank_account_added', actor.user_id, transaction);
    if (active) {
      notify(transaction, organizationId, actor, 'requested');
      const [person] = await payees(organizationId, [actor.user_id], transaction);
      await notifyHolders(organizationId, DECIDERS, actor.user_id, { title: 'Bank change to check', message: `${person?.name || 'Someone'} asked to be paid into a different bank account.`, path: '/admin/payroll/bank-changes', kind: 'payroll.bank_change_requested' }, transaction);
    }
  });
  return mine(organizationId, actor.user_id);
}

const changeSide = (row) => ({ bank_name: row.bank_name, account_number: row.account_number, account_name: row.account_name });
async function changes(actor, organizationId) {
  const { PayrollBankAccount } = models();
  const pending = await PayrollBankAccount.findAll({ where: { organization_id: organizationId, status: 'pending' }, order: [['created_at', 'ASC']] });
  const ids = pending.map((row) => row.user_id);
  const people = new Map((await payees(organizationId, ids)).map((person) => [person.user_id, person]));
  const active = new Map((await PayrollBankAccount.findAll({ where: { organization_id: organizationId, user_id: ids, status: 'active' } })).map((row) => [row.user_id, row]));
  const ownToo = ids.includes(actor.user_id) && await ownerAlone(organizationId, actor.user_id, DECIDERS);
  // People who can't be paid any more stay out of the list.
  return pending.filter((row) => people.has(row.user_id)).map((row) => ({
    id: row.account_id, user_id: row.user_id, name: people.get(row.user_id).name, email: people.get(row.user_id).email, requested_at: row.created_at,
    can_decide: row.user_id !== actor.user_id || ownToo, old: changeSide(active.get(row.user_id)), new: changeSide(row),
  }));
}
async function decide(actor, organizationId, id, input) {
  const action = input?.action;
  if (!['approve', 'reject'].includes(action)) throw fail(400, 'PAYROLL_DECISION_INVALID', 'Choose approve or reject');
  if (input.reason != null && (typeof input.reason !== 'string' || input.reason.trim().length > 500)) throw fail(400, 'PAYROLL_DECISION_INVALID', 'A reason can be up to 500 characters');
  const reason = input.reason?.trim() || null;
  if (action === 'reject' && !reason) throw fail(400, 'PAYROLL_DECISION_INVALID', 'Say why, so the person knows what to change');
  const { PayrollBankAccount } = models();
  return db.transaction(async (transaction) => {
    const row = isUUID(id) && await PayrollBankAccount.findOne({ where: { account_id: id, organization_id: organizationId }, transaction, lock: transaction.LOCK.UPDATE });
    const [person] = row ? await payees(organizationId, [row.user_id], transaction) : [];
    if (!person) throw fail(404, 'PAYROLL_BANK_CHANGE_NOT_FOUND', 'Bank change not found');
    if (row.user_id === actor.user_id && !await ownerAlone(organizationId, actor.user_id, DECIDERS, transaction)) throw fail(403, 'PAYROLL_OWN_BANK_CHANGE', 'Someone else must decide your own bank change');
    if (row.status !== 'pending') throw fail(409, 'PAYROLL_BANK_CHANGE_CLOSED', 'This change was already decided or replaced. Reload to see the latest.');
    const status = action === 'approve' ? 'active' : 'rejected';
    // The old account steps down first: only one can be active.
    if (status === 'active') await PayrollBankAccount.update({ status: 'replaced' }, { where: { organization_id: organizationId, user_id: row.user_id, status: 'active' }, transaction });
    await row.update({ status, decided_by_user_id: actor.user_id, decided_at: new Date(), decision_reason: reason }, { transaction });
    await audit(actor, organizationId, action === 'approve' ? 'payroll.bank_change_approved' : 'payroll.bank_change_rejected', row.user_id, transaction);
    notify(transaction, organizationId, person, status, reason);
    return { id: row.account_id, status };
  });
}

const NOTICES = {
  requested: (organization) => ({ subject: `Your bank change at ${organization} is waiting for approval`, heading: 'Bank change requested', message: `You asked ${organization} to pay you into a different bank account. Until HR approves it, you are paid into your current account.`, detail: "If you didn't ask for this, tell HR now and change your STECHAD password." }),
  active: (organization) => ({ subject: `Your new bank account at ${organization} is approved`, heading: 'Bank change approved', message: `${organization} approved your new bank account. Every payroll approved from now on pays you there.`, detail: "If you didn't ask for this, tell HR now and change your STECHAD password." }),
  // HR writes the reason, so a number typed into it is hidden: these emails carry no account numbers.
  rejected: (organization, reason) => ({ subject: `Your bank change at ${organization} was not approved`, heading: 'Bank change not approved', message: `${organization} did not approve your new bank account. You are still paid into your current account.`, detail: `Reason: ${reason.replace(/\d(?:[ -]?\d){9,}/g, '(number hidden)')}` }),
};
// After the change commits. A failed email never undoes it.
function notify(transaction, organizationId, person, notice, reason) {
  require('../../utils/events').afterCommit(transaction, async () => {
    const organization = await models().Organization.findByPk(organizationId, { attributes: ['name'] });
    const copy = NOTICES[notice](organization.name, reason);
    await require('../../utils/sendEmail')({
      to: person.email, subject: copy.subject,
      htmlFilePath: path.join(__dirname, '..', '..', 'templates', 'organizationStatus.html'),
      replacements: { heading: copy.heading, firstName: escapeHtml(person.first_name || 'there'), message: escapeHtml(copy.message), detail: escapeHtml(copy.detail), link: escapeHtml(require('../talentPreview').appOrigin() || '/'), organization: escapeHtml(organization.name) },
    }).catch((error) => console.error('Bank change email failed:', error.message));
  });
}

module.exports = { resolve, lookup, mine, saveMine, changes, decide };
