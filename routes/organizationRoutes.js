const { publicMessage } = require('../utils/http');
const router = require('express').Router();
const { authenticateIdentity } = require('../middleware/auth');
const service = require('../services/organizationMembership');
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (error) { if (!error.status) console.error(`Organization request failed: ${req.method} ${req.baseUrl}${req.route?.path || ''}:`, error.name, error.message); res.status(error.status || (error.name === 'SequelizeUniqueConstraintError' ? 409 : 500)).json({ success: false, message: error.status ? error.message : 'Organization request failed. Try again.', code: error.code, retry_at: error.retry_at }); } };
router.use(authenticateIdentity);
const joins = require('../services/organizationJoinRequests');
// Per-identity throttle: a join code is not a credential, but guessing must stay impractical.
const joinLimiter = require('express-rate-limit').rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: (req) => req.user.user_id, handler: (req, res) => res.status(429).json({ success: false, message: 'Too many join attempts. Try again later.', code: 'JOIN_RATE_LIMITED' }) });
// Identity-level join requests are registered before organization-scoped routes.
router.get('/join-requests', wrap(async (req, res) => res.json({ success: true, data: { requests: await joins.listOwnJoinRequests(req.user) } })));
router.post('/join-requests', joinLimiter, wrap(async (req, res) => { const result = await joins.submitJoinRequest(req.user, req.body); res.status(result.created ? 201 : 200).json({ success: true, data: { request: result.request } }); }));
router.delete('/join-requests/:requestId', wrap(async (req, res) => res.json({ success: true, data: { request: await joins.cancelOwnJoinRequest(req.user, req.params.requestId) } })));
// Create an organization with HR on and the caller as its administrator (business sign-up and "add organization").
router.post('/setup', wrap(async (req, res) => res.status(201).json({ success: true, data: await require('../services/organizationSetup').setup(req.user, req.body || {}) })));
router.use('/:organizationId', (req, res, next) => {
  try {
    service.uuid(req.params.organizationId);
    if (req.headers['x-organization-id'] !== undefined && req.headers['x-organization-id'] !== req.params.organizationId) throw service.fail('Conflicting organization identifier', 400, 'ORGANIZATION_CONFLICT');
    require('../middleware/organization').validateOrganizationInput(req, { organizationId: req.params.organizationId });
    next();
  } catch (error) { res.status(error.status || 500).json({ success: false, message: publicMessage(error), code: error.code }); }
});
router.use('/:organizationId/talent-page', require('./talentPageRoutes'));
router.use('/:organizationId/payroll-wallet', require('./payrollOwnerRoutes'));
router.get('/', wrap(async (req, res) => res.json({ success: true, data: { organizations: await service.listOrganizations(req.user.user_id) } })));
router.post('/', wrap(async (req, res) => res.status(201).json({ success: true, data: await service.createOrganization(req.user, req.body) })));
router.get('/:organizationId', wrap(async (req, res) => { const membership = await service.requireMembership(req.user.user_id, req.params.organizationId, { deactivated: true }); res.json({ success: true, data: { organization: membership.organization, can_manage: ['owner', 'admin'].includes(membership.membership_role) } }); }));
router.patch('/:organizationId', wrap(async (req, res) => {
  service.uuid(req.params.organizationId);
  const sequelize = require('../config/database');
  const organization = await sequelize.transaction(async (transaction) => {
    const { Organization } = require('../models');
    const row = await Organization.findByPk(req.params.organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    await service.requireMembership(req.user.user_id, req.params.organizationId, { manage: true, transaction });
    const values = {};
    if (req.body.name !== undefined) { if (typeof req.body.name !== 'string' || !req.body.name.trim() || req.body.name.length > 200) throw service.fail('Invalid organization name', 400); values.name = req.body.name.trim(); }
    if (req.body.settings !== undefined) { if (!req.body.settings || Array.isArray(req.body.settings) || typeof req.body.settings !== 'object' || JSON.stringify(req.body.settings).length > 10000) throw service.fail('Invalid organization settings', 400); values.settings = req.body.settings; }
    if (!Object.keys(values).length) throw service.fail('A settings change is required', 400);
    await row.update(values, { transaction });
    await service.audit(req.user, row.organization_id, 'organization.settings_updated', row.organization_id, { changed_fields: Object.keys(values) }, transaction);
    return row;
  });
  res.json({ success: true, data: { organization } });
}));
// HR policy (8f): plain text, written as markdown, read by every member (the organization's settings) and by
// the Assistant. Owners and admins save it; the audit keeps the lengths, not the text.
router.put('/:organizationId/hr-policy', wrap(async (req, res) => {
  service.uuid(req.params.organizationId);
  const { HR_POLICY_MAX } = require('../services/assistant/policy');
  const text = req.body?.hr_policy;
  if (typeof text !== 'string' || text.length > HR_POLICY_MAX) throw service.fail(`The HR policy must be text of up to ${HR_POLICY_MAX.toLocaleString('en')} characters.`, 400);
  const sequelize = require('../config/database');
  const organization = await sequelize.transaction(async (transaction) => {
    const row = await require('../models').Organization.findByPk(req.params.organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    await service.requireMembership(req.user.user_id, req.params.organizationId, { manage: true, transaction });
    const before = row.settings?.hr_policy || '';
    const settings = { ...row.settings, hr_policy: text.trim() };
    if (!settings.hr_policy) delete settings.hr_policy;
    await row.update({ settings }, { transaction });
    await service.audit(req.user, row.organization_id, 'organization.hr_policy_updated', row.organization_id, { from_length: before.length, to_length: settings.hr_policy?.length || 0 }, transaction);
    return row;
  });
  res.json({ success: true, data: { organization } });
}));
// Deleted accounts (paranoid users) drop out: their memberships are restored only with the account.
router.get('/:organizationId/members', wrap(async (req, res) => {
  const { OrganizationMembership, User, HRProfile } = require('../models');
  await service.requireMembership(req.user.user_id, req.params.organizationId, { manage: true });
  const members = await OrganizationMembership.findAll({ where: { organization_id: req.params.organizationId }, include: [{ model: User.unscoped(), as: 'user', required: true, attributes: ['user_id', 'email', 'first_name', 'last_name'] }], order: [['created_at', 'ASC']] });
  res.json({ success: true, data: { members } });
}));
router.patch('/:organizationId/members/:membershipId', wrap(async (req, res) => res.json({ success: true, data: { membership: await service.changeMembership({ actor: req.user, organizationId: req.params.organizationId, membershipId: req.params.membershipId, updates: req.body }) } })));
router.delete('/:organizationId/members/:membershipId', wrap(async (req, res) => res.json({ success: true, data: { membership: await service.changeMembership({ actor: req.user, organizationId: req.params.organizationId, membershipId: req.params.membershipId, updates: { status: 'removed' } }) } })));
// Danger zone: an owner deactivates (typing "deactivate <code>") or reactivates the organization.
const lifecycle = require('../services/organizationLifecycle');
router.post('/:organizationId/deactivate', wrap(async (req, res) => res.json({ success: true, data: await lifecycle.deactivate(req.user, req.params.organizationId, { confirmation: req.body?.confirmation }) })));
router.post('/:organizationId/reactivate', wrap(async (req, res) => res.json({ success: true, data: await lifecycle.reactivate(req.user, req.params.organizationId) })));
// Deleting a deactivated organization: typed "delete <code>" sends a code by email; both confirm it.
router.post('/:organizationId/deletion-code', wrap(async (req, res) => res.json({ success: true, data: await lifecycle.requestDeletionCode(req.user, req.params.organizationId, { confirmation: req.body?.confirmation }) })));
router.post('/:organizationId/delete', wrap(async (req, res) => res.json({ success: true, data: await lifecycle.remove(req.user, req.params.organizationId, { confirmation: req.body?.confirmation, code: req.body?.code }) })));
// Data exports: owners only. The ZIP is built in the background; the download link is short-lived.
const dataExports = require('../services/dataExport');
router.get('/:organizationId/exports', wrap(async (req, res) => res.json({ success: true, data: await dataExports.list(req.user, { kind: 'organization', organizationId: req.params.organizationId }) })));
router.post('/:organizationId/exports', wrap(async (req, res) => res.status(202).json({ success: true, data: { export: await dataExports.request(req.user, { kind: 'organization', organizationId: req.params.organizationId }) } })));
router.get('/:organizationId/exports/:exportId/download', wrap(async (req, res) => res.json({ success: true, data: await dataExports.downloadUrl(req.user, { kind: 'organization', organizationId: req.params.organizationId, exportId: req.params.exportId }) })));
// Talent leave their pool here: the talent role goes, their CV is deleted, their applications stay.
router.post('/:organizationId/talent-pool/leave', wrap(async (req, res) => res.json({ success: true, data: await require('../services/talentSignups').leave(req.user, req.params.organizationId) })));
router.post('/:organizationId/leave', wrap(async (req, res) => {
  const membership = await service.requireMembership(req.user.user_id, req.params.organizationId);
  // Talent leaving through the general route get the same clean-up as the talent pool route.
  if (membership.membership_role === 'member' && await require('../models').Talent.findOne({ where: { organization_id: req.params.organizationId, user_id: req.user.user_id, pool_status: ['pending', 'approved', 'declined'] }, attributes: ['talent_id'] })) {
    const left = await require('../services/talentSignups').leave(req.user, req.params.organizationId).catch((error) => (error.code === 'TALENT_POOL_LEAVE_NOT_TALENT' ? null : Promise.reject(error)));
    if (left) return res.json({ success: true, data: { membership: { organization_id: req.params.organizationId, status: 'removed' } } });
  }
  res.json({ success: true, data: { membership: await service.changeMembership({ actor: req.user, organizationId: req.params.organizationId, membershipId: membership.membership_id, updates: { status: 'removed' }, leave: true }) } });
}));
router.post('/:organizationId/invitations', wrap(async (req, res) => {
  const invitations = require('../services/organizationInvitations');
  const result = await require('../config/database').transaction(async (transaction) => {
    const result = await invitations.createInvitation({ actor: req.user, organizationId: req.params.organizationId, input: req.body, transaction });
    await invitations.sendInvitation(result);
    return result;
  });
  res.status(201).json({ success: true, data: { invitation: result.invitation } });
}));
router.get('/:organizationId/join-code', wrap(async (req, res) => res.json({ success: true, data: await joins.getJoinCode(req.user, req.params.organizationId) })));
router.patch('/:organizationId/join-code', wrap(async (req, res) => res.json({ success: true, data: await joins.setJoinCodeEnabled(req.user, req.params.organizationId, req.body?.enabled) })));
router.post('/:organizationId/join-code/rotate', wrap(async (req, res) => res.json({ success: true, data: await joins.rotateJoinCode(req.user, req.params.organizationId) })));
router.get('/:organizationId/join-requests', wrap(async (req, res) => res.json({ success: true, data: { requests: await joins.listOrganizationJoinRequests(req.user, req.params.organizationId, req.query.status || 'pending') } })));
router.post('/:organizationId/join-requests/:requestId/approve', wrap(async (req, res) => res.json({ success: true, data: { request: await joins.decideJoinRequest(req.user, req.params.organizationId, req.params.requestId, 'approve') } })));
router.post('/:organizationId/join-requests/:requestId/reject', wrap(async (req, res) => res.json({ success: true, data: { request: await joins.decideJoinRequest(req.user, req.params.organizationId, req.params.requestId, 'reject') } })));
const aiAdmin = require('../services/ai/admin');
router.get('/:organizationId/ai', wrap(async (req, res) => res.json({ success: true, data: await aiAdmin.organizationView(req.user, req.params.organizationId) })));
router.patch('/:organizationId/ai', wrap(async (req, res) => res.json({ success: true, data: await aiAdmin.setOrganizationEnabled(req.user, req.params.organizationId, req.body?.enabled) })));
const support = require('../services/supportAccess');
router.get('/:organizationId/support-access', wrap(async (req, res) => res.json({ success: true, data: await support.listForOrganization(req.user, req.params.organizationId) })));
for (const action of ['approve', 'reject', 'revoke']) router.post(`/:organizationId/support-access/:grantId/${action}`, wrap(async (req, res) => res.json({ success: true, data: await support.decide(req.user, req.params.organizationId, req.params.grantId, action, req.body || {}) })));
module.exports = router;
