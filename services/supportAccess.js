// Customer-approved support access: a platform operator asks (reason + MFA), an
// organization owner or admin approves for at most 60 minutes, and the customer can
// revoke it at any time. Access is a fixed set of read-only HR views queried with an
// explicit organization filter; it never creates a membership or a tenant session.
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const authorization = require('./platformAuthorization');
const { fail, requireMembership } = require('./organizationMembership');
const { isUUID, runWithoutTenant } = require('./tenantContext');

const models = () => require('../models');
// The customer's own audit log records every support step, so it is visible in the tenant.
// Platform operators are not members: the organization log names them, with their ID in changes.
const organizationAudit = async (actor, organizationId, action, grantId, changes, transaction) => {
  const recorded = await require('../utils/audit').organizationActor(organizationId, actor, changes, transaction);
  return models().AuditLog.create({ organization_id: organizationId, actor_user_id: recorded.actor_user_id, actor_name: actor.email, action, target_type: 'SupportAccessGrant', target_id: grantId, changes: recorded.changes }, { transaction });
};
const MAX_MINUTES = 60, MIN_MINUTES = 15, PENDING_HOURS = 24, LIMIT = 200;
const RESOURCES = Object.freeze(['overview', 'people', 'departments', 'leave-requests', 'audit-log']);

const grantId = (value) => { if (!isUUID(value)) throw fail('Invalid support access identifier', 400); return value; };
function minutes(value, fallback = MAX_MINUTES) {
  const result = value === undefined || value === null ? fallback : value;
  if (!Number.isInteger(result) || result < MIN_MINUTES || result > MAX_MINUTES) throw fail(`Duration must be ${MIN_MINUTES}–${MAX_MINUTES} minutes`, 400, 'SUPPORT_ACCESS_DURATION_INVALID');
  return result;
}
// Stored statuses never change on their own; the view adds the time-based ones.
function state(row, now = Date.now()) {
  if (row.status === 'pending' && new Date(row.created_at).getTime() + PENDING_HOURS * 3600000 <= now) return 'expired';
  if (row.status === 'approved') return new Date(row.expires_at).getTime() > now ? 'active' : 'expired';
  return row.status;
}
const view = (row, { requester } = {}) => ({
  grant_id: row.grant_id, organization_id: row.organization_id, reason: row.reason, duration_minutes: row.duration_minutes,
  status: state(row), requested_at: row.created_at, decided_at: row.decided_at, expires_at: row.expires_at, ended_at: row.ended_at,
  ...(requester ? { requested_by: { user_id: requester.user_id, email: requester.email, first_name: requester.first_name, last_name: requester.last_name } } : {}),
});

async function notifyOwners(organization, grant, requester) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
  const { OrganizationMembership, User } = models();
  const owners = await OrganizationMembership.findAll({ where: { organization_id: organization.organization_id, membership_role: 'owner', status: 'active' }, attributes: ['user_id'] });
  const emails = (await User.unscoped().findAll({ where: { user_id: { [Op.in]: owners.map((row) => row.user_id) }, is_active: true }, attributes: ['email'] })).map((row) => row.email);
  const url = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/organization/settings#support-access`;
  const send = require('../utils/sendEmail');
  // Email is a courtesy; the request is already visible in organization settings.
  await Promise.allSettled(emails.map((to) => send({ to, subject: 'STECHAD support is asking to view your HR data', htmlFilePath: require('node:path').join(__dirname, '../templates/workforceNotification.html'), replacements: { title: 'Support access request', message: `${requester.email} from STECHAD support asked for read-only access to ${organization.name} for up to ${grant.duration_minutes} minutes. Reason: ${grant.reason}. Nothing is shared until an owner or admin approves it.`, url } })));
}

// --- Platform side (routes run requireAccess + MFA first).
async function request(req) {
  const organizationId = grantId(req.params.organizationId);
  const duration = minutes(req.body.duration_minutes);
  const { grant, organization } = await runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    await authorization.requireAccess(req, 'platform.support.request', transaction);
    await require('./platformMfa').requireAssurance(req, transaction);
    const reason = authorization.reason(req.body.reason);
    const { Organization, SupportAccessGrant } = models();
    const org = await Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!org) throw fail('Organization not found', 404);
    if (org.status !== 'active') throw fail('Support access needs an active organization', 409, 'ORGANIZATION_INACTIVE');
    const open = await SupportAccessGrant.findAll({ where: { organization_id: organizationId, requested_by_user_id: req.identity.user_id, status: { [Op.in]: ['pending', 'approved'] } }, transaction });
    const live = open.find((row) => ['pending', 'active'].includes(state(row)));
    if (live) throw fail('You already have an open support access request for this organization', 409, 'SUPPORT_ACCESS_OPEN');
    // Lapsed pending rows would block the partial unique index; close them first.
    for (const row of open.filter((entry) => entry.status === 'pending')) await row.update({ status: 'cancelled', decided_at: new Date(), ended_at: new Date() }, { transaction });
    const created = await SupportAccessGrant.create({ organization_id: organizationId, requested_by_user_id: req.identity.user_id, reason, duration_minutes: duration }, { transaction });
    await authorization.audit(req.identity, 'platform.support.requested', 'SupportAccessGrant', created.grant_id, { organization_id: organizationId, duration_minutes: duration, reason }, transaction);
    await organizationAudit(req.identity, organizationId, 'support_access.requested', created.grant_id, { duration_minutes: duration, reason }, transaction);
    return { grant: created, organization: org };
  }));
  // Email is best-effort: the request is already stored and visible in organization settings.
  await notifyOwners(organization, grant, req.identity).catch((error) => console.error('Support access owner notification failed:', error.message));
  return { grant: view(grant) };
}
async function listOwn(req) {
  const rows = await models().SupportAccessGrant.findAll({ where: { requested_by_user_id: req.identity.user_id }, include: [{ model: models().Organization, as: 'organization', attributes: ['organization_id', 'name', 'slug'] }], order: [['created_at', 'DESC']], limit: 100 });
  return { grants: rows.map((row) => ({ ...view(row), organization: row.organization ? { organization_id: row.organization.organization_id, name: row.organization.name, slug: row.organization.slug } : null })) };
}
async function end(req) {
  const id = grantId(req.params.grantId);
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    await authorization.requireAccess(req, 'platform.support.request', transaction);
    const row = await models().SupportAccessGrant.findOne({ where: { grant_id: id, requested_by_user_id: req.identity.user_id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw fail('Support access not found', 404);
    const current = state(row);
    if (!['pending', 'active'].includes(current)) return { grant: view(row) };
    await row.update(current === 'pending' ? { status: 'cancelled', decided_at: new Date(), ended_at: new Date(), ended_by_user_id: req.identity.user_id } : { status: 'revoked', ended_at: new Date(), ended_by_user_id: req.identity.user_id }, { transaction });
    await authorization.audit(req.identity, 'platform.support.ended', 'SupportAccessGrant', row.grant_id, { organization_id: row.organization_id }, transaction);
    await organizationAudit(req.identity, row.organization_id, 'support_access.ended', row.grant_id, {}, transaction);
    return { grant: view(row) };
  }));
}

const plain = (row) => (row ? row.get({ plain: true }) : null);
async function readResource(organizationId, resource, transaction) {
  const { Organization, OrganizationMembership, OrganizationProduct, User, HRProfile, Role, Department, LeaveRequest, AuditLog } = models();
  const scoped = { where: { organization_id: organizationId }, transaction };
  if (resource === 'overview') {
    const organization = await Organization.findByPk(organizationId, { attributes: ['organization_id', 'name', 'slug', 'status', 'created_at'], transaction });
    const products = await OrganizationProduct.findAll({ ...scoped, attributes: ['product_key', 'status', 'source', 'created_at'] });
    const members = await OrganizationMembership.count({ where: { organization_id: organizationId, status: 'active' }, transaction });
    return { organization: plain(organization), products: products.map(plain), active_members: members };
  }
  if (resource === 'people') {
    const memberships = await OrganizationMembership.findAll({ ...scoped, attributes: ['membership_id', 'user_id', 'membership_role', 'status', 'created_at'], order: [['created_at', 'ASC']], limit: LIMIT });
    const users = await User.unscoped().findAll({ where: { user_id: { [Op.in]: memberships.map((row) => row.user_id) } }, attributes: ['user_id', 'email', 'first_name', 'last_name', 'is_active'], transaction });
    // Employment fields only: no birth date, location or permission internals.
    const profiles = await HRProfile.findAll({ ...scoped, attributes: ['user_id', 'employee_id', 'job_title', 'department_id', 'role_id', 'employment_type', 'hire_date', 'reports_to_user_id', 'archived_at'] });
    const roles = await Role.findAll({ ...scoped, attributes: ['role_id', 'name', 'role_key'] });
    return { people: memberships.map((membership) => {
      const user = users.find((row) => row.user_id === membership.user_id), profile = profiles.find((row) => row.user_id === membership.user_id);
      const role = profile && roles.find((row) => row.role_id === profile.role_id);
      return { ...plain(membership), user: user ? { email: user.email, first_name: user.first_name, last_name: user.last_name, is_active: user.is_active } : null, hr_profile: profile ? { ...plain(profile), role: role ? { name: role.name, role_key: role.role_key } : null } : null };
    }) };
  }
  if (resource === 'departments') return { departments: (await Department.findAll({ ...scoped, attributes: ['department_id', 'name', 'code', 'manager_user_id', 'status'], order: [['name', 'ASC']], limit: LIMIT })).map(plain) };
  if (resource === 'leave-requests') return { leave_requests: (await LeaveRequest.findAll({ ...scoped, attributes: ['leave_request_id', 'user_id', 'leave_type', 'start_date', 'end_date', 'status', 'reviewed_by', 'reviewed_at', 'created_at'], order: [['created_at', 'DESC']], limit: LIMIT })).map(plain) };
  return { audit_log: (await AuditLog.findAll({ ...scoped, attributes: ['audit_log_id', 'actor_name', 'action', 'target_type', 'target_id', 'outcome', 'occurred_at'], order: [['occurred_at', 'DESC']], limit: LIMIT })).map(plain) };
}
// Every read re-checks the grant in the same transaction and is audited on both sides.
async function read(req) {
  const id = grantId(req.params.grantId);
  if (!RESOURCES.includes(req.params.resource)) throw fail('Unknown support resource', 404, 'SUPPORT_RESOURCE_UNKNOWN');
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    await authorization.requireAccess(req, 'platform.support.request', transaction);
    await require('./platformMfa').requireAssurance(req, transaction);
    const row = await models().SupportAccessGrant.findOne({ where: { grant_id: id, requested_by_user_id: req.identity.user_id }, transaction, lock: transaction.LOCK.SHARE });
    if (!row) throw fail('Support access not found', 404);
    if (state(row) !== 'active') throw fail('Support access is not active', 403, 'SUPPORT_ACCESS_INACTIVE');
    const organization = await models().Organization.findByPk(row.organization_id, { attributes: ['status'], transaction });
    if (organization?.status !== 'active') throw fail('Support access is not active', 403, 'SUPPORT_ACCESS_INACTIVE');
    await authorization.audit(req.identity, 'platform.support.read', 'SupportAccessGrant', row.grant_id, { organization_id: row.organization_id, resource: req.params.resource }, transaction);
    await organizationAudit(req.identity, row.organization_id, 'support_access.read', row.grant_id, { resource: req.params.resource }, transaction);
    return { grant: view(row), resource: req.params.resource, data: await readResource(row.organization_id, req.params.resource, transaction) };
  }));
}

// --- Customer side: owners and admins only.
async function listForOrganization(actor, organizationId) {
  await requireMembership(actor.user_id, organizationId, { manage: true });
  const rows = await models().SupportAccessGrant.findAll({ where: { organization_id: organizationId }, include: [{ model: models().User.unscoped(), as: 'requester', attributes: ['user_id', 'email', 'first_name', 'last_name'] }], order: [['created_at', 'DESC']], limit: 100 });
  return { grants: rows.map((row) => view(row, { requester: row.requester })) };
}
async function decide(actor, organizationId, id, action, input = {}) {
  grantId(id);
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    await require('./organizationJoinRequests').lockManagedOrganization(actor, organizationId, transaction);
    const row = await models().SupportAccessGrant.findOne({ where: { grant_id: id, organization_id: organizationId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw fail('Support access not found', 404);
    const current = state(row), now = new Date();
    if (action === 'revoke') {
      if (current !== 'active') throw fail('Only active support access can be revoked', 409, 'SUPPORT_ACCESS_NOT_ACTIVE');
      await row.update({ status: 'revoked', ended_at: now, ended_by_user_id: actor.user_id }, { transaction });
    } else {
      if (current !== 'pending') throw fail('This support access request is no longer pending', 409, 'SUPPORT_ACCESS_DECIDED');
      if (action === 'approve') {
        const duration = minutes(input.duration_minutes, row.duration_minutes);
        if (duration > row.duration_minutes) throw fail('Approval cannot exceed the requested duration', 400, 'SUPPORT_ACCESS_DURATION_INVALID');
        await row.update({ status: 'approved', duration_minutes: duration, decided_at: now, decided_by_user_id: actor.user_id, expires_at: new Date(now.getTime() + duration * 60000) }, { transaction });
      } else {
        await row.update({ status: 'rejected', decided_at: now, decided_by_user_id: actor.user_id }, { transaction });
      }
    }
    const outcome = { approve: 'approved', reject: 'rejected', revoke: 'revoked' }[action];
    const changes = action === 'approve' ? { duration_minutes: row.duration_minutes, expires_at: row.expires_at } : {};
    await organizationAudit(actor, organizationId, `support_access.${outcome}`, row.grant_id, changes, transaction);
    // The platform trail records the customer's decision too, so it shows each grant end to end.
    await authorization.audit(actor, `platform.support.${outcome}`, 'SupportAccessGrant', row.grant_id, { organization_id: organizationId, ...changes }, transaction);
    return { grant: view(row) };
  }));
}

module.exports = { RESOURCES, MAX_MINUTES, request, listOwn, end, read, listForOrganization, decide };
