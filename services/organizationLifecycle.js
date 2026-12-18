// Owners deactivate and reactivate their organization from the danger zone.
//
// Deactivating deletes nothing. Members lose access (owners keep a view with Reactivate, export and
// delete), the talent page and pending invitations stop working, auto-renewal is turned off and
// stored card authorizations are removed. No refund is made. Every member is emailed.
//
// Reactivating continues the plan when its paid period is still running. Otherwise HR moves to HR
// Free when the team fits it; if not, billing asks an owner to pay before members regain access.
const path = require('node:path');
const sequelize = require('../config/database');
const { fail, requireMembership, audit } = require('./organizationMembership');
const escapeHtml = require('../utils/escapeHtml');

const models = () => require('../models');
const phrase = (verb, organization) => `${verb} ${organization.slug}`;
// The typed confirmation, GitHub style: the action and the organization code, case and spacing forgiven.
function confirm(input, expected) {
  const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (normalize(input) !== normalize(expected)) throw fail(`Type "${expected}" to confirm`, 400, 'CONFIRMATION_MISMATCH');
}

async function lockOwned(actor, organizationId, transaction) {
  const organization = await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  if (organization?.status === 'suspended') throw fail('This organization is suspended by STECHAD. Contact support.', 409, 'ORGANIZATION_SUSPENDED');
  const membership = await requireMembership(actor.user_id, organizationId, { transaction, deactivated: true });
  if (membership.membership_role !== 'owner') throw fail('Only organization owners can do this', 403, 'ORGANIZATION_OWNER_REQUIRED');
  return organization;
}

async function deactivate(actor, organizationId, { confirmation } = {}) {
  const { BillingSubscription, BillingPaymentMethod } = models();
  const billing = require('./billing/subscriptions');
  const organization = await sequelize.transaction(async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'active') throw fail('This organization is already deactivated', 409, 'ORGANIZATION_NOT_ACTIVE');
    confirm(confirmation, phrase('deactivate', row));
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
  const { BillingSubscription } = models();
  const billing = require('./billing/subscriptions');
  const d = require('./billing/domain');
  const outcome = await sequelize.transaction(async (transaction) => {
    const row = await lockOwned(actor, organizationId, transaction);
    if (row.status !== 'deactivated') throw fail('This organization is already active', 409, 'ORGANIZATION_NOT_DEACTIVATED');
    await row.update({ status: 'active', deactivated_at: null, deactivated_by_user_id: null }, { transaction });
    // A paid HR plan whose period ended while deactivated moves to HR Free when the team fits it.
    let plan = 'continues';
    const subscription = await BillingSubscription.findOne({ where: { organization_id: organizationId, product_key: 'hr' }, transaction });
    if (subscription && +new Date(subscription.period_end) <= Date.now() && ['active', 'past_due'].includes(subscription.status)) {
      const current = await models().BillingPlan.findByPk(subscription.plan_id, { transaction });
      const free = d.paidPlan(current) && await billing.freePlan('hr', transaction);
      if (free && await billing.seatCount(organizationId, 'hr', transaction) <= (free.max_seats ?? free.included_seats)) {
        const now = new Date();
        await subscription.update({ plan_id: free.plan_id, seat_quantity: free.max_seats ?? free.included_seats, status: 'active', period_start: now, period_end: d.monthAfter(now), pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, revision: subscription.revision + 1 }, { transaction });
        await billing.history(subscription, 'reactivation.moved_to_free', { previous_plan_id: current.plan_id }, actor, transaction);
        plan = 'moved_to_free';
      } else if (d.paidPlan(current)) plan = 'payment_required';
    }
    await audit(actor, organizationId, 'organization.reactivated', organizationId, { plan }, transaction);
    require('../utils/events').afterCommit(transaction, () => afterChange(row, actor, 'reactivated'));
    return { row, plan };
  });
  // Ended periods and trials are settled now rather than at the next billing run.
  await require('./billing/renewals').advanceOrganization(organizationId).catch((error) => console.error('Reactivation billing check failed:', error.message));
  return { ...view(outcome.row), plan: outcome.plan };
}

const view = (row) => ({ organization: { organization_id: row.organization_id, name: row.name, slug: row.slug, status: row.status, deactivated_at: row.deactivated_at } });

// After the change commits: end members' live connections and email every member.
async function afterChange(organization, actor, change) {
  const { OrganizationMembership, User } = models();
  const members = await OrganizationMembership.findAll({ where: { organization_id: organization.organization_id, status: 'active' }, include: [{ model: User.unscoped(), as: 'user', attributes: ['user_id', 'email', 'first_name'] }] });
  if (change === 'deactivated') for (const member of members) if (member.membership_role !== 'owner') await require('../utils/events').disconnectMembership(member.user_id, organization.organization_id);
  const origin = require('./talentPreview').appOrigin() || '';
  const by = [actor.first_name, actor.last_name].filter(Boolean).join(' ') || actor.email;
  for (const member of members) {
    if (!member.user || member.user_id === actor.user_id) continue;
    const owner = member.membership_role === 'owner';
    const copy = change === 'deactivated'
      ? { subject: `${organization.name} has been deactivated`, heading: 'Organization deactivated', message: `${by} deactivated ${organization.name} on STECHAD. Nothing has been deleted.`, detail: owner ? 'As an owner you can still reactivate it, export its data or delete it from Organization settings.' : "You can't open it until an owner reactivates it. Your account and other organizations aren't affected." }
      : { subject: `${organization.name} is active again`, heading: 'Organization reactivated', message: `${by} reactivated ${organization.name} on STECHAD.`, detail: 'You can sign in and use it again as before.' };
    await require('../utils/sendEmail')({
      to: member.user.email, subject: copy.subject,
      htmlFilePath: path.join(__dirname, '..', 'templates', 'organizationStatus.html'),
      replacements: { heading: copy.heading, firstName: escapeHtml(member.user.first_name || 'there'), message: escapeHtml(copy.message), detail: escapeHtml(copy.detail), link: escapeHtml(origin || '/'), organization: escapeHtml(organization.name) },
    }).catch((error) => console.error('Organization status email failed:', error.message));
  }
}

module.exports = { deactivate, reactivate, confirm, phrase };
