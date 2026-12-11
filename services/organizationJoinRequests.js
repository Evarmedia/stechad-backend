// Organization join codes. A code lets a verified global user ask to join; only an
// organization owner or admin can approve, and approval grants membership only.
const { randomInt } = require('node:crypto');
const sequelize = require('../config/database');
const { fail, uuid, requireMembership, audit } = require('./organizationMembership');
const { isUUID, runWithoutTenant } = require('./tenantContext');

// Crockford base32 without I, L, O and U: unambiguous when read aloud or retyped.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;
const models = () => require('../models');
const generateCode = () => Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
const display = (code) => (code ? `${code.slice(0, 5)}-${code.slice(5)}` : null);
function normalizeCode(input) {
  if (typeof input !== 'string') throw fail('A join code is required', 400, 'JOIN_CODE_REQUIRED');
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  if (!code) throw fail('A join code is required', 400, 'JOIN_CODE_REQUIRED');
  return code;
}
const invalid = () => fail('This join code is not valid. Check it with the organization.', 404, 'JOIN_CODE_INVALID');
const codeView = (organization) => ({ enabled: organization.join_code_enabled, join_code: organization.join_code_enabled ? display(organization.join_code) : null, rotated_at: organization.join_code_rotated_at });
const requestView = (row, { includeUser = false, includeOrganizationId = false } = {}) => ({
  request_id: row.request_id,
  status: row.status,
  created_at: row.created_at,
  decided_at: row.decided_at,
  organization: row.organization ? { name: row.organization.name, ...(includeOrganizationId ? { organization_id: row.organization_id } : {}) } : undefined,
  ...(includeUser && row.user ? { user: { user_id: row.user.user_id, email: row.user.email, first_name: row.user.first_name, last_name: row.user.last_name } } : {}),
});

// Authorize before locking, so outsiders cannot hold another tenant's row; re-check under the lock.
async function lockManagedOrganization(actor, organizationId, transaction) {
  uuid(organizationId);
  await requireMembership(actor.user_id, organizationId, { manage: true, transaction });
  const organization = await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  await requireMembership(actor.user_id, organizationId, { manage: true, transaction });
  return organization;
}
async function assignNewCode(organization, transaction) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateCode();
    if (!await models().Organization.count({ where: { join_code: code }, transaction })) {
      await organization.update({ join_code: code, join_code_rotated_at: new Date() }, { transaction });
      return;
    }
  }
  throw fail('A join code could not be generated. Try again.', 503, 'JOIN_CODE_UNAVAILABLE');
}

async function getJoinCode(actor, organizationId) {
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => codeView(await lockManagedOrganization(actor, organizationId, transaction))));
}
async function setJoinCodeEnabled(actor, organizationId, enabled) {
  if (typeof enabled !== 'boolean') throw fail('enabled must be true or false', 400);
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    const organization = await lockManagedOrganization(actor, organizationId, transaction);
    if (enabled && !organization.join_code) await assignNewCode(organization, transaction);
    await organization.update({ join_code_enabled: enabled }, { transaction });
    await audit(actor, organizationId, enabled ? 'organization.join_code_enabled' : 'organization.join_code_disabled', organizationId, {}, transaction);
    return codeView(organization);
  }));
}
async function rotateJoinCode(actor, organizationId) {
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    const organization = await lockManagedOrganization(actor, organizationId, transaction);
    await assignNewCode(organization, transaction);
    await organization.update({ join_code_enabled: true }, { transaction });
    await audit(actor, organizationId, 'organization.join_code_rotated', organizationId, {}, transaction);
    return codeView(organization);
  }));
}

async function submitJoinRequest(actor, input) {
  const code = normalizeCode(input?.code);
  if (!actor.is_verified) throw fail('Verify your email address before joining an organization', 403, 'EMAIL_VERIFICATION_REQUIRED');
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    const { Organization, OrganizationMembership, OrganizationJoinRequest } = models();
    const organization = await Organization.findOne({ where: { join_code: code }, transaction, lock: transaction.LOCK.UPDATE });
    if (!organization || !organization.join_code_enabled || organization.status !== 'active') throw invalid();
    const membership = await OrganizationMembership.findOne({ where: { organization_id: organization.organization_id, user_id: actor.user_id }, transaction });
    if (membership?.status === 'active') throw fail('You are already a member of this organization', 409, 'ALREADY_MEMBER');
    if (membership?.status === 'suspended') throw fail('Your membership is suspended. Contact an organization administrator.', 409, 'MEMBERSHIP_SUSPENDED');
    const existing = await OrganizationJoinRequest.findOne({ where: { organization_id: organization.organization_id, user_id: actor.user_id, status: 'pending' }, transaction });
    if (existing) { existing.organization = organization; return { created: false, request: requestView(existing) }; }
    const row = await OrganizationJoinRequest.create({ organization_id: organization.organization_id, user_id: actor.user_id }, { transaction });
    await audit(actor, organization.organization_id, 'membership.join_requested', row.request_id, {}, transaction);
    row.organization = organization;
    return { created: true, request: requestView(row) };
  }));
}
async function listOwnJoinRequests(actor) {
  return runWithoutTenant(async () => {
    const rows = await models().OrganizationJoinRequest.findAll({ where: { user_id: actor.user_id }, include: [{ model: models().Organization, as: 'organization', attributes: ['organization_id', 'name'] }], order: [['created_at', 'DESC']], limit: 50 });
    return rows.map((row) => requestView(row, { includeOrganizationId: row.status === 'approved' }));
  });
}
async function cancelOwnJoinRequest(actor, requestId) {
  if (!isUUID(requestId)) throw fail('Invalid join request identifier', 400);
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    const row = await models().OrganizationJoinRequest.findOne({ where: { request_id: requestId, user_id: actor.user_id }, include: [{ model: models().Organization, as: 'organization', attributes: ['organization_id', 'name'] }], transaction, lock: { level: transaction.LOCK.UPDATE, of: models().OrganizationJoinRequest } });
    if (!row) throw fail('Join request not found', 404);
    if (row.status !== 'pending') throw fail('Only a pending join request can be cancelled', 409, 'JOIN_REQUEST_DECIDED');
    await row.update({ status: 'cancelled', decided_at: new Date(), decided_by_user_id: actor.user_id }, { transaction });
    await audit(actor, row.organization_id, 'membership.join_cancelled', row.request_id, {}, transaction);
    return requestView(row);
  }));
}
async function listOrganizationJoinRequests(actor, organizationId, status = 'pending') {
  if (!['pending', 'approved', 'rejected', 'cancelled'].includes(status)) throw fail('Invalid join request status', 400);
  return runWithoutTenant(async () => {
    await requireMembership(actor.user_id, organizationId, { manage: true });
    const { OrganizationJoinRequest, User } = models();
    const rows = await OrganizationJoinRequest.findAll({ where: { organization_id: organizationId, status }, include: [{ model: User.unscoped(), as: 'user', attributes: ['user_id', 'email', 'first_name', 'last_name'] }], order: [['created_at', 'ASC']], limit: 200 });
    return rows.map((row) => requestView(row, { includeUser: true }));
  });
}
async function decideJoinRequest(actor, organizationId, requestId, decision) {
  if (!isUUID(requestId)) throw fail('Invalid join request identifier', 400);
  return runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    await lockManagedOrganization(actor, organizationId, transaction);
    const { OrganizationJoinRequest, OrganizationMembership, User } = models();
    const row = await OrganizationJoinRequest.findOne({ where: { request_id: requestId, organization_id: organizationId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw fail('Join request not found', 404);
    if (row.status !== 'pending') throw fail('This join request has already been decided', 409, 'JOIN_REQUEST_DECIDED');
    const values = { status: decision === 'approve' ? 'approved' : 'rejected', decided_at: new Date(), decided_by_user_id: actor.user_id };
    if (decision === 'approve') {
      const requester = await User.unscoped().findByPk(row.user_id, { transaction });
      if (!requester || !requester.is_active || !requester.is_verified || requester.deleted_at) throw fail('This account can no longer join the organization', 409, 'JOIN_REQUESTER_UNAVAILABLE');
      let membership = await OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: row.user_id }, transaction, lock: transaction.LOCK.UPDATE });
      if (membership?.status === 'active') throw fail('This person is already a member', 409, 'ALREADY_MEMBER');
      if (membership?.status === 'suspended') throw fail('This membership is suspended. Restore it from the member list instead.', 409, 'MEMBERSHIP_SUSPENDED');
      if (membership) {
        await require('./billing/subscriptions').assertMembershipRestore(organizationId, membership.membership_id, transaction);
        await membership.update({ status: 'active', membership_role: 'member' }, { transaction });
      } else {
        membership = await OrganizationMembership.create({ organization_id: organizationId, user_id: row.user_id, membership_role: 'member' }, { transaction });
      }
      values.membership_id = membership.membership_id;
    }
    await row.update(values, { transaction });
    await audit(actor, organizationId, decision === 'approve' ? 'membership.join_approved' : 'membership.join_rejected', row.request_id, values.membership_id ? { membership_id: values.membership_id } : {}, transaction);
    return requestView(row);
  }));
}

module.exports = { normalizeCode, getJoinCode, setJoinCodeEnabled, rotateJoinCode, submitJoinRequest, listOwnJoinRequests, cancelOwnJoinRequest, listOrganizationJoinRequests, decideJoinRequest, lockManagedOrganization };
