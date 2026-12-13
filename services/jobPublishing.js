// Who may show a job publicly (talent page and public job board). Everyone else's jobs are seen by approved talent only.
const PERMISSION = 'hr.recruitment.publish';
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// Organization owners and admins, HR administrators and roles given the permission may publish.
async function canPublishJobs(user, { membershipRole, permissions } = {}) {
  if (process.env.PRODUCT_ACCESS_ENFORCED !== 'true') return ['admin', 'super_admin'].includes(require('../utils/roleUtils').getRoleKey(user));
  const role = membershipRole ?? require('./tenantContext').peekTenantContext()?.membershipRole;
  if (['owner', 'admin'].includes(role)) return true;
  const keys = permissions ?? await require('../utils/permissions').effectivePermissions(user);
  return keys.includes('*') || keys.includes('hr.admin') || keys.includes(PERMISSION);
}
// The value to store. A new job (current undefined) of a publisher defaults to public; changing it needs the permission.
async function publicFlag(user, requested, current) {
  if (requested === undefined) return current === undefined ? canPublishJobs(user) : current;
  if (typeof requested !== 'boolean') throw fail(400, 'JOB_PUBLIC_FLAG_INVALID', 'show_on_talent_page must be true or false');
  if (requested !== (current ?? false) && !await canPublishJobs(user)) throw fail(403, 'JOB_PUBLISH_FORBIDDEN', 'You need permission to show jobs on the public talent page');
  return requested;
}
module.exports = { PERMISSION, canPublishJobs, publicFlag };
