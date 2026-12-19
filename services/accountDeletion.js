// A person deletes their own account, from My settings: they type "delete my account", receive a
// six-digit code by email and confirm with it. The account closes at once: every session ends and
// they leave every organization and talent pool. Thirty days later the purge erases what is theirs
// alone; until then STECHAD support can restore it. Deleting is refused only where they are the last
// owner of an organization (someone else must become owner, or the organization be deleted first),
// and for platform staff, whose roles must be revoked first.
const path = require('node:path');
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const escapeHtml = require('../utils/escapeHtml');
const { runWithoutTenant } = require('./tenantContext');

const PURGE_DAYS = 30;
const PHRASE = 'delete my account';
const PURPOSE = 'account_deletion';
const fail = (message, status, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const models = () => require('../models');
const codes = () => require('./confirmationCodes');
const normalize = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
// A deleted account is inactive with a purge date (users.deleted_at is the legacy HR soft delete, and
// paranoid: using it would hide the person's employer records before the purge). Until the purge,
// support can restore it and sign-in says so.
const ownerDeleted = (user) => Boolean(user?.purge_after && !user.purged_at);
const longDate = (value) => new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

// Where the person belongs, and what would stop them deleting the account.
async function membershipStanding(userId, transaction, lock = false) {
  const { OrganizationMembership, Organization, PlatformRoleGrant } = models();
  const where = { user_id: userId, status: { [Op.in]: ['active', 'suspended'] } };
  let memberships = await OrganizationMembership.findAll({ where, transaction });
  // Locking the organizations (in the same order as owner changes: organization, then membership)
  // serialises this check with co-owners deleting their accounts at the same moment, so an
  // organization is never left without an owner.
  if (lock && memberships.length) {
    await Organization.findAll({ where: { organization_id: memberships.map((row) => row.organization_id) }, attributes: ['organization_id'], order: [['organization_id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    memberships = await OrganizationMembership.findAll({ where, transaction, lock: transaction.LOCK.UPDATE });
  }
  const organizations = memberships.length ? await Organization.findAll({ where: { organization_id: memberships.map((row) => row.organization_id) }, attributes: ['organization_id', 'name', 'slug', 'status'], transaction }) : [];
  const byId = new Map(organizations.map((row) => [row.organization_id, row]));
  const blocking = [];
  for (const membership of memberships) {
    const organization = byId.get(membership.organization_id);
    // A deleted organization needs no owner; any other one does.
    if (!organization || organization.status === 'archived' || membership.membership_role !== 'owner' || membership.status !== 'active') continue;
    const others = await OrganizationMembership.count({ where: { organization_id: membership.organization_id, status: 'active', membership_role: 'owner', user_id: { [Op.ne]: userId } }, transaction });
    if (!others) blocking.push(organization);
  }
  const staff = await PlatformRoleGrant.count({ where: { user_id: userId, status: 'active' }, transaction });
  const visible = (row) => ({ organization_id: row.organization_id, name: row.name, slug: row.slug, status: row.status });
  return {
    memberships, blocking: blocking.map(visible), platform_staff: staff > 0,
    leaving: memberships.map((row) => byId.get(row.organization_id)).filter((row) => row && row.status !== 'archived').map(visible),
  };
}

function refuseIfBlocked(state) {
  if (state.platform_staff) throw fail('Platform staff must have their platform roles revoked before deleting their account.', 409, 'PLATFORM_ROLE_ACTIVE');
  if (state.blocking.length) throw fail(`You are the only owner of ${state.blocking.map((row) => row.name).join(', ')}. Make someone else an owner, or delete the organization, first.`, 409, 'ACCOUNT_LAST_OWNER', { organizations: state.blocking });
}
function confirm(confirmation) {
  if (normalize(confirmation) !== PHRASE) throw fail(`Type "${PHRASE}" to confirm`, 400, 'CONFIRMATION_MISMATCH');
}

// What the account settings page shows before the dialogs open.
async function check(user) {
  const state = await runWithoutTenant(() => membershipStanding(user.user_id));
  return { phrase: PHRASE, purge_days: PURGE_DAYS, leaving: state.leaving, blocking: state.blocking, platform_staff: state.platform_staff };
}

async function requestCode(user, { confirmation } = {}) {
  confirm(confirmation);
  const issued = await runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    refuseIfBlocked(await membershipStanding(user.user_id, transaction));
    return codes().issue({ purpose: PURPOSE, user, transaction });
  }));
  try {
    await codes().send({ user, code: issued.code, subject: 'Your code to delete your STECHAD account', heading: 'Confirm deleting your account', message: `Use this code to delete your STECHAD account (${user.email}). Deleting signs you out everywhere and removes you from every organization, and your data is erased after ${PURGE_DAYS} days.` });
  } catch (error) {
    console.error('Account deletion code email failed:', error.message);
    throw fail("We couldn't send the code. Try again in a minute.", 502, 'EMAIL_UNAVAILABLE');
  }
  return { expires_at: issued.expires_at, email: user.email };
}

async function remove(user, { confirmation, code } = {}) {
  // Check the phrase and blockers first, so neither costs one of the code's tries.
  confirm(confirmation);
  refuseIfBlocked(await runWithoutTenant(() => membershipStanding(user.user_id)));
  await codes().consume({ purpose: PURPOSE, userId: user.user_id, code });
  const { User, Talent, OrganizationJoinRequest, IdentityAuditLog } = models();
  const result = await runWithoutTenant(() => sequelize.transaction(async (transaction) => {
    const row = await User.unscoped().findByPk(user.user_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row || row.purge_after) throw fail('This account is already deleted', 409, 'ACCOUNT_DELETED');
    const state = await membershipStanding(user.user_id, transaction, true);
    refuseIfBlocked(state);
    const now = new Date(), purgeAfter = new Date(+now + PURGE_DAYS * 86400000);
    // Leave everything; the record of what was left lets support restore it.
    const leftMemberships = state.memberships.map((membership) => ({ membership_id: membership.membership_id, organization_id: membership.organization_id, status: membership.status }));
    for (const membership of state.memberships) await membership.update({ status: 'removed' }, { transaction });
    const talents = await Talent.findAll({ where: { user_id: user.user_id, pool_status: { [Op.in]: ['pending', 'approved'] } }, transaction, lock: transaction.LOCK.UPDATE });
    const pools = talents.map((talent) => ({ talent_id: talent.talent_id, organization_id: talent.organization_id, pool_status: talent.pool_status }));
    for (const talent of talents) await talent.update({ pool_status: 'left', pool_left_at: now }, { transaction });
    await OrganizationJoinRequest.update({ status: 'cancelled' }, { where: { user_id: user.user_id, status: 'pending' }, transaction });
    // Going inactive bumps session_version (a model hook), which voids every access token too.
    await row.update({ is_active: false, purge_after: purgeAfter }, { transaction, audit: false });
    await require('./authSessions').revokeAllSessions(user.user_id, { actor: row, reason: 'account_deleted', transaction });
    await IdentityAuditLog.create({ actor_user_id: user.user_id, actor_name: 'Account owner', action: 'account.deleted', target_type: 'GlobalUser', target_id: user.user_id, changes: { purge_after: purgeAfter, memberships: leftMemberships, talent_pools: pools } }, { transaction });
    require('../utils/events').afterCommit(transaction, async () => {
      for (const membership of leftMemberships) await require('../utils/events').disconnectMembership(user.user_id, membership.organization_id);
      await notify(row, 'deleted');
    });
    return { purge_after: purgeAfter };
  }));
  return { account: { deleted: true, purge_after: result.purge_after } };
}

// Support restores a deleted account before its purge: the account, and the organizations and talent
// pools it left where that is still possible (a membership whose organization is gone, or that now
// has no seat for it, stays removed; the response says which).
async function restore(userId, actor, transaction) {
  const { User, OrganizationMembership, Organization, Talent, IdentityAuditLog } = models();
  const row = await User.unscoped().findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!row) throw fail('User not found', 404, 'USER_NOT_FOUND');
  if (!ownerDeleted(row) || +row.purge_after <= Date.now()) throw fail('Only an account deleted by its owner, and not yet erased, can be restored', 409, 'ACCOUNT_NOT_RESTORABLE');
  const record = await IdentityAuditLog.findOne({ where: { action: 'account.deleted', target_id: userId }, order: [['occurred_at', 'DESC']], transaction });
  await row.update({ is_active: true, purge_after: null }, { transaction, audit: false });
  const restored = [], skipped = [];
  for (const left of record?.changes?.memberships || []) {
    const membership = await OrganizationMembership.findOne({ where: { membership_id: left.membership_id, user_id: userId, status: 'removed' }, transaction, lock: transaction.LOCK.UPDATE });
    const organization = membership && await Organization.findByPk(left.organization_id, { attributes: ['organization_id', 'name', 'status'], transaction });
    if (!membership || !organization || organization.status === 'archived') { skipped.push(left.organization_id); continue; }
    try { if (left.status === 'active') await require('./billing/subscriptions').assertMembershipRestore(left.organization_id, membership.membership_id, transaction); }
    catch (error) { if (!error.status) throw error; skipped.push(left.organization_id); continue; } // no seat for them
    await membership.update({ status: left.status }, { transaction });
    restored.push(left.organization_id);
  }
  for (const pool of record?.changes?.talent_pools || []) {
    if (!restored.includes(pool.organization_id)) continue;
    await Talent.update({ pool_status: pool.pool_status, pool_left_at: null }, { where: { talent_id: pool.talent_id, user_id: userId, pool_status: 'left' }, transaction });
  }
  require('../utils/events').afterCommit(transaction, () => notify(row, 'restored'));
  return { user: row, organizations_restored: restored, organizations_not_restored: skipped };
}

const NOTICES = {
  deleted: (row) => ({ subject: 'Your STECHAD account has been deleted', heading: 'Account deleted', message: 'Your STECHAD account has been deleted, and you have been signed out everywhere.', detail: `Your data is erased on ${longDate(row.purge_after)}. If this was a mistake, contact STECHAD support before then to restore it. If you didn't do this, contact support now.` }),
  restored: () => ({ subject: 'Your STECHAD account has been restored', heading: 'Account restored', message: 'STECHAD support restored your account, which had been deleted. Nothing was erased.', detail: 'You can sign in again. If you had forgotten your password, reset it from the sign-in page.' }),
};
async function notify(row, change) {
  const copy = NOTICES[change](row);
  const origin = require('./talentPreview').appOrigin() || '';
  await require('../utils/sendEmail')({
    to: row.email, subject: copy.subject,
    htmlFilePath: path.join(__dirname, '..', 'templates', 'accountStatus.html'),
    replacements: { heading: copy.heading, firstName: escapeHtml(row.first_name || 'there'), message: escapeHtml(copy.message), detail: escapeHtml(copy.detail), link: escapeHtml(origin || '/') },
  }).catch((error) => console.error('Account status email failed:', error.message));
}

module.exports = { check, requestCode, remove, restore, ownerDeleted, longDate, PHRASE, PURGE_DAYS };
