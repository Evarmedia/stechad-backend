const db = require('../../config/database');
const m = require('../../models');
const authorization = require('../platformAuthorization');
const subscriptions = require('./subscriptions');
const d = require('./domain');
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
module.exports = { provider, publish, availability, status };
