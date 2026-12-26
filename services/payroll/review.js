// STECHAD's review of wallet applications (docs/payroll.md, slice 3). Approving opens the wallet at Fairsure,
// and must survive a crash, a timeout and two people pressing it at once with one wallet as the result:
//   1. commit a `creating` wallet row holding our own reference, claimed by this approval. The reference is made
//      from the organization's ID, so even a wallet we lost track of answers to it and no second one can open;
//   2. ask Fairsure, outside any transaction. A repeated reference or no clear answer: read it back by reference;
//   3. commit the outcome. Open: approved, BVN and NIN erased. Refused: the row goes and the application
//      stays submitted. Unclear: the row stays, and approving again starts by reading it back.
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { pagination } = require('../../utils/http');
const authorization = require('../platformAuthorization');
const { decrypt } = require('../billing/providers');
const applications = require('./applications');
const fairsure = require('./fairsure');
const notices = require('./notices');
const wallets = require('./wallets');

const models = () => require('../../models');
const STATUSES = ['submitted', 'approved', 'rejected'];
const CLAIM_MS = 90000; // longer than the three Fairsure calls an approval can make, at 20 s each
const DOCUMENT_SECONDS = 60;
const running = () => fail(409, 'PAYROLL_APPROVAL_RUNNING', 'Someone is approving this application right now. Reload in a minute.');
const unconfirmed = () => fail(502, 'PAYROLL_WALLET_UNCONFIRMED', "FairsurePay didn't give a clear answer. Nothing is lost: try again in a minute.");

// ---- Reading ----
const rowView = (row, organization, wallet) => ({
  id: row.application_id, organization, status: row.status, legal_name: row.legal_name, expected_payroll_minor: applications.companyView(row).expected_payroll_minor,
  submitted_at: row.submitted_at, decided_at: row.decided_at, approval_unfinished: row.status === 'submitted' && Boolean(wallet),
});
async function list(query = {}) {
  const status = query.status ?? 'submitted';
  if (!STATUSES.includes(status)) throw fail(400, 'PAYROLL_STATUS_INVALID', `status must be one of ${STATUSES.join(', ')}`);
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const { PayrollApplication, PayrollWallet } = models();
  const { rows, count } = await PayrollApplication.findAndCountAll({ where: { status }, order: [status === 'submitted' ? ['submitted_at', 'ASC'] : ['decided_at', 'DESC'], ['application_id', 'ASC']], limit, offset });
  const organizations = await wallets.organizationsOf(rows);
  const started = new Set((await PayrollWallet.findAll({ where: { organization_id: rows.map((row) => row.organization_id), status: 'creating' }, attributes: ['organization_id'] })).map((row) => row.organization_id));
  const totals = await PayrollApplication.findAll({ attributes: ['status', [db.fn('COUNT', db.col('application_id')), 'total']], group: ['status'], raw: true });
  return { applications: rows.map((row) => rowView(row, organizations.get(row.organization_id), started.has(row.organization_id))), total: count, counts: Object.fromEntries(STATUSES.map((key) => [key, Number(totals.find((row) => row.status === key)?.total || 0)])) };
}
// A draft is still the organization's own, so STECHAD doesn't see it.
async function find(id, options) {
  const row = isUUID(id) && await models().PayrollApplication.findByPk(id, options);
  if (!row || row.status === 'draft') throw fail(404, 'PAYROLL_APPLICATION_NOT_FOUND', 'Application not found');
  return row;
}
// Whether two names are the same company, whatever the case, punctuation and way of writing Limited.
const plainName = (name) => (name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\bltd\b/g, 'limited').trim();
async function detail(id) {
  const row = await find(id), organizationId = row.organization_id;
  const wallet = await wallets.platformRow(organizationId);
  const account = applications.accountView(row);
  const contact = async (userId) => { const user = await applications.person(userId); return user ? { name: applications.personName(user), email: user.email } : null; };
  return {
    revision: row.revision, ...rowView(row, (await wallets.organizationsOf([row])).get(organizationId), wallet), company: applications.companyView(row), director: applications.directorView(row),
    withdrawal_account: account && { ...account, name_differs: plainName(account.account_name) !== plainName(row.legal_name) }, documents: (await applications.documentsOf(organizationId)).map(applications.documentView),
    submitted_by: await contact(row.submitted_by_user_id), terms: { version: row.terms_version, accepted_at: row.submitted_at }, paid_plan: await applications.paidPlan(organizationId),
    decided_by: await contact(row.decided_by_user_id), rejection_reason: row.rejection_reason, problem: row.provider_problem, wallet,
  };
}
async function openDocument(req) {
  const row = await find(req.params.id);
  const document = isUUID(req.params.documentId) && await models().PayrollApplicationDocument.findOne({ where: { organization_id: row.organization_id, document_id: req.params.documentId } });
  if (!document) throw fail(404, 'PAYROLL_DOCUMENT_NOT_FOUND', 'Document not found');
  await authorization.audit(req.identity, 'platform.payroll.document_opened', 'Organization', row.organization_id, { application_id: row.application_id, kind: document.kind });
  const [url] = await require('../../config/gcpStorage').bucket.file(document.object_name).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + DOCUMENT_SECONDS * 1000, responseType: document.type, responseDisposition: `inline; filename="${document.kind}"` });
  return { url, type: document.type, expires_in: DOCUMENT_SECONDS };
}

// ---- Deciding ----
async function requireEligible(organizationId, transaction) {
  const { PayrollSettings, Organization } = models();
  if (!(await PayrollSettings.findByPk('platform', { transaction }))?.enabled) throw fail(403, 'PAYROLL_OFF', 'Payroll is off, so no wallets can be opened');
  const organization = await Organization.findByPk(organizationId, { transaction });
  if (organization?.status !== 'active') throw fail(409, 'PAYROLL_ORGANIZATION_INACTIVE', 'This organization is not active, so it cannot get a wallet');
  if (!await applications.paidPlan(organizationId, transaction)) throw applications.paidPlanRequired();
}
function identityOf(row) {
  try { return { bvn: decrypt(row.director_bvn_encrypted), nin: decrypt(row.director_nin_encrypted) }; }
  catch { throw fail(409, 'PAYROLL_IDENTITY_UNREADABLE', "The stored BVN and NIN can't be read. Reject the application and ask the organization to enter them again."); }
}
// The submitted application and its wallet row, both locked, for the operator who holds `claim` (or who may take one).
async function lockBoth(id, transaction, claim) {
  const application = await find(id, { transaction, lock: transaction.LOCK.UPDATE });
  const wallet = await models().PayrollWallet.findByPk(application.organization_id, { transaction, lock: transaction.LOCK.UPDATE });
  const held = wallet?.approving_until ? +wallet.approving_until : null;
  if (claim ? held !== +claim : application.status === 'submitted' && held > Date.now()) throw running();
  return { application, wallet };
}
const notSubmitted = () => fail(409, 'PAYROLL_APPLICATION_NOT_SUBMITTED', 'This application is not waiting for a decision');

// The wallet's facts, or null when Fairsure gives no clear answer. Throws when it can't or may not be opened.
async function openWallet(application, reference, retry) {
  const director = identityOf(application);
  const readBack = () => fairsure.findWallet(reference, director);
  if (retry) {
    // An earlier approval may have opened it already. If so it is recorded, whatever changed since.
    const found = await readBack();
    if (found) return found;
    await requireEligible(application.organization_id);
  }
  let opened = null, refusal = null;
  try {
    opened = await fairsure.createWallet({ ref: reference, company: application.legal_name, firstName: application.director_first_name, lastName: application.director_last_name, email: application.director_email, phone: application.director_phone, dateOfBirth: application.director_date_of_birth, ...director });
  } catch (error) {
    // On a retry Fairsure may refuse because the first attempt got through, so a refusal is read back too.
    if (error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') { if (!retry) throw error; refusal = error; }
  }
  const wallet = opened || await readBack();
  if (!wallet && refusal) throw refusal;
  return wallet;
}
async function approve(req) {
  const { id } = req.params, claim = new Date(Date.now() + CLAIM_MS);
  const started = await db.transaction(async (transaction) => {
    await wallets.requireManager(req, transaction);
    const { application, wallet } = await lockBoth(id, transaction);
    if (application.status === 'approved') return null;
    if (application.status !== 'submitted') throw notSubmitted();
    // Only what this person saw is approved: it may have been pulled back, changed and sent again since.
    applications.current(application, req.body?.revision);
    if (wallet) await wallet.update({ approving_until: claim }, { transaction });
    else {
      await requireEligible(application.organization_id, transaction);
      identityOf(application);
    }
    const row = wallet || await models().PayrollWallet.create({ organization_id: application.organization_id, external_ref: `stechad-${application.organization_id}`, approving_until: claim }, { transaction });
    await authorization.audit(req.identity, 'platform.payroll.application_approval_started', 'Organization', application.organization_id, { application_id: id, external_ref: row.external_ref }, transaction);
    return { application, reference: row.external_ref, retry: Boolean(wallet) };
  });
  if (!started) return detail(id);

  let facts = null, refusal = null;
  try { facts = await openWallet(started.application, started.reference, started.retry); }
  catch (error) {
    // Only our own clear answers end this attempt; an outage or anything unexpected leaves it to be read back.
    if (error.status && error.code !== 'PAYROLL_PROVIDER_UNAVAILABLE') refusal = error;
    else if (!error.status) console.error('Payroll wallet approval failed:', error.name, error.message);
  }
  await db.transaction(async (transaction) => {
    const { application, wallet } = await lockBoth(id, transaction, claim);
    if (facts) {
      await wallet.update({ ...facts, status: 'active', opened_at: new Date(), approving_until: null }, { transaction });
      await application.update({ status: 'approved', decided_by_user_id: req.identity.user_id, decided_at: new Date(), rejection_reason: null, provider_problem: null, director_bvn_encrypted: null, director_nin_encrypted: null, revision: application.revision + 1 }, { transaction });
      await wallets.record(req, application.organization_id, 'application_approved', { application_id: id }, transaction);
      notices.tellOrganization(transaction, application.organization_id, 'approved', { submitterId: application.submitted_by_user_id });
    } else if (refusal) {
      await wallet.destroy({ transaction });
      await application.update({ provider_problem: ['PAYROLL_WALLET_REFUSED', 'PAYROLL_WALLET_MISMATCH'].includes(refusal.code) ? refusal.message : null }, { transaction });
      await authorization.audit(req.identity, 'platform.payroll.application_approval_refused', 'Organization', application.organization_id, { application_id: id, code: refusal.code }, transaction, 'failed');
    } else await wallet.update({ approving_until: null }, { transaction });
  });
  if (refusal) throw refusal;
  if (!facts) throw unconfirmed();
  return detail(id);
}

async function reject(req) {
  const { id } = req.params, claim = new Date(Date.now() + CLAIM_MS);
  const reason = notices.hideNumbers(authorization.reason(req.body?.reason));
  const decline = async (application, transaction) => {
    await application.update({ status: 'rejected', decided_by_user_id: req.identity.user_id, decided_at: new Date(), rejection_reason: reason, provider_problem: null, revision: application.revision + 1 }, { transaction });
    await wallets.record(req, application.organization_id, 'application_rejected', { application_id: id, reason, organizationChanges: { reason } }, transaction);
    notices.tellOrganization(transaction, application.organization_id, 'rejected', { reason, submitterId: application.submitted_by_user_id });
  };
  const reference = await db.transaction(async (transaction) => {
    await wallets.requireManager(req, transaction);
    const { application, wallet } = await lockBoth(id, transaction);
    if (application.status !== 'submitted') throw notSubmitted();
    applications.current(application, req.body.revision);
    if (wallet) await wallet.update({ approving_until: claim }, { transaction });
    else await decline(application, transaction);
    return wallet?.external_ref;
  });
  if (reference) {
    // An approval started and never finished. Only when Fairsure has no such wallet can this be turned down.
    const found = await fairsure.findWallet(reference).catch(() => undefined);
    await db.transaction(async (transaction) => {
      const { application, wallet } = await lockBoth(id, transaction, claim);
      if (found !== null) return wallet.update({ approving_until: null }, { transaction });
      await wallet.destroy({ transaction });
      return decline(application, transaction);
    });
    if (found) throw fail(409, 'PAYROLL_WALLET_EXISTS', 'FairsurePay already opened this wallet. Approve the application to finish.');
    if (found === undefined) throw unconfirmed();
  }
  return detail(id);
}

module.exports = { list, detail, openDocument, approve, reject };
