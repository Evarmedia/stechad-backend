const m = require('../../models');
const d = require('./domain');
const subscriptions = require('./subscriptions');
function periodFor(subscription, now = new Date()) {
  let start = new Date(subscription.period_start), end = new Date(subscription.period_end);
  if (subscription.status !== 'trialing' && !subscription.cancel_at_period_end) {
    while (+end <= +now) { start = end; end = d.monthAfter(end); }
  }
  return { start, end };
}
async function counts(subscription, period, transaction) {
  const rows = await m.BillingUsageEvent.findAll({ where: { organization_id: subscription.organization_id, product_key: subscription.product_key, subscription_id: subscription.subscription_id, period_start: period.start }, attributes: ['feature_key', 'quantity'], transaction });
  return Object.fromEntries(Object.keys(d.METERS).map(key => [key, rows.filter(row => row.feature_key === key).reduce((sum, row) => sum + row.quantity, 0)]));
}
async function usageView(subscription, transaction) {
  const period = periodFor(subscription);
  const quantities = await counts(subscription, period, transaction);
  // Payroll isn't announced while the platform has it switched off.
  if (!quantities['hr.payroll'] && !await require('../payroll/access').platformEnabled(transaction)) delete quantities['hr.payroll'];
  return { period_start: period.start, period_end: period.end, quantities };
}
// The most a period may use under the plan's own terms; null when the plan sets no limit
// (including versions published before the feature existed, which carry no entry for it).
function planLimit(current, feature) {
  const entitlement = current.effectivePlan.features[feature];
  if (!entitlement) return null;
  let limit = entitlement.hard_limit;
  if (current.subscription.status === 'trialing' || !d.paidPlan(current.effectivePlan) || !entitlement.unit_amount_minor) {
    if (entitlement.included_units !== null) limit = limit === null ? entitlement.included_units : Math.min(limit, entitlement.included_units);
  }
  return limit;
}
// `limit` replaces the plan's own limit when the feature's policy decides it elsewhere (AI caps).
async function record({ organizationId, feature, resourceId, transaction, limit: override }) {
  if (!subscriptions.enabled()) return;
  if (!transaction || !d.METERS[feature]) throw new Error('Usage writes require a supported product meter and the resource transaction');
  // Called before the resource transaction commits. Its caller holds organization
  // first, so assignment, renewal, quota and membership writes serialize together.
  const current = await subscriptions.requireAccess(organizationId, 'hr', { transaction, feature });
  const period = periodFor(current.subscription);
  if (await m.BillingUsageEvent.findOne({ where: { organization_id: organizationId, product_key: 'hr', feature_key: feature, resource_id: resourceId }, transaction })) return;
  const used = (await counts(current.subscription, period, transaction))[feature];
  const limit = override !== undefined ? override : planLimit(current, feature);
  if (limit !== null && used + 1 > limit) throw d.fail(409, 'SUBSCRIPTION_USAGE_LIMIT', 'The plan’s usage allowance for this billing period is exhausted');
  await m.BillingUsageEvent.create({ organization_id: organizationId, product_key: 'hr', subscription_id: current.subscription.subscription_id, feature_key: feature, resource_id: resourceId, quantity: 1, period_start: period.start, period_end: period.end }, { transaction });
}
// Usage is append-only: a unit that was not used after all is taken back by an opposite entry, `entryId`, in the
// period it was counted in. Not once that period is over, because it is on an invoice by then. The caller holds the organization.
async function giveBack({ organizationId, feature, resourceId, entryId, transaction }) {
  const counted = await m.BillingUsageEvent.findOne({ where: { organization_id: organizationId, product_key: 'hr', feature_key: feature, resource_id: resourceId }, transaction });
  const subscription = counted && await m.BillingSubscription.findByPk(counted.subscription_id, { transaction });
  const period = subscription && periodFor(subscription);
  if (!period || +counted.period_start !== +period.start || +period.end <= Date.now()) return false;
  const { product_key, subscription_id, period_start, period_end } = counted;
  await m.BillingUsageEvent.create({ organization_id: organizationId, product_key, subscription_id, feature_key: feature, resource_id: entryId, quantity: -counted.quantity, period_start, period_end }, { transaction });
  return true;
}
const lineOf = (feature, included) => (feature === 'hr.payroll' ? `People paid through Payroll${included ? `, after the first ${included}` : ''}` : `${d.METERS[feature]} created above included units`);
async function overageLines(subscription, plan, transaction) {
  if (!d.paidPlan(plan) || subscription.status === 'trialing') return [];
  const quantities = await counts(subscription, { start: subscription.period_start }, transaction);
  const result = [];
  for (const [feature, used] of Object.entries(quantities)) {
    const entitlement = plan.features[feature];
    if (!entitlement?.unit_amount_minor || entitlement.included_units === null) continue;
    const quantity = Math.max(0, used - entitlement.included_units);
    if (quantity) result.push({ kind: 'usage', feature_key: feature, description: lineOf(feature, entitlement.included_units), quantity, unit_amount_minor: entitlement.unit_amount_minor, amount_minor: d.integer(quantity * entitlement.unit_amount_minor, 'usage total'), usage_period_start: subscription.period_start, usage_period_end: subscription.period_end });
  }
  return result;
}
const { TABLE_FEATURES } = require('../../modules/hr/features');
async function requireModel(model, organizationId, transaction) {
  const feature = TABLE_FEATURES[model.tableName];
  if (feature) await subscriptions.requireAccess(organizationId, 'hr', { feature, transaction });
}
module.exports = { periodFor, counts, usageView, planLimit, record, giveBack, overageLines, requireModel, TABLE_FEATURES };
