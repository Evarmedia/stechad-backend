const db = require('../../config/database');
const m = require('../../models');
const authorization = require('../platformAuthorization');
const subscriptions = require('./subscriptions');
const d = require('./domain');
const { Op } = require('sequelize');
async function mutate(req, permission, work) {
  return db.transaction(async transaction => {
    await authorization.serialize(transaction);
    await authorization.requireAccess(req, permission, transaction);
    await require('../platformMfa').requireAssurance(req, transaction);
    const reason = authorization.reason(req.body.reason);
    return work(transaction, reason);
  });
}
async function publish(req) {
  require('../productAccess').productKey(req.params.productKey, true);
  const { reason: ignored, ...input } = req.body;
  const values = d.planValues(input);
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const latest = await m.BillingPlan.max('version', { where: { product_key: req.params.productKey, plan_key: values.plan_key }, transaction });
    if (values.version !== (latest || 0) + 1) throw d.fail(409, 'BILLING_PLAN_VERSION_CONFLICT');
    const plan = await m.BillingPlan.create({ ...values, product_key: req.params.productKey }, { transaction });
    await authorization.audit(req.identity, 'platform.billing.plan_published', 'BillingPlan', plan.plan_id, { product_key: plan.product_key, plan_key: plan.plan_key, version: plan.version, reason }, transaction);
    return { plan: subscriptions.planView(plan) };
  });
}
async function availability(req) {
  require('../productAccess').uuid(req.params.planId);
  if (typeof req.body.available !== 'boolean') throw d.fail(400, 'BILLING_VALUE_INVALID');
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const plan = await m.BillingPlan.findByPk(req.params.planId, { transaction });
    if (!plan || plan.visibility !== 'public') throw d.fail(404, 'BILLING_PLAN_UNAVAILABLE');
    if (plan.plan_key === 'free' && !req.body.available && !await m.BillingPlan.count({ where: { product_key: plan.product_key, plan_key: 'free', available: true, plan_id: { [require('sequelize').Op.ne]: plan.plan_id } }, transaction })) throw d.fail(409, 'BILLING_FREE_PLAN_REQUIRED');
    await plan.update({ available: req.body.available }, { transaction });
    await authorization.audit(req.identity, 'platform.billing.plan_availability', 'BillingPlan', plan.plan_id, { available: plan.available, reason }, transaction);
    return { plan: subscriptions.planView(plan) };
  });
}
// A version is used once a subscription (current or scheduled), an invoice or a history
// entry names it. Used versions keep their terms; the database trigger enforces the same rule.
async function usedPlanIds(planIds, transaction) {
  if (!planIds.length) return new Set();
  const t = (model) => db.getQueryInterface().queryGenerator.quoteTable(model.getTableName());
  const [rows] = await db.query(`SELECT p.plan_id FROM ${t(m.BillingPlan)} p WHERE p.plan_id IN (:ids) AND (
    EXISTS (SELECT 1 FROM ${t(m.BillingSubscription)} s WHERE s.plan_id = p.plan_id OR s.pending_plan_id = p.plan_id)
    OR EXISTS (SELECT 1 FROM ${t(m.BillingInvoice)} i WHERE i.plan_id = p.plan_id)
    OR EXISTS (SELECT 1 FROM ${t(m.BillingHistory)} h WHERE h.details::text LIKE '%' || p.plan_id::text || '%'))`, { replacements: { ids: planIds }, transaction });
  return new Set(rows.map((row) => row.plan_id));
}
async function catalog() {
  const plans = await subscriptions.plans(undefined, true), used = await usedPlanIds(plans.map((plan) => plan.plan_id));
  // How many subscriptions a scheduled plan move will bring to each version.
  const moving = await m.BillingSubscription.findAll({ where: { pending_not_before: { [Op.ne]: null } }, attributes: ['pending_plan_id', [db.fn('COUNT', db.col('subscription_id')), 'count']], group: ['pending_plan_id'], raw: true });
  const counts = new Map(moving.map((row) => [row.pending_plan_id, Number(row.count)]));
  return { plans: plans.map((plan) => ({ ...plan, in_use: used.has(plan.plan_id), moving_here: counts.get(plan.plan_id) || 0 })), features: d.FEATURES };
}
async function editablePlan(planId, transaction) {
  require('../productAccess').uuid(planId);
  const plan = await m.BillingPlan.findByPk(planId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!plan || plan.visibility !== 'public') throw d.fail(404, 'BILLING_PLAN_UNAVAILABLE');
  return { plan, used: (await usedPlanIds([plan.plan_id], transaction)).has(plan.plan_id) };
}
// Any version can be renamed. Price, seats, terms and features change only before first use.
async function edit(req) {
  const { reason: ignored, ...input } = req.body || {};
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const { plan, used } = await editablePlan(req.params.planId, transaction);
    const current = subscriptions.planView(plan);
    const fields = ['name', 'currency', 'base_amount_minor', 'included_seats', 'max_seats', 'seat_amount_minor', 'trial_days', 'grace_days', 'features'];
    const values = d.planValues({ ...Object.fromEntries(fields.map((key) => [key, current[key]])), ...input, plan_key: plan.plan_key, version: plan.version });
    const before = d.planValues({ ...Object.fromEntries(fields.map((key) => [key, current[key]])), plan_key: plan.plan_key, version: plan.version });
    const canonical = (value) => JSON.stringify(value, (key, inner) => inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([x], [y]) => x.localeCompare(y))) : inner);
    const changed = fields.filter((key) => canonical(values[key]) !== canonical(before[key]));
    if (!changed.length) throw d.fail(400, 'BILLING_PLAN_UNCHANGED');
    if (used && changed.some((key) => key !== 'name')) throw d.fail(409, 'BILLING_PLAN_IN_USE', 'This version is in use, so only its name can change. Publish a new version for new terms.');
    await plan.update(Object.fromEntries(changed.map((key) => [key, values[key]])), { transaction });
    await authorization.audit(req.identity, 'platform.billing.plan_edited', 'BillingPlan', plan.plan_id, { plan_key: plan.plan_key, version: plan.version, changed, reason }, transaction);
    return { plan: { ...subscriptions.planView(plan), in_use: used } };
  });
}
const planMoves = require('./planMoves');
const movePreview = (req) => planMoves.preview(req);
const moveSchedule = (req) => planMoves.schedule(req, mutate);
const moveCancel = (req) => planMoves.cancel(req, mutate);
async function remove(req) {
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const { plan, used } = await editablePlan(req.params.planId, transaction);
    if (used) throw d.fail(409, 'BILLING_PLAN_IN_USE', 'This version is in use, so it can only be retired.');
    if (plan.plan_key === 'free' && plan.available && !await m.BillingPlan.count({ where: { product_key: plan.product_key, plan_key: 'free', available: true, plan_id: { [Op.ne]: plan.plan_id } }, transaction })) throw d.fail(409, 'BILLING_FREE_PLAN_REQUIRED', 'Keep at least one available version of the free plan.');
    const snapshot = subscriptions.planView(plan);
    await plan.destroy({ transaction });
    await authorization.audit(req.identity, 'platform.billing.plan_deleted', 'BillingPlan', plan.plan_id, { plan_key: plan.plan_key, version: plan.version, plan: snapshot, reason }, transaction);
    return { deleted: plan.plan_id };
  });
}
// Disabling a processor stops new checkouts and automatic charges only;
// payments already in flight still settle through verify and webhooks.
async function provider(req) {
  const providers = require('./providers');
  providers.get(req.params.providerKey);
  if (typeof req.body.enabled !== 'boolean') throw d.fail(400, 'BILLING_VALUE_INVALID');
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const [row] = await m.BillingPaymentProvider.findOrCreate({ where: { provider_key: req.params.providerKey }, defaults: { enabled: false }, transaction, lock: transaction.LOCK.UPDATE });
    await row.update({ enabled: req.body.enabled, updated_by_user_id: req.identity.user_id }, { transaction });
    await authorization.audit(req.identity, 'platform.billing.provider_updated', 'BillingPaymentProvider', null, { provider_key: row.provider_key, enabled: row.enabled, reason }, transaction);
    return { provider: (await providers.platformCatalog({ transaction })).find((entry) => entry.provider_key === row.provider_key) };
  });
}
async function status(req) {
  require('../productAccess').productKey(req.params.productKey, true);
  if (!['active', 'suspended'].includes(req.body.status)) throw d.fail(400, 'BILLING_VALUE_INVALID');
  return mutate(req, 'platform.billing.provision', async (transaction, reason) => {
    await require('../productAccess').lockOrganization(req.params.organizationId, transaction);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: req.params.organizationId, product_key: req.params.productKey }, transaction });
    if (!row) throw d.fail(404, 'SUBSCRIPTION_REQUIRED');
    const status = req.body.status === 'suspended' ? 'suspended' : row.trial_end ? 'trialing' : 'active';
    await row.update({ status }, { transaction });
    // Platform operators need no tenant persona; retain their global identity in
    // metadata and the platform audit instead of the HR actor foreign key.
    await subscriptions.history(row, 'platform.status_changed', { status, reason, platform_actor_user_id: req.identity.user_id }, null, transaction);
    await authorization.audit(req.identity, 'platform.billing.subscription_status', 'BillingSubscription', row.subscription_id, { organization_id: row.organization_id, status, reason }, transaction);
    if (status === 'suspended') {
      const assignments = await m.ProductAssignment.findAll({ where: { organization_id: row.organization_id, product_key: row.product_key, status: 'active' }, transaction });
      transaction.afterCommit(() => { for (const member of assignments) require('../../utils/events').disconnectMembership(member.user_id, row.organization_id); });
    }
    return { subscription_id: row.subscription_id, status };
  });
}
// Platform operators grant or end Preserved legacy HR. Granting takes effect now:
// unlimited seats, a fresh period, and unpaid first-term and renewal invoices voided
// (usage already incurred stays payable). Ending schedules the free plan for the end
// of the current period, the same as a customer's own downgrade.
async function legacy(req) {
  require('../productAccess').productKey(req.params.productKey, true);
  if (typeof req.body.enabled !== 'boolean') throw d.fail(400, 'BILLING_VALUE_INVALID');
  return mutate(req, 'platform.billing.provision', async (transaction, reason) => {
    await require('../productAccess').lockOrganization(req.params.organizationId, transaction);
    const row = await m.BillingSubscription.findOne({ where: { organization_id: req.params.organizationId, product_key: req.params.productKey }, transaction });
    if (!row) throw d.fail(404, 'SUBSCRIPTION_REQUIRED');
    const onLegacy = row.plan_id === d.LEGACY_PLAN_ID;
    if (onLegacy === req.body.enabled) throw d.fail(409, 'BILLING_LEGACY_UNCHANGED', onLegacy ? 'The organization is already on Preserved legacy HR' : 'The organization is not on Preserved legacy HR');
    const audit = (action, details) => Promise.all([
      subscriptions.history(row, action, { ...details, reason, platform_actor_user_id: req.identity.user_id }, null, transaction),
      authorization.audit(req.identity, `platform.billing.${action.replace('platform.', '')}`, 'BillingSubscription', row.subscription_id, { organization_id: row.organization_id, ...details, reason }, transaction),
    ]);
    if (req.body.enabled) {
      const open = await m.BillingInvoice.findAll({ where: { subscription_id: row.subscription_id, status: 'open', purpose: { [Op.in]: ['initial', 'renewal'] } }, transaction });
      if (open.length && await m.BillingPayment.count({ where: { invoice_id: { [Op.in]: open.map(invoice => invoice.invoice_id) }, status: { [Op.in]: ['initializing', 'pending', 'unknown'] } }, transaction })) throw d.fail(409, 'BILLING_PAYMENT_PENDING', 'A payment is in progress for this organization; wait for it to finish or expire');
      for (const invoice of open) await invoice.update({ status: 'void' }, { transaction });
      const now = new Date();
      await row.update({ plan_id: d.LEGACY_PLAN_ID, seat_quantity: null, status: row.status === 'suspended' ? 'suspended' : 'active', period_start: now, period_end: d.monthAfter(now), trial_end: null, pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, renewal_consent_revision: row.renewal_consent_revision + 1, revision: row.revision + 1 }, { transaction });
      await audit('platform.legacy_granted', { voided_invoice_ids: open.map(invoice => invoice.invoice_id) });
      return { subscription_id: row.subscription_id, legacy: true, effective_at: now };
    }
    const free = await subscriptions.freePlan(req.params.productKey, transaction);
    if (!free) throw d.fail(409, 'BILLING_FREE_PLAN_REQUIRED');
    const seats = free.max_seats ?? free.included_seats, used = await subscriptions.seatCount(row.organization_id, req.params.productKey, transaction);
    if (used > seats) throw d.fail(409, 'SUBSCRIPTION_SEAT_LIMIT', `${used} people use HR in this organization; ${free.name} allows ${seats}. Ask them to reduce HR seats or buy a plan first.`);
    await row.update({ pending_plan_id: free.plan_id, pending_seat_quantity: seats, pending_not_before: null, cancel_at_period_end: false, revision: row.revision + 1 }, { transaction });
    await audit('platform.legacy_ended', { plan_id: free.plan_id, seats, effective_at: row.period_end });
    return { subscription_id: row.subscription_id, legacy: false, effective_at: row.period_end };
  });
}
module.exports = { provider, publish, availability, edit, remove, catalog, movePreview, moveSchedule, moveCancel, status, legacy };
