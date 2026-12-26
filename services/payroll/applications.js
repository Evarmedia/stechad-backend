// An organization's wallet application (docs/payroll.md, slice 3): a draft people come back to, submitted by an
// owner or admin, then decided by STECHAD (review.js). Every change answers with the whole application.
// BVN and NIN are encrypted before they reach the database and never leave it again except for Fairsure;
// audits name the fields that changed, never their values.
const { randomUUID } = require('node:crypto');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { recordAudit } = require('../../utils/audit');
const access = require('./access');
const notices = require('./notices');
const { PAYROLL_TERMS_VERSION } = require('./terms');

const models = () => require('../../models');
const bucket = () => require('../../config/gcpStorage').bucket;
const EDITABLE = ['draft', 'rejected'];
const KINDS = ['cac_certificate', 'proof_of_address', 'director_id'];
const EXTENSIONS = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// The application needs `prepare` and the switch, but not the plan: Free and trials may fill in a draft.
async function requireApplicant(req) {
  if (!(await access.status(req)).can_prepare) throw fail(403, 'PAYROLL_FORBIDDEN', 'You need payroll permission to do this');
  await access.requireOn();
}
// Wallets are for organizations that pay for a plan with payroll, so not Free and not a trial.
async function paidPlan(organizationId, transaction) {
  try {
    const current = await require('../billing/subscriptions').requireAccess(organizationId, 'hr', { transaction, feature: 'hr.payroll' });
    return current?.state.status !== 'trialing';
  } catch (error) { if (error.status === 403) return false; throw error; }
}
const paidPlanRequired = () => fail(409, 'PAYROLL_PAID_PLAN_REQUIRED', 'A payroll wallet needs a paid plan that includes payroll');

// ---- What the organization and STECHAD see ----
const companyView = (row) => ({ legal_name: row.legal_name ?? null, rc_number: row.rc_number ?? null, tin: row.tin ?? null, address: row.address ?? null, expected_payroll_minor: row.expected_payroll_minor == null ? null : Number(row.expected_payroll_minor) });
const directorView = (row) => ({
  first_name: row.director_first_name ?? null, last_name: row.director_last_name ?? null, phone: row.director_phone ?? null, email: row.director_email ?? null, date_of_birth: row.director_date_of_birth ?? null,
  bvn: { set: Boolean(row.director_bvn_encrypted), last4: row.director_bvn_last4 ?? null }, nin: { set: Boolean(row.director_nin_encrypted), last4: row.director_nin_last4 ?? null }, consent: Boolean(row.director_consented_at),
});
const accountView = (row) => (row.withdrawal_account_number ? { bank_code: row.withdrawal_bank_code, bank_name: row.withdrawal_bank_name, account_number: row.withdrawal_account_number, account_name: row.withdrawal_account_name } : null);
// Whether two names are the same company, whatever the case, punctuation and way of writing Limited.
const plainName = (name) => (name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\bltd\b/g, 'limited').trim();
const nameDiffers = (row, accountName) => plainName(accountName) !== plainName(row.legal_name);
const documentView = (row) => ({ id: row.document_id, kind: row.kind, type: row.type, size_bytes: row.size_bytes, uploaded_at: row.created_at });
const documentsOf = async (organizationId, transaction) => (await models().PayrollApplicationDocument.findAll({ where: { organization_id: organizationId }, transaction })).sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
function missing(row, documents) {
  const { bvn, nin, consent, ...director } = directorView(row);
  const answers = { ...companyView(row), ...director, bvn: bvn.set, nin: nin.set, consent, withdrawal_account: accountView(row), ...Object.fromEntries(KINDS.map((kind) => [kind, documents.some((document) => document.kind === kind)])) };
  return Object.keys(answers).filter((key) => !answers[key]);
}
const personName = (user) => user && ([user.first_name, user.last_name].filter(Boolean).join(' ') || user.email);
const person = (userId) => (userId ? models().User.unscoped().findByPk(userId, { attributes: ['first_name', 'last_name', 'email'] }) : null);
async function view(req, organizationId) {
  const { PayrollApplication } = models();
  const row = await PayrollApplication.findOne({ where: { organization_id: organizationId } }) || PayrollApplication.build({ organization_id: organizationId });
  const documents = await documentsOf(organizationId);
  return {
    status: row.status, revision: row.revision, company: companyView(row), director: directorView(row), withdrawal_account: accountView(row), documents: documents.map(documentView),
    missing: row.status === 'approved' ? [] : missing(row, documents),
    submitted_at: row.submitted_at ?? null, submitted_by: personName(await person(row.submitted_by_user_id)) ?? null, decided_at: row.decided_at ?? null, rejection_reason: row.rejection_reason ?? null,
    terms_version: PAYROLL_TERMS_VERSION, can_submit: ['owner', 'admin'].includes(req.tenant.membershipRole), paid_plan: await paidPlan(organizationId),
  };
}

// ---- Input ----
const invalid = (message) => fail(400, 'PAYROLL_APPLICATION_INVALID', message);
const TEXT = {
  legal_name: ['Legal name', 200], rc_number: ['RC number', 20, /^[a-z0-9 /-]+$/i, 'letters, digits, spaces, - and /'], tin: ['TIN', 20, /^[\d-]{8,}$/, 'at least 8 digits, with or without -'], address: ['Address', 500],
};
const DIRECTOR_TEXT = {
  first_name: ["The director's first name", 100], last_name: ["The director's last name", 100], phone: ["The director's phone number", 11, /^\d{11}$/, '11 digits'], email: ["The director's email", 254, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'an email address'],
};
function text(value, [name, max, pattern, rule]) {
  if (value !== null && typeof value !== 'string') throw invalid(`Send ${name} as text, or null when it is empty`);
  const trimmed = value?.trim() || null;
  // The database can't store broken characters. Only the address may have more than one line.
  if (trimmed && (!trimmed.isWellFormed() || /\p{Cc}/u.test(name === 'Address' ? trimmed.replace(/\r?\n/g, ' ') : trimmed))) throw invalid(`${name} has characters that can't be read`);
  if (trimmed && trimmed.length > max) throw invalid(`${name} can be up to ${max} characters`);
  if (trimmed && pattern && !pattern.test(trimmed)) throw invalid(`${name} must be ${rule}`);
  return trimmed;
}
function adultDate(value) {
  const date = text(value, ["The director's date of birth", 10, /^\d{4}-\d{2}-\d{2}$/, 'a date like 1985-01-31']);
  if (!date) return null;
  // Round-trip through Date so 1985-02-30 is refused.
  if (Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || date < '1900-01-01') throw invalid("The director's date of birth must be a real date like 1985-01-31");
  const today = new Date().toISOString().slice(0, 10);
  if (date > `${Number(today.slice(0, 4)) - 18}${today.slice(4)}`) throw invalid('The director must be at least 18');
  return date;
}
// Left out or null keeps what is stored, 11 digits replaces it and '' erases it. The message never repeats it.
function identity(value, key, name) {
  if (value === undefined || value === null) return {};
  if (value === '') return { [`director_${key}_encrypted`]: null, [`director_${key}_last4`]: null };
  if (typeof value !== 'string' || !/^\d{11}$/.test(value)) throw invalid(`The director's ${name} must be 11 digits`);
  const providers = require('../billing/providers');
  if (!providers.encryptionConfigured()) throw fail(503, 'PAYROLL_ENCRYPTION_UNAVAILABLE', "We can't store the BVN and NIN safely right now. Contact STECHAD support.");
  return { [`director_${key}_encrypted`]: providers.encrypt(value), [`director_${key}_last4`]: value.slice(-4) };
}
function validate(input) {
  const { company, director } = input || {};
  if (!company || typeof company !== 'object' || !director || typeof director !== 'object') throw invalid('Send the company and the director');
  const expected = company.expected_payroll_minor;
  if (expected !== null && !(Number.isSafeInteger(expected) && expected >= 1 && expected <= 1000000000000)) throw invalid('Expected monthly payroll must be a whole number of kobo from 1 to 1000000000000');
  if (typeof director.consent !== 'boolean') throw invalid('consent must be true or false');
  return {
    ...Object.fromEntries(Object.entries(TEXT).map(([key, rule]) => [key, text(company[key], rule)])), expected_payroll_minor: expected,
    ...Object.fromEntries(Object.entries(DIRECTOR_TEXT).map(([key, rule]) => [`director_${key}`, text(director[key], rule)])), director_date_of_birth: adultDate(director.date_of_birth),
    ...identity(director.bvn, 'bvn', 'BVN'), ...identity(director.nin, 'nin', 'NIN'), consent: director.consent,
  };
}

// ---- Changes ----
const lockedError = () => fail(409, 'PAYROLL_APPLICATION_LOCKED', 'This application is with STECHAD and cannot be changed');
const audit = (req, action, changes, transaction) => recordAudit({ action: `payroll.application_${action}`, target_type: 'PayrollApplication', target_id: req.tenant.organizationId, organizationId: req.tenant.organizationId, actor: req.user, changes }, transaction);
// The application, created on first use, locked, and only while it can be edited.
async function editable(organizationId, transaction) {
  const { PayrollApplication } = models(), where = { organization_id: organizationId };
  await PayrollApplication.findOrCreate({ where, defaults: where, transaction });
  const row = await PayrollApplication.findOne({ where, transaction, lock: transaction.LOCK.UPDATE });
  if (!EDITABLE.includes(row.status)) throw lockedError();
  return row;
}
function current(row, revision) {
  if (row.revision !== (revision ?? 0)) throw fail(409, 'PAYROLL_CHANGED', 'Someone else changed this. Reload to see their changes.');
}
async function save(req, organizationId) {
  const { consent, ...values } = validate(req.body);
  await db.transaction(async (transaction) => {
    const row = await editable(organizationId, transaction);
    current(row, req.body.revision);
    // Other numbers are another director's, who has only just agreed.
    const renumbered = values.director_bvn_encrypted || values.director_nin_encrypted;
    values.director_consented_at = consent ? (!renumbered && row.director_consented_at) || new Date() : null;
    const same = (key) => String(values[key] ?? '') === String(row[key] ?? '');
    const changed = Object.keys(values).filter((key) => !key.endsWith('_last4') && !same(key)).map((key) => key.replace(/_encrypted$/, ''));
    await row.update({ ...values, revision: row.revision + 1 }, { transaction });
    await audit(req, 'saved', { changed_fields: changed }, transaction);
  });
  return view(req, organizationId);
}
async function saveWithdrawalAccount(req, organizationId) {
  const account = await require('./bankAccounts').resolve(req.body);
  await requireApplicant(req); // the bank can take seconds to answer
  await db.transaction(async (transaction) => {
    const row = await editable(organizationId, transaction);
    await row.update({ ...Object.fromEntries(Object.entries(account).map(([key, value]) => [`withdrawal_${key}`, value])), revision: row.revision + 1 }, { transaction });
    await audit(req, 'saved', { changed_fields: ['withdrawal_account'] }, transaction);
  });
  return view(req, organizationId);
}

const removeFile = (name) => bucket().file(name).delete({ ignoreNotFound: true }).catch((error) => console.error('Payroll document removal failed:', error.message));
async function upload(req, organizationId) {
  const { kind } = req.body || {};
  if (!KINDS.includes(kind) || !req.file?.buffer?.length) throw fail(400, 'PAYROLL_DOCUMENT_INVALID', 'Choose a file and say which document it is');
  const { SIGNATURES } = require('../ai/document');
  const type = Object.keys(EXTENSIONS).find((candidate) => SIGNATURES[candidate](req.file.buffer));
  if (!type) throw fail(415, 'PAYROLL_DOCUMENT_TYPE', 'Use a PDF, JPG or PNG file');
  const { PayrollApplication, PayrollApplicationDocument } = models();
  const status = (await PayrollApplication.findOne({ where: { organization_id: organizationId }, attributes: ['status'] }))?.status;
  if (status && !EDITABLE.includes(status)) throw lockedError();
  const object_name = `organizations/${organizationId}/payroll-application/${randomUUID()}.${EXTENSIONS[type]}`;
  await bucket().file(object_name).save(req.file.buffer, { resumable: false, contentType: type, metadata: { contentType: type, cacheControl: 'private, no-store' } });
  let replaced;
  try {
    replaced = await db.transaction(async (transaction) => {
      const row = await editable(organizationId, transaction);
      const before = await PayrollApplicationDocument.findOne({ where: { organization_id: organizationId, kind }, transaction });
      if (before) await before.destroy({ transaction });
      await PayrollApplicationDocument.create({ organization_id: organizationId, kind, object_name, type, size_bytes: req.file.buffer.length }, { transaction });
      await row.update({ revision: row.revision + 1 }, { transaction });
      await audit(req, 'document_added', { kind }, transaction);
      return before;
    });
  } catch (error) { await removeFile(object_name); throw error; }
  if (replaced) await removeFile(replaced.object_name);
  return view(req, organizationId);
}
async function removeDocument(req, organizationId) {
  const removed = await db.transaction(async (transaction) => {
    const row = await editable(organizationId, transaction);
    const document = isUUID(req.params.id) && await models().PayrollApplicationDocument.findOne({ where: { organization_id: organizationId, document_id: req.params.id }, transaction });
    if (!document) throw fail(404, 'PAYROLL_DOCUMENT_NOT_FOUND', 'Document not found');
    await document.destroy({ transaction });
    await row.update({ revision: row.revision + 1 }, { transaction });
    await audit(req, 'document_removed', { kind: document.kind }, transaction);
    return document;
  });
  await removeFile(removed.object_name);
  return view(req, organizationId);
}

async function submit(req, organizationId) {
  if (!['owner', 'admin'].includes(req.tenant.membershipRole)) throw fail(403, 'PAYROLL_SUBMIT_FORBIDDEN', 'Only an organization owner or admin can submit this, because it accepts the payroll terms for the company');
  if (req.body?.terms_version !== PAYROLL_TERMS_VERSION) throw fail(400, 'PAYROLL_TERMS_OUTDATED', 'The payroll terms have changed. Reload and read them again.');
  await db.transaction(async (transaction) => {
    if (!await paidPlan(organizationId, transaction)) throw paidPlanRequired();
    const row = await editable(organizationId, transaction);
    current(row, req.body.revision);
    const gaps = missing(row, await documentsOf(organizationId, transaction));
    if (gaps.length) throw fail(422, 'PAYROLL_APPLICATION_INCOMPLETE', 'Fill in everything before you submit');
    await row.update({ status: 'submitted', submitted_by_user_id: req.user.user_id, submitted_at: new Date(), terms_version: PAYROLL_TERMS_VERSION, decided_by_user_id: null, decided_at: null, rejection_reason: null, provider_problem: null, revision: row.revision + 1 }, { transaction });
    await audit(req, 'submitted', { terms_version: PAYROLL_TERMS_VERSION }, transaction);
    notices.tellReviewers(transaction, organizationId, row.application_id);
  });
  return view(req, organizationId);
}
// Back to draft while nobody has decided. A wallet row means STECHAD has started approving it.
async function reopen(req, organizationId) {
  await db.transaction(async (transaction) => {
    const { PayrollApplication, PayrollWallet } = models();
    const row = await PayrollApplication.findOne({ where: { organization_id: organizationId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!row || EDITABLE.includes(row.status)) return;
    if (row.status !== 'submitted' || await PayrollWallet.findByPk(organizationId, { transaction })) throw lockedError();
    await row.update({ status: 'draft', revision: row.revision + 1 }, { transaction });
    await audit(req, 'reopened', {}, transaction);
  });
  return view(req, organizationId);
}

module.exports = { MAX_FILE_BYTES, current, requireApplicant, paidPlan, paidPlanRequired, companyView, directorView, accountView, nameDiffers, documentView, documentsOf, person, personName, view, save, saveWithdrawalAccount, upload, removeDocument, submit, reopen };
