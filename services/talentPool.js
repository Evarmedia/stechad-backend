// Joining an organization's talent pool from its public talent page.
// A join makes the person a member of the organization with a Talent profile. When the page asks for
// approval the profile waits as "pending" with no HR profile or access; otherwise, or when the person was
// invited by email, the talent role is assigned now.
const { randomUUID } = require('node:crypto');
const db = require('../config/database');
const m = require('../models');
const talentPage = require('./talentPage');
const { runWithoutTenant, isUUID } = require('./tenantContext');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const MAX_CV_BYTES = 5 * 1024 * 1024;
const bucket = () => require('../config/gcpStorage').bucket;

function optionalText(value, max, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length > max) throw fail(400, 'TALENT_POOL_INPUT_INVALID', `${label} can be up to ${max} characters`);
  return value.trim() || null;
}
function joinInput(input) {
  // Multipart forms send booleans as text.
  if (input.consent !== true && input.consent !== 'true') throw fail(400, 'TALENT_POOL_CONSENT_REQUIRED', 'Agree to share your details with this organization to join');
  const specialization = optionalText(input.specialization, 120, 'Main skill');
  if (!specialization || specialization.length < 2) throw fail(400, 'TALENT_POOL_SKILL_REQUIRED', 'Tell the organization your main skill');
  const jobId = input.job_id === undefined || input.job_id === null || input.job_id === '' ? null : input.job_id;
  if (jobId !== null && !isUUID(jobId)) throw fail(404, 'TALENT_PAGE_JOB_NOT_FOUND', 'This role is no longer open');
  return { specialization, city: optionalText(input.city, 100, 'City'), country: optionalText(input.country, 100, 'Country'), jobId };
}
function cvBuffer(file) {
  if (!file?.buffer?.length) return null;
  if (file.buffer.length > MAX_CV_BYTES) throw fail(413, 'TALENT_POOL_CV_TOO_LARGE', 'Your CV can be up to 5 MB');
  if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail(400, 'TALENT_POOL_CV_INVALID', 'Upload your CV as a PDF');
  return file.buffer;
}
const view = (organization, talent) => ({
  organization: { organization_id: organization.organization_id, name: organization.name, slug: organization.slug },
  pool_status: talent.pool_status, interested_job_id: talent.interested_job_id || null,
});

async function join(actor, slug, input = {}, file) {
  if (!actor.is_verified) throw fail(403, 'EMAIL_VERIFICATION_REQUIRED', 'Verify your email address before joining');
  const values = joinInput(input || {});
  const cv = cvBuffer(file);
  const { organization, page } = await talentPage.publicPage(slug);
  const organizationId = organization.organization_id;
  const objectName = cv ? `organizations/${organizationId}/resumes/${randomUUID()}.pdf` : null;
  if (cv) await bucket().file(objectName).save(cv, { resumable: false, contentType: 'application/pdf', metadata: { contentType: 'application/pdf' } });
  // The uploaded CV is kept only when the transaction that records it commits.
  let usesCv = false;
  let keptCv = false;
  try {
    const result = await runWithoutTenant(() => db.transaction(async (transaction) => {
      // One join at a time per organization, so a double click cannot create two memberships.
      await m.Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
      if (values.jobId && !await m.Job.findOne({ where: { ...talentPage.publicJobWhere(organizationId), jobs_id: values.jobId }, attributes: ['jobs_id'], transaction })) throw fail(404, 'TALENT_PAGE_JOB_NOT_FOUND', 'This role is no longer open');
      let membership = await m.OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: actor.user_id }, transaction, lock: transaction.LOCK.UPDATE });
      let talent = membership && await m.Talent.findOne({ where: { organization_id: organizationId, user_id: actor.user_id }, transaction, lock: transaction.LOCK.UPDATE });
      // Someone who left the pool may join again; it starts over, approval included.
      const returning = membership?.status === 'removed' && talent?.pool_status === 'left';
      if (membership && membership.status !== 'active' && !returning) throw fail(409, 'TALENT_POOL_UNAVAILABLE', `You can't join ${organization.name}'s talent pool. Contact the organization for help.`);
      if (membership && !talent) throw fail(409, 'TALENT_POOL_ALREADY_MEMBER', `You're already a member of ${organization.name}`);
      if (talent?.pool_status === 'declined') throw fail(409, 'TALENT_POOL_DECLINED', `${organization.name} didn't add you to their talent pool`);
      if (talent && !returning) {
        // Already in the pool: joining again only remembers the role they came for.
        if (values.jobId) await talent.update({ interested_job_id: values.jobId }, { transaction });
        return view(organization, talent);
      }
      const role = await m.Role.findOne({ where: { organization_id: organizationId, product_key: 'hr', role_key: 'talent', is_system: true }, transaction });
      if (!role) throw fail(409, 'TALENT_POOL_UNAVAILABLE', `${organization.name}'s talent pool isn't open right now`);
      if (returning) await membership.update({ status: 'active', membership_role: 'member' }, { transaction });
      else membership = await m.OrganizationMembership.create({ organization_id: organizationId, user_id: actor.user_id, membership_role: 'member' }, { transaction });
      // A live email invite to this person's verified address lets them in without waiting.
      const invite = await require('./talentInvites').claim(organizationId, actor, transaction);
      const approved = Boolean(invite) || !page.approval_required;
      const now = new Date();
      const fields = {
        specialization: [values.specialization], cv_object_name: objectName,
        pool_status: approved ? 'approved' : 'pending', pool_decided_at: approved ? now : null, pool_decided_by_user_id: null, pool_left_at: null,
        consented_at: now, joined_via: 'talent_page', interested_job_id: values.jobId,
      };
      // Leaving already deleted the old CV, so a returning row is simply refilled.
      if (returning) await talent.update(fields, { transaction });
      else talent = await m.Talent.create({ organization_id: organizationId, user_id: actor.user_id, ...fields }, { transaction });
      usesCv = Boolean(objectName);
      // Location belongs to the person, not the organization: fill it in only where it is empty.
      const user = await m.User.unscoped().findByPk(actor.user_id, { transaction });
      const location = Object.fromEntries(['city', 'country'].filter((key) => values[key] && !user[key]).map((key) => [key, values[key]]));
      if (Object.keys(location).length) await user.update(location, { transaction });
      if (approved && process.env.PRODUCT_ACCESS_ENFORCED === 'true') await require('./productAccess').setAssignment({ actor, organizationId, membershipId: membership.membership_id, roleId: role.role_id, transaction, authority: 'talent_page' });
      if (!approved) await require('./talentSignups').notifyPending(organizationId, user, transaction);
      await require('./organizationMembership').audit(actor, organizationId, 'talent_pool.joined', membership.membership_id, { pool_status: talent.pool_status, joined_via: 'talent_page', returning, invited: Boolean(invite), with_cv: Boolean(objectName), with_job: Boolean(values.jobId) }, transaction);
      return view(organization, talent);
    }));
    keptCv = usesCv;
    return result;
  } finally {
    if (objectName && !keptCv) await bucket().file(objectName).delete({ ignoreNotFound: true }).catch(() => undefined);
  }
}

module.exports = { join };
