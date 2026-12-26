// Closing an organization (docs/payroll.md, "Closing an organization" and "Erasing"): nobody can close one while a
// payment is unfinished or its wallet holds money they could no longer reach, and once it is erased its wallet is
// closed at Fairsure. Fairsure is asked outside transactions.
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const fairsure = require('./fairsure');
const notices = require('./notices');
const payments = require('./payments');
const people = require('./people');
const wallets = require('./wallets');

const models = () => require('../../models');
const LEFTOVER_MINOR = 10000; // ₦100, less than getting it out would cost
const unfinished = () => fail(409, 'PAYROLL_PAYMENTS_UNFINISHED', 'A payroll payment of this organization is still being made. Wait until it is done, then try again.');

async function requireEmpty(organizationId) {
  if (await payments.unfinished(organizationId)) throw unfinished();
  const wallet = await wallets.state(organizationId);
  if (!wallet || ['creating', 'closed'].includes(wallet.status)) return;
  if (!wallet.live) throw fail(502, 'PAYROLL_PROVIDER_UNAVAILABLE', "We couldn't reach FairsurePay to check that the payroll wallet is empty. Try again in a minute.");
  if (wallet.balance_minor > LEFTOVER_MINOR) throw fail(409, 'PAYROLL_WALLET_NOT_EMPTY', wallet.status === 'frozen' ? 'The payroll wallet still holds money and STECHAD froze it. Contact STECHAD support to get it out first.' : 'The payroll wallet still holds money. Withdraw it to your company account first.');
}
// Again with the organization locked: nothing was approved or settled since the balance was read.
async function requireSettled(organizationId, since, transaction) {
  if (await payments.unfinished(organizationId, transaction, since)) throw unfinished();
}

async function closeWallet(organizationId) {
  const wallet = await models().PayrollWallet.findByPk(organizationId);
  // One that was never confirmed may not exist there.
  if (wallet.status !== 'creating' || await fairsure.findWallet(wallet.external_ref)) {
    if (await fairsure.balance(wallet.external_ref) > LEFTOVER_MINOR) {
      if (!wallet.leftover_told_at) await db.transaction(async (transaction) => {
        await wallet.update({ leftover_told_at: new Date() }, { transaction });
        notices.tellOperators(transaction, organizationId, (name) => ({ subject: `${name} was erased, but its payroll wallet holds money`, heading: 'Money left in a payroll wallet', message: `${name} was deleted and its data is erased, but money arrived in its payroll wallet afterwards. The wallet stays open.`, detail: `Look up ${wallet.external_ref} in the FairsurePay dashboard and return the money. The wallet closes by itself once it is empty.` }), '/platform-admin.html?view=payroll');
      });
      return;
    }
    await fairsure.setWalletStatus(wallet.external_ref, 'TERMINATED');
  }
  await db.transaction(async (transaction) => {
    await wallet.update({ status: 'closed', revision: wallet.revision + 1 }, { transaction });
    await models().IdentityAuditLog.create({ actor_user_id: null, actor_name: 'STECHAD', action: 'organization.payroll_wallet_closed', target_type: 'Organization', target_id: organizationId, changes: {} }, { transaction });
  });
}
// The wallets of erased organizations that are still open. One that fails is tried again an hour later.
async function closeErased() {
  const rows = await people.select(`SELECT w.organization_id FROM ${people.table('payroll_wallets')} w JOIN ${people.table('organizations')} o ON o.organization_id = w.organization_id WHERE o.purged_at IS NOT NULL AND w.status <> 'closed'`);
  for (const row of rows) await closeWallet(row.organization_id).catch((error) => console.error('Payroll wallet not closed yet:', row.organization_id, error.name, error.message));
}

module.exports = { requireEmpty, requireSettled, closeErased };
