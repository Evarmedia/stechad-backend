// Sign-ups to an organization's talent pool: the people who decide on them, and talent leaving a pool.
// Deciding needs the same authority as editing the talent page (owners, admins, hr.talent_page.manage).
const { Op } = require('sequelize');
const db = require('../config/database');
const m = require('../models');
const talentPage = require('./talentPage');
const duplicates = require('./talentDuplicates');
const membership = require('./organizationMembership');
const { runWithoutTenant, isUUID } = require('./tenantContext');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const STATUSES = Object.freeze(['pending', 'approved', 'declined']);
const PAGE_SIZE = 100;
const SIGNUPS_PATH = '/organization/talent-page/sign-ups';
const bucket = () => require('../config/gcpStorage').bucket;
const frontend = () => (process.env.NODE_ENV === 'production' ? process.env.FRONTEND_PROD_URL : process.env.FRONTEND_URL) || 'http://localhost:5173';
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fullName = (user) => [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.email || null;

// Emails go out only after the change is saved; a failed email never undoes it.
function email(transaction, to, subject, title, message, url) {
  transaction.afterCommit(() => require('../utils/sendEmail')({ to, subject, htmlFilePath: require('node:path').join(__dirname, '../templates/workforceNotification.html'), replacements: { title: escape(title), message: escape(message), url } })
    .catch((error) => console.error('Talent pool email failed:', error.name)));
}
const deleteCv = (transaction, objectName) => objectName && transaction.afterCommit(() => bucket().file(objectName).delete({ ignoreNotFound: true }).catch(() => undefined));

// Everyone who may decide on sign-ups: active owners and admins, and members whose HR role has the permission.
async function approvers(organizationId, transaction) {
  const managers = await m.OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active', membership_role: ['owner', 'admin'] }, attributes: ['user_id'], transaction });
  const roles = await m.Role.findAll({ where: { organization_id: organizationId, product_key: 'hr', permissions_managed: true, permission_keys: { [Op.contains]: [talentPage.PERMISSION] } }, attributes: ['role_id'], transaction });
  const assigned = roles.length ? await m.ProductAssignment.findAll({ where: { organization_id: organizationId, product_key: 'hr', status: 'active', role_id: roles.map((role) => role.role_id) }, attributes: ['membership_id'], transaction }) : [];
  const withRole = assigned.length ? await m.OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active', membership_id: assigned.map((row) => row.membership_id) }, attributes: ['user_id'], transaction }) : [];
  return [...new Set([...managers, ...withRole].map((row) => row.user_id))];
}
// A new sign-up waiting for approval tells the people who decide, in the app only.
async function notifyPending(organizationId, applicant, transaction) {
  const recipients = await approvers(organizationId, transaction);
  if (!recipients.length) return;
  await m.Notification.bulkCreate(recipients.map((user_id) => ({ organization_id: organizationId, user_id, title: 'New talent pool sign-up', message: `${fullName(applicant) || 'Someone'} is waiting for you to approve them.`, type: 'info', action_url: SIGNUPS_PATH, metadata: { kind: 'talent_pool.pending' } })), { transaction });
}

async function counts(organizationId, transaction) {
  const rows = await m.Talent.findAll({ where: { organization_id: organizationId, pool_status: STATUSES }, attributes: ['pool_status', [db.fn('COUNT', db.col('talent_id')), 'count']], group: ['pool_status'], raw: true, transaction });
  const byStatus = Object.fromEntries(STATUSES.map((status) => [status, Number(rows.find((row) => row.pool_status === status)?.count || 0)]));
  const recent = await m.Talent.count({ where: { organization_id: organizationId, pool_status: STATUSES, consented_at: { [Op.gte]: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }, transaction });
  return { ...byStatus, joined_last_30_days: recent };
}
function view(talent, people, jobs) {
  const user = people.get(talent.user_id);
  const decider = people.get(talent.pool_decided_by_user_id);
  return {
    talent_id: talent.talent_id, status: talent.pool_status, name: fullName(user), email: user?.email || null,
    skill: (talent.specialization || [])[0] || null, city: user?.city || null, country: user?.country || null,
    has_cv: Boolean(talent.cv_object_name), joined_via: talent.joined_via || 'legacy', joined_at: talent.consented_at || talent.created_at,
    decided_at: talent.pool_decided_at, decided_by: decider ? fullName(decider) : null,
    interested_job: talent.interested_job_id && jobs.get(talent.interested_job_id) ? { job_id: talent.interested_job_id, title: jobs.get(talent.interested_job_id) } : null,
  };
}
async function views(rows, transaction) {
  const ids = [...new Set(rows.flatMap((row) => [row.user_id, row.pool_decided_by_user_id]).filter(Boolean))];
  const people = new Map((await m.User.unscoped().findAll({ where: { user_id: ids }, attributes: ['user_id', 'first_name', 'last_name', 'email', 'city', 'country'], transaction })).map((user) => [user.user_id, user]));
  const jobIds = [...new Set(rows.map((row) => row.interested_job_id).filter(Boolean))];
  const jobs = new Map(jobIds.length ? (await m.Job.findAll({ where: { jobs_id: jobIds }, attributes: ['jobs_id', 'title'], transaction })).map((job) => [job.jobs_id, job.title]) : []);
  return rows.map((row) => view(row, people, jobs));
}

function list(actor, organizationId, query = {}) {
  const status = query.status === undefined ? 'pending' : query.status;
  if (!STATUSES.includes(status)) throw fail(400, 'TALENT_SIGNUPS_STATUS_INVALID', 'Status must be pending, approved or declined');
  const offset = Number.parseInt(query.offset ?? 0, 10);
  if (!Number.isInteger(offset) || offset < 0) throw fail(400, 'TALENT_SIGNUPS_OFFSET_INVALID', 'Offset must be a whole number');
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    const rows = (await m.Talent.findAll({ where: { organization_id: organizationId, pool_status: status }, order: [[db.fn('COALESCE', db.col('consented_at'), db.col('created_at')), status === 'pending' ? 'ASC' : 'DESC']], limit: PAGE_SIZE + 1, offset, transaction }));
    const page = rows.slice(0, PAGE_SIZE);
    // Possible duplicates are flagged on pending sign-ups, where the decision is made.
    const flagged = status === 'pending' ? await duplicates.find(db, organizationId, page.map((row) => row.talent_id), transaction) : new Map();
    const signups = (await views(page, transaction)).map((row) => (status === 'pending' ? { ...row, duplicates: flagged.get(row.talent_id) || [] } : row));
    return { status, counts: await counts(organizationId, transaction), signups, next_offset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null };
  }));
}
function summary(actor, organizationId) {
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    return { counts: await counts(organizationId, transaction) };
  }));
}
async function signupFor(organizationId, talentId, transaction, lock = false) {
  if (!isUUID(talentId)) throw fail(404, 'TALENT_SIGNUP_NOT_FOUND', 'Sign-up not found');
  const talent = await m.Talent.findOne({ where: { organization_id: organizationId, talent_id: talentId, pool_status: STATUSES }, transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (!talent) throw fail(404, 'TALENT_SIGNUP_NOT_FOUND', 'Sign-up not found');
  return talent;
}
// A short-lived link to the CV, for the people deciding.
function cvUrl(actor, organizationId, talentId) {
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    const talent = await signupFor(organizationId, talentId, transaction);
    if (!talent.cv_object_name) throw fail(404, 'TALENT_SIGNUP_CV_NOT_FOUND', 'This person has no CV');
    const [url] = await bucket().file(talent.cv_object_name).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + 5 * 60 * 1000 });
    return { url };
  }));
}

// "Not the same person": the pair is never flagged again. The other talent may have any pool status.
function dismissDuplicate(actor, organizationId, talentId, otherTalentId) {
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    const talent = await signupFor(organizationId, talentId, transaction);
    const other = isUUID(otherTalentId) && await m.Talent.findOne({ where: { organization_id: organizationId, talent_id: otherTalentId }, attributes: ['talent_id'], transaction });
    if (!other || other.talent_id === talent.talent_id) throw fail(404, 'TALENT_SIGNUP_NOT_FOUND', 'Sign-up not found');
    await duplicates.dismiss(db, organizationId, talent.talent_id, other.talent_id, actor.user_id, transaction);
    return { dismissed: true };
  }));
}

// Approve: the talent role and a welcome. Decline: a fixed, polite email, and their CV is deleted.
// A declined person can't sign up again, but can still be approved later from the Declined tab.
function decide(actor, organizationId, talentId, input = {}) {
  const decision = input?.decision;
  if (!['approve', 'decline'].includes(decision)) throw fail(400, 'TALENT_SIGNUP_DECISION_INVALID', 'Choose approve or decline');
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    const organization = await m.Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    const talent = await signupFor(organizationId, talentId, transaction, true);
    const allowedFrom = decision === 'approve' ? ['pending', 'declined'] : ['pending'];
    if (!allowedFrom.includes(talent.pool_status)) throw fail(409, 'TALENT_SIGNUP_ALREADY_DECIDED', decision === 'approve' ? 'This person is already in your talent pool' : 'Only people waiting for approval can be declined');
    const member = await m.OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: talent.user_id, status: 'active' }, transaction });
    if (!member) throw fail(409, 'TALENT_SIGNUP_NOT_MEMBER', 'This person is no longer in your organization');
    const user = await m.User.unscoped().findByPk(talent.user_id, { attributes: ['user_id', 'first_name', 'last_name', 'email'], transaction });
    const pageUrl = `${frontend()}/talent/${encodeURIComponent(organization.slug)}`;
    const now = new Date();
    const from = talent.pool_status;
    if (decision === 'approve') {
      if (process.env.PRODUCT_ACCESS_ENFORCED === 'true') {
        const role = await m.Role.findOne({ where: { organization_id: organizationId, product_key: 'hr', role_key: 'talent', is_system: true }, transaction });
        if (!role) throw fail(409, 'TALENT_POOL_UNAVAILABLE', 'The role for talent pool members is missing in HR. Contact STECHAD support.');
        await require('./productAccess').setAssignment({ actor, organizationId, membershipId: member.membership_id, roleId: role.role_id, transaction, authority: 'talent_page' });
      }
      await talent.update({ pool_status: 'approved', pool_decided_at: now, pool_decided_by_user_id: actor.user_id }, { transaction });
      await m.Notification.create({ organization_id: organizationId, user_id: talent.user_id, title: `You're in ${organization.name}'s talent pool`, message: 'You can now see their open roles and apply.', type: 'success', action_url: '/dashboard', metadata: { kind: 'talent_pool.approved' } }, { transaction });
      if (user?.email) email(transaction, user.email, `You're in ${organization.name}'s talent pool`, `Welcome to ${organization.name}'s talent pool`, `${organization.name} has approved you. Sign in to STECHAD to see their open roles and apply.`, pageUrl);
    } else {
      const cv = talent.cv_object_name;
      await talent.update({ pool_status: 'declined', pool_decided_at: now, pool_decided_by_user_id: actor.user_id, cv_object_name: null }, { transaction });
      deleteCv(transaction, cv);
      if (user?.email) email(transaction, user.email, `Your request to join ${organization.name}'s talent pool`, 'Thank you for your interest', `Thank you for wanting to join ${organization.name}'s talent pool. After reviewing sign-ups, ${organization.name} has decided not to add you at this time. Your CV has been deleted from their records. We wish you every success.`, pageUrl);
    }
    await membership.audit(actor, organizationId, `talent_pool.${decision === 'approve' ? 'approved' : 'declined'}`, member.membership_id, { talent_id: talent.talent_id, from }, transaction);
    const [result] = await views([talent], transaction);
    return { signup: result, counts: await counts(organizationId, transaction) };
  }));
}

// Talent whose only role here is talent can leave. Their applications stay with the organization;
// their CV is deleted and they may join again later through the page, starting over.
function leave(actor, organizationId) {
  if (!isUUID(organizationId)) throw fail(404, 'TALENT_POOL_NOT_MEMBER', "You're not in this talent pool");
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    const organization = await m.Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    // A deleted organization is gone, talent pool included.
    const member = organization && organization.status !== 'archived' && await m.OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: actor.user_id, status: 'active' }, transaction, lock: transaction.LOCK.UPDATE });
    const talent = member && await m.Talent.findOne({ where: { organization_id: organizationId, user_id: actor.user_id, pool_status: STATUSES }, transaction, lock: transaction.LOCK.UPDATE });
    if (!talent) throw fail(404, 'TALENT_POOL_NOT_MEMBER', "You're not in this talent pool");
    const assignment = await m.ProductAssignment.findOne({ where: { organization_id: organizationId, product_key: 'hr', membership_id: member.membership_id, status: 'active' }, transaction });
    const role = assignment && await m.Role.findOne({ where: { organization_id: organizationId, role_id: assignment.role_id }, transaction });
    if (member.membership_role !== 'member' || (role && role.role_key !== 'talent')) throw fail(409, 'TALENT_POOL_LEAVE_NOT_TALENT', `You have another role in ${organization.name}. Ask one of its administrators to remove you.`);
    if (assignment) await require('./productAccess').setAssignment({ actor, organizationId, membershipId: member.membership_id, roleId: assignment.role_id, status: 'revoked', transaction, authority: 'talent_page' });
    await membership.changeMembership({ actor, organizationId, membershipId: member.membership_id, updates: { status: 'removed' }, leave: true, transaction });
    const cv = talent.cv_object_name;
    // A declined person who leaves stays declined, so leaving never reopens sign-up.
    await talent.update({ pool_status: talent.pool_status === 'declined' ? 'declined' : 'left', pool_left_at: new Date(), cv_object_name: null, consented_at: null, interested_job_id: null }, { transaction });
    deleteCv(transaction, cv);
    await membership.audit(actor, organizationId, 'talent_pool.left', member.membership_id, { talent_id: talent.talent_id }, transaction);
    return { organization_id: organizationId, left: true };
  }));
}

module.exports = { list, summary, cvUrl, decide, dismissDuplicate, leave, notifyPending, approvers, SIGNUPS_PATH };
