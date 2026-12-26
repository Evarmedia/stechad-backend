// Owners deactivate and reactivate their organization from the danger zone.
//
// Deactivating deletes nothing. Members lose access (owners keep a view with Reactivate, export and
// delete), the talent page and pending invitations stop working, auto-renewal is turned off and
// stored card authorizations are removed. No refund is made. Every member is emailed.
//
// Reactivating continues the plan when its paid period is still running. Otherwise HR moves to HR
// Free when the team fits it; if not, the plan loses its grace period, so members can't use HR until
// an owner pays.
const path = require('node:path');
const sequelize = require('../config/database');
const { fail, requireMembership, audit } = require('./organizationMembership');
const escapeHtml = require('../utils/escapeHtml');

const models = () => require('../models');
// Asks FairsurePay whether money would be left behind, so it is called before the transaction that closes.
const payroll = () => require('./payroll/closing');
const phrase = (verb, organization) => `${verb} ${organization.slug}`;
// The typed confirmation, GitHub style: the action and the organization code, case and spacing forgiven.
function confirm(input, expected) {
  const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (normalize(input) !== normalize(expected)) throw fail(`Type "${expected}" to confirm`, 400, 'CONFIRMATION_MISMATCH');
}

// The organization, locked, for one of its owners. Only owners learn that it's suspended.
// Without a transaction it only checks.
async function lockOwned(actor, organizationId, transaction) {
  const { Organization, OrganizationMembership } = models();
  const organization = await Organization.findByPk(organizationId, transaction && { transaction, lock: transaction.LOCK.UPDATE });
  if (organization?.status === 'suspended' && await OrganizationMembership.count({ where: { organization_id: organizationId, user_id: actor.user_id, status: 'active', membership_role: 'owner' }, transaction })) throw fail('This organization is suspended by STECHAD. Contact support.', 409, 'ORGANIZATION_SUSPENDED');
  const membership = await requireMembership(actor.user_id, organizationId, { transaction, deactivated: true });
  if (membership.membership_role !== 'owner') throw fail('Only organization owners can do this', 403, 'ORGANIZATION_OWNER_REQUIRED');
  return organization;
}

async function deactivate(actor, organizationId, { confirmation } = {}) {
  const { BillingSubscription, BillingPaymentMethod } = models();
  const billing = require('./billing/subscriptions');
  const check = async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'active') throw fail('This organization is already deactivated', 409, 'ORGANIZATION_NOT_ACTIVE');
    confirm(confirmation, phrase('deactivate', row));
    return row;
  };
  await sequelize.transaction(check);
  const since = new Date();
  await payroll().requireEmpty(organizationId);
  const organization = await sequelize.transaction(async (transaction) => {
    const row = await check(transaction);
    await payroll().requireSettled(organizationId, since, transaction);
    await row.update({ status: 'deactivated', deactivated_at: new Date(), deactivated_by_user_id: actor.user_id }, { transaction });
    // No more charges: renewal stops and card authorizations are deleted. Paid time isn't refunded.
    const subscriptions = await BillingSubscription.findAll({ where: { organization_id: organizationId }, transaction });
    for (const subscription of subscriptions) {
      const changed = subscription.auto_renew || subscription.payment_method_id;
      await subscription.update({ auto_renew: false, payment_method_id: null, renewal_consent_revision: subscription.renewal_consent_revision + 1, revision: subscription.revision + 1 }, { transaction });
      if (changed) await billing.history(subscription, 'renewal.stopped', { reason: 'organization_deactivated' }, actor, transaction);
    }
    const removed = await BillingPaymentMethod.destroy({ where: { organization_id: organizationId }, transaction });
    await audit(actor, organizationId, 'organization.deactivated', organizationId, { payment_methods_removed: removed }, transaction);
    require('../utils/events').afterCommit(transaction, () => afterChange(row, actor, 'deactivated'));
    return row;
  });
  return view(organization);
}

async function reactivate(actor, organizationId) {
  const { BillingSubscription, BillingPlan } = models();
  const billing = require('./billing/subscriptions');
  const d = require('./billing/domain');
  const outcome = await sequelize.transaction(async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'deactivated') throw fail('This organization is already active', 409, 'ORGANIZATION_NOT_DEACTIVATED');
    await row.update({ status: 'active', deactivated_at: null, deactivated_by_user_id: null }, { transaction });
    let plan = 'continues';
    const subscription = await BillingSubscription.findOne({ where: { organization_id: organizationId, product_key: 'hr' }, transaction });
    if (subscription && +new Date(subscription.period_end) <= Date.now() && ['active', 'past_due'].includes(subscription.status)) {
      const current = await BillingPlan.findByPk(subscription.plan_id, { transaction });
      const free = d.paidPlan(current) && await billing.freeFits(organizationId, 'hr', transaction);
      if (free) {
        await billing.moveToFree(subscription, free, 'reactivation.moved_to_free', { previous_plan_id: current.plan_id }, actor, transaction);
        plan = 'moved_to_free';
      } else if (d.paidPlan(current)) {
        // The grace period ran out while deactivated, or would let members in unpaid: pay first.
        await subscription.update({ grace_waived: true, revision: subscription.revision + 1 }, { transaction });
        await billing.history(subscription, 'reactivation.payment_required', { plan_id: current.plan_id }, actor, transaction);
        plan = 'payment_required';
      }
    }
    // Ended periods and trials are settled now, with the organization still locked.
    const renewals = require('./billing/renewals');
    for (const each of await BillingSubscription.findAll({ where: { organization_id: organizationId }, order: [['product_key', 'ASC']], transaction })) {
      await renewals.advanceLocked(each, transaction);
      await each.update({ last_billing_check_at: new Date() }, { transaction });
    }
    await audit(actor, organizationId, 'organization.reactivated', organizationId, { plan }, transaction);
    require('../utils/events').afterCommit(transaction, () => afterChange(row, actor, 'reactivated'));
    return { row, plan };
  });
  return { ...view(outcome.row), plan: outcome.plan };
}

// ---- Deleting (only while deactivated): typed "delete <code>", then an emailed code ----
const DELETION = 'organization_deletion';
const PURGE_DAYS = 30;
const codes = () => require('./confirmationCodes');

async function requestDeletionCode(actor, organizationId, { confirmation } = {}) {
  const check = async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'deactivated') throw fail('Deactivate the organization before deleting it', 409, 'ORGANIZATION_NOT_DEACTIVATED');
    confirm(confirmation, phrase('delete', row));
    return row;
  };
  await check();
  // Nobody should get a code they can't use.
  await payroll().requireEmpty(organizationId);
  const issued = await sequelize.transaction(async (transaction) => {
    const row = await check(transaction);
    const { code, expires_at } = await codes().issue({ purpose: DELETION, user: actor, organizationId, transaction });
    await audit(actor, organizationId, 'organization.deletion_code_sent', organizationId, {}, transaction);
    return { row, code, expires_at };
  });
  try {
    await codes().send({ user: actor, code: issued.code, subject: `Your code to delete ${issued.row.name}`, heading: 'Confirm deleting your organization', message: `Use this code to delete ${issued.row.name} (${issued.row.slug}) on STECHAD. Deleting closes it at once for everyone, and its data is erased after ${PURGE_DAYS} days.` });
  } catch (error) {
    console.error('Deletion code email failed:', error.message);
    throw fail("We couldn't send the code. Try again in a minute.", 502, 'EMAIL_UNAVAILABLE');
  }
  return { expires_at: issued.expires_at, email: actor.email };
}

async function remove(actor, organizationId, { confirmation, code } = {}) {
  // Check the phrase first, so a slip doesn't use up one of the code's tries.
  const current = await requireMembership(actor.user_id, organizationId, { deactivated: true });
  if (current.membership_role !== 'owner') throw fail('Only organization owners can do this', 403, 'ORGANIZATION_OWNER_REQUIRED');
  if (current.organization.status !== 'deactivated') throw fail('Deactivate the organization before deleting it', 409, 'ORGANIZATION_NOT_DEACTIVATED');
  confirm(confirmation, phrase('delete', current.organization));
  const since = new Date();
  await payroll().requireEmpty(organizationId);
  await codes().consume({ purpose: DELETION, userId: actor.user_id, organizationId, code });
  const organization = await sequelize.transaction(async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'deactivated') throw fail('Deactivate the organization before deleting it', 409, 'ORGANIZATION_NOT_DEACTIVATED');
    await payroll().requireSettled(organizationId, since, transaction);
    const now = new Date();
    await row.update({ status: 'archived', archived_at: now, archived_by_user_id: actor.user_id, purge_after: new Date(+now + PURGE_DAYS * 86400000) }, { transaction });
    await audit(actor, organizationId, 'organization.deleted', organizationId, { purge_after: row.purge_after }, transaction);
    require('../utils/events').afterCommit(transaction, () => afterChange(row, actor, 'deleted'));
    return row;
  });
  return view(organization);
}

const view = (row) => ({ organization: { organization_id: row.organization_id, name: row.name, slug: row.slug, status: row.status, deactivated_at: row.deactivated_at, purge_after: row.purge_after || null } });

const NOTICES = {
  deactivated: (name, by, owner) => ({ subject: `${name} has been deactivated`, heading: 'Organization deactivated', message: `${by} deactivated ${name} on STECHAD. Nothing has been deleted.`, detail: owner ? 'As an owner you can still reactivate it, export its data or delete it from Organization settings.' : "You can't open it until an owner reactivates it. Your account and other organizations aren't affected." }),
  reactivated: (name, by) => ({ subject: `${name} is active again`, heading: 'Organization reactivated', message: `${by} reactivated ${name} on STECHAD.`, detail: 'You can sign in and use it again as before.' }),
  deleted: (name, by, owner, organization) => ({ subject: `${name} has been deleted`, heading: 'Organization deleted', message: `${by} deleted ${name} on STECHAD.`, detail: `Its data, including anything you shared with it such as your CV, is erased on ${longDate(organization.purge_after)}. Your STECHAD account and other organizations aren't affected.` }),
  restored: (name) => ({ subject: `${name} has been restored`, heading: 'Organization restored', message: `STECHAD support restored ${name}, which had been deleted. Nothing was erased.`, detail: 'It is deactivated: as an owner you can reactivate it from STECHAD when you are ready.' }),
};
const longDate = (value) => new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

// Members whose only tie is the talent pool. They hear about the organization only if it's deleted.
async function talentOnly(organizationId, members) {
  const { Talent, ProductAssignment, Role } = models();
  const candidates = members.filter((member) => member.membership_role === 'member').map((member) => member.user_id);
  if (!candidates.length) return new Set();
  const pooled = (await Talent.findAll({ where: { organization_id: organizationId, user_id: candidates }, attributes: ['user_id'] })).map((row) => row.user_id);
  const assignments = pooled.length ? await ProductAssignment.findAll({ where: { organization_id: organizationId, user_id: pooled, status: 'active' }, attributes: ['user_id', 'role_id'] }) : [];
  const talentRoles = new Set((assignments.length ? await Role.findAll({ where: { role_id: assignments.map((row) => row.role_id), role_key: 'talent' }, attributes: ['role_id'] }) : []).map((role) => role.role_id));
  const staff = new Set(assignments.filter((row) => !talentRoles.has(row.role_id)).map((row) => row.user_id));
  return new Set(pooled.filter((id) => !staff.has(id)));
}

// After the change commits: end members' live connections and email the team.
async function afterChange(organization, actor, change) {
  const { OrganizationMembership, User } = models();
  const members = await OrganizationMembership.findAll({ where: { organization_id: organization.organization_id, status: 'active' }, include: [{ model: User.unscoped(), as: 'user', attributes: ['user_id', 'email', 'first_name'] }] });
  if (change === 'deactivated' || change === 'deleted') for (const member of members) if (change === 'deleted' || member.membership_role !== 'owner') await require('../utils/events').disconnectMembership(member.user_id, organization.organization_id);
  // Talent-pool members hear only about deletion; a restore concerns the owners.
  const pool = change === 'deleted' ? new Set() : await talentOnly(organization.organization_id, members).catch(() => new Set());
  const origin = require('./talentPreview').appOrigin() || '';
  const by = actor ? [actor.first_name, actor.last_name].filter(Boolean).join(' ') || actor.email : 'STECHAD support';
  for (const member of members) {
    if (!member.user || member.user_id === actor?.user_id || pool.has(member.user_id) || (change === 'restored' && member.membership_role !== 'owner')) continue;
    const copy = NOTICES[change](organization.name, by, member.membership_role === 'owner', organization);
    await require('../utils/sendEmail')({
      to: member.user.email, subject: copy.subject,
      htmlFilePath: path.join(__dirname, '..', 'templates', 'organizationStatus.html'),
      replacements: { heading: copy.heading, firstName: escapeHtml(member.user.first_name || 'there'), message: escapeHtml(copy.message), detail: escapeHtml(copy.detail), link: escapeHtml(origin || '/'), organization: escapeHtml(organization.name) },
    }).catch((error) => console.error('Organization status email failed:', error.message));
  }
}

module.exports = { lockOwned, deactivate, reactivate, requestDeletionCode, remove, announce: afterChange, PURGE_DAYS };
