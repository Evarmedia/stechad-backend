// Organizations' payroll wallets (docs/payroll.md, slice 3): what the organization sees, the state payments
// rely on, and STECHAD freezing one. Fairsure is never called inside a database transaction: the production
// pool has two connections, and an answer can take 20 seconds.
const { Op } = require('sequelize');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { pagination } = require('../../utils/http');
const { recordAudit } = require('../../utils/audit');
const authorization = require('../platformAuthorization');
const access = require('./access');
const applications = require('./applications');
const fairsure = require('./fairsure');
const notices = require('./notices');

const models = () => require('../../models');
// Above this balance Fairsure refuses every payment from a wallet. It never says so until a payment is tried, so
// it is worked out here. FAIRSURE_WALLET_LIMIT_NAIRA follows the limit Fairsure sets for STECHAD; 0 means none.
function limitMinor() {
  const naira = Number(process.env.FAIRSURE_WALLET_LIMIT_NAIRA || 300000);
  if (naira === 0) return null;
  return Number.isSafeInteger(naira * 100) && naira > 0 ? naira * 100 : 30000000;
}
const DEPOSIT_CHARGE = Object.freeze({ rate_bp: 100, cap_minor: 35000 }); // about 1%, at most ₦350
const STATUSES = ['creating', 'active', 'frozen', 'closed'];
const notFound = () => fail(404, 'PAYROLL_WALLET_NOT_FOUND', 'This organization has no open payroll wallet');

// ---- The organization ----
// Either permission. An open wallet stays visible with the switch off or without the plan.
async function requireReader(req) {
  const { can_prepare, can_approve, wallet } = await access.status(req);
  if (!can_prepare && !can_approve) throw fail(403, 'PAYROLL_FORBIDDEN', 'You need payroll permission to do this');
  if (wallet && wallet.status !== 'creating') return;
  await access.requirePayroll(req);
  throw notFound();
}
// The company account STECHAD verified: the only place withdrawals go. Null once the organization was erased.
async function withdrawalAccount(organizationId) {
  const application = await models().PayrollApplication.findOne({ where: { organization_id: organizationId } });
  return application && accountOf(application);
}
function accountOf(application) {
  const { bank_code, ...account } = applications.accountView(application) || {};
  return bank_code ? account : null;
}
// Fairsure's view of the wallet now, kept on the row; the balance is null when it can't be reached.
async function refresh(wallet) {
  try {
    const [facts, balance_minor] = await Promise.all([fairsure.findWallet(wallet.external_ref), fairsure.balance(wallet.external_ref)]);
    if (!facts) return { live: false, balance_minor: null };
    const limit = limitMinor();
    await wallet.update({ tier: facts.tier ?? wallet.tier, spend_restricted: facts.spend_restricted || (limit !== null && balance_minor > limit) });
    return { live: true, balance_minor };
  } catch (error) {
    if (error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') throw error;
    return { live: false, balance_minor: null };
  }
}
// For payments (slice 4): pay only from an `active` wallet that is `live`, not `restricted`, and holds enough.
async function state(organizationId) {
  const wallet = await models().PayrollWallet.findByPk(organizationId);
  if (!wallet) return null;
  const now = wallet.status === 'creating' ? { live: false, balance_minor: null } : await refresh(wallet);
  return { status: wallet.status, external_ref: wallet.external_ref, tier: wallet.tier, restricted: wallet.spend_restricted, ...now };
}
function spending({ restricted, balance_minor }) {
  const limit_minor = limitMinor(), limit = limit_minor !== null && `₦${(limit_minor / 100).toLocaleString('en-NG')}`;
  const overLimit = limit_minor !== null && balance_minor !== null && balance_minor > limit_minor;
  let explanation = null;
  if (restricted) explanation = overLimit ? `FairsurePay allows no payments from this wallet while it holds more than ${limit}. Money can still come in. Contact STECHAD support to have the limit raised.` : 'FairsurePay has stopped payments from this wallet. Contact STECHAD support.';
  else if (limit) explanation = `Keep no more than ${limit} in this wallet. Above that, FairsurePay stops payments from it.`;
  return { restricted, limit_minor, explanation };
}
async function view(organizationId, query) {
  const paging = pagination({ page: query.page, limit: query.size });
  const wallet = await models().PayrollWallet.findByPk(organizationId);
  const [now, history] = await Promise.all([refresh(wallet), fairsure.transactions(wallet.external_ref, paging).catch((error) => {
    if (error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') throw error;
    return { transactions: null, total: null };
  })]);
  return {
    status: wallet.status, opened_at: wallet.opened_at, frozen_at: wallet.frozen_at, account: { bank_name: wallet.bank_name, account_number: wallet.account_number }, withdrawal_account: await withdrawalAccount(organizationId), tier: wallet.tier, ...now,
    spending: spending({ restricted: wallet.spend_restricted, balance_minor: now.balance_minor }), deposit_charge: DEPOSIT_CHARGE, ...history,
  };
}

// ---- STECHAD ----
const organizationView = (row) => ({ organization_id: row.organization_id, name: row.name, slug: row.slug, status: row.status });
async function organizationsOf(rows) {
  const found = await models().Organization.findAll({ where: { organization_id: { [Op.in]: rows.map((row) => row.organization_id) } } });
  return new Map(found.map((row) => [row.organization_id, organizationView(row)]));
}
const platformView = (row, organization, application) => ({
  organization, legal_name: application?.legal_name ?? null, withdrawal_account: application && accountOf(application) ? { ...accountOf(application), name_differs: applications.nameDiffers(application, application.withdrawal_account_name) } : null, status: row.status, external_ref: row.external_ref, bank_name: row.bank_name, account_last4: row.account_number?.slice(-4) ?? null, tier: row.tier, restricted: row.spend_restricted,
  opened_at: row.opened_at, frozen_at: row.frozen_at, freeze_reason: row.freeze_reason, bank_side_pending: row.status === 'frozen' && !row.provider_frozen,
});
async function platformViews(rows) {
  const organizations = await organizationsOf(rows);
  const found = await models().PayrollApplication.findAll({ where: { organization_id: rows.map((row) => row.organization_id) } });
  return rows.map((row) => platformView(row, organizations.get(row.organization_id), found.find((application) => application.organization_id === row.organization_id)));
}
async function platformRow(organizationId) {
  const row = await models().PayrollWallet.findByPk(organizationId);
  return row && (await platformViews([row]))[0];
}
async function list(query = {}) {
  if (query.status !== undefined && !STATUSES.includes(query.status)) throw fail(400, 'PAYROLL_STATUS_INVALID', `status must be one of ${STATUSES.join(', ')}`);
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const { rows, count } = await models().PayrollWallet.findAndCountAll({ where: query.status ? { status: query.status } : {}, order: [['created_at', 'DESC'], ['organization_id', 'ASC']], limit, offset });
  return { wallets: await platformViews(rows), total: count };
}

// The operator's authority and MFA are checked again inside the transaction that changes anything.
async function requireManager(req, transaction) {
  await authorization.serialize(transaction);
  await authorization.requireAccess(req, 'platform.payroll.manage', transaction);
  await require('../platformMfa').requireAssurance(req, transaction);
}
// Both audit logs: the platform's, with the operator's reason, and the organization's own.
async function record(req, organizationId, action, { reason, organizationChanges = {}, ...changes } = {}, transaction) {
  await authorization.audit(req.identity, `platform.payroll.${action}`, 'Organization', organizationId, { ...changes, ...(reason ? { reason } : {}) }, transaction);
  await recordAudit({ action: `payroll.${action}`, target_type: 'PayrollWallet', target_id: organizationId, organizationId, actor: req.identity, changes: organizationChanges }, transaction);
}
async function lockOpen(organizationId, transaction) {
  const wallet = isUUID(organizationId) && await models().PayrollWallet.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!wallet || !['active', 'frozen'].includes(wallet.status)) throw notFound();
  return wallet;
}
// Our side stops first and commits, so nothing more is paid whatever Fairsure answers. `provider_frozen` stays
// false until Fairsure confirms; freezing again finishes it.
async function freeze(req) {
  const { organizationId } = req.params, reason = notices.hideNumbers(authorization.reason(req.body?.reason));
  const wallet = await db.transaction(async (transaction) => {
    await requireManager(req, transaction);
    const row = await lockOpen(organizationId, transaction);
    if (row.status === 'frozen' && row.provider_frozen) return row;
    const first = row.status === 'active';
    await row.update({ revision: row.revision + 1, ...(first ? { status: 'frozen', provider_frozen: false, frozen_at: new Date(), frozen_by_user_id: req.identity.user_id, freeze_reason: reason } : {}) }, { transaction });
    if (first) {
      await record(req, organizationId, 'wallet_frozen', { reason }, transaction);
      notices.tellOrganization(transaction, organizationId, 'frozen');
    } else await authorization.audit(req.identity, 'platform.payroll.wallet_freeze_retried', 'Organization', organizationId, { reason }, transaction);
    return row;
  });
  if (!wallet.provider_frozen && await fairsure.setWalletStatus(wallet.external_ref, 'SUSPENDED').then(() => true, () => false)) {
    // Only for this freeze: an unfreeze meanwhile moved the revision.
    await models().PayrollWallet.update({ provider_frozen: true }, { where: { organization_id: organizationId, status: 'frozen', revision: wallet.revision } });
  }
  return platformRow(organizationId);
}
// The other way round, so we never pay from a wallet Fairsure still holds. From the moment Fairsure is asked,
// its side is unconfirmed until our side opens too. A freeze can reach Fairsure after we unfroze, so for a wallet
// that is already open here Fairsure's side is looked at, and opened again if it is held.
async function unfreeze(req) {
  const { organizationId } = req.params, reason = notices.hideNumbers(authorization.reason(req.body?.reason));
  const wallet = await db.transaction(async (transaction) => {
    await requireManager(req, transaction);
    const row = await lockOpen(organizationId, transaction);
    if (row.status === 'frozen') await row.update({ provider_frozen: false, revision: row.revision + 1 }, { transaction });
    return row;
  });
  // Reading a wallet back says it is restricted only when Fairsure's status isn't ACTIVE.
  if (wallet.status === 'active' && !(await fairsure.findWallet(wallet.external_ref))?.spend_restricted) {
    await refresh(wallet); // what we stored may be older
    return platformRow(organizationId);
  }
  const problem = await fairsure.setWalletStatus(wallet.external_ref, 'ACTIVE').then(() => null, (error) => error);
  const row = await db.transaction(async (transaction) => {
    const now = await lockOpen(organizationId, transaction);
    if (problem || now.revision !== wallet.revision) {
      // No clear answer, or someone froze it again: it stays frozen here, and as Fairsure may have opened its
      // side, a freeze confirmed meanwhile no longer counts.
      if (now.status === 'frozen') await now.update({ provider_frozen: false, revision: now.revision + 1 }, { transaction });
      return now;
    }
    if (now.status === 'frozen') {
      await record(req, organizationId, 'wallet_unfrozen', { reason }, transaction);
      notices.tellOrganization(transaction, organizationId, 'active');
    } else await authorization.audit(req.identity, 'platform.payroll.wallet_unfreeze_retried', 'Organization', organizationId, { reason }, transaction);
    return now.update({ status: 'active', frozen_at: null, frozen_by_user_id: null, freeze_reason: null, revision: now.revision + 1 }, { transaction });
  });
  if (problem) throw problem;
  if (row.status === 'frozen') throw fail(409, 'PAYROLL_CHANGED', 'Someone froze this wallet again. Reload to see it.');
  await refresh(row); // it was stored as restricted while Fairsure held it
  return platformRow(organizationId);
}

module.exports = { notFound, requireReader, withdrawalAccount, view, state, spending, list, freeze, unfreeze, platformRow, organizationsOf, requireManager, record, lockOpen };
