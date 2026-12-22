// Accounts to watch, at the top of the platform Organizations page: fixed rules, no AI. Read-only.
// Churn risk: a trial ending within 7 days, a payment past due or a suspended subscription, or no one in
// the organization signed in for 14 days. Upsell: seats or a metered plan limit at 80% or more, or the AI
// allowance used up. Every signal carries its reason.
const { Op, fn, col } = require('sequelize');
const DAY = 86400000;
const TRIAL_DAYS = 7, QUIET_DAYS = 14, NEAR_LIMIT = 0.8;
const METER_NAMES = { 'hr.projects': 'Projects', 'hr.recruitment': 'Job posts' };
const days = (count) => `${count} day${count === 1 ? '' : 's'}`;

// The reasons for one organization. lastActive: the latest sign-in or session refresh of any active member (null if none).
// usage: [{ feature: 'seats' | 'hr.ai' | meter key, used, limit }] with limit null for no limit.
function signalsFor({ createdAt, subscription, lastActive, usage = [] }, now = new Date()) {
  const churn = [], upsell = [];
  if (subscription?.status === 'trialing' && subscription.trial_end) {
    const left = Math.ceil((+new Date(subscription.trial_end) - +now) / DAY);
    if (left > 0 && left <= TRIAL_DAYS) churn.push(`Trial ends in ${days(left)}`);
  }
  if (subscription?.status === 'past_due') churn.push('Payment is past due');
  if (subscription?.status === 'suspended') churn.push('Subscription is suspended');
  const since = lastActive || createdAt; // a new organization gets 14 days before it counts as quiet
  const quiet = Math.floor((+now - +new Date(since)) / DAY);
  if (quiet >= QUIET_DAYS) churn.push(lastActive ? `No one has signed in for ${days(quiet)}` : `No one has signed in since it was created ${days(quiet)} ago`);
  for (const { feature, used, limit } of usage) {
    if (!limit) continue;
    if (feature === 'hr.ai') { if (used >= limit) upsell.push(`AI requests used up: ${used} of ${limit} this period`); continue; }
    if (used / limit >= NEAR_LIMIT) upsell.push(feature === 'seats' ? `Seats: ${used} of ${limit} in use` : `${METER_NAMES[feature] || feature}: ${used} of ${limit} this period`);
  }
  return { churn, upsell };
}

// Usage against the plan for one organization; [] when it has no usable HR subscription.
async function usageFor(organizationId, subscription, aiSettings) {
  const billing = require('./billing/subscriptions'), meters = require('./billing/usage');
  const current = await billing.context(organizationId, 'hr').catch(() => null);
  if (!current?.state.allowed) return [];
  const counts = await meters.counts(subscription, meters.periodFor(subscription));
  const seatLimit = subscription.seat_quantity ?? current.effectivePlan.max_seats ?? null;
  return [
    { feature: 'seats', used: await billing.seatCount(organizationId), limit: seatLimit },
    ...Object.keys(METER_NAMES).map((feature) => ({ feature, used: counts[feature] || 0, limit: meters.planLimit(current, feature) })),
    ...(require('./billing/domain').featureEnabled(current.effectivePlan, 'hr.ai') ? [{ feature: 'hr.ai', used: counts['hr.ai'] || 0, limit: require('./ai').capFor(current, aiSettings).limit }] : []),
  ];
}

// shortcut: one billing context per active organization, fine for hundreds; precompute in a job if it reaches thousands.
async function accountsToWatch(now = new Date()) {
  const m = require('../models');
  const organizations = await m.Organization.findAll({ where: { status: 'active' }, attributes: ['organization_id', 'name', 'slug', 'created_at'], order: [['name', 'ASC']] });
  const ids = organizations.map((row) => row.organization_id);
  const [subscriptions, memberships] = await Promise.all([
    m.BillingSubscription.findAll({ where: { organization_id: ids, product_key: 'hr' } }),
    m.OrganizationMembership.findAll({ where: { organization_id: ids, status: 'active' }, attributes: ['organization_id', 'user_id'], raw: true }),
  ]);
  const seen = new Map((await m.AuthSession.findAll({ where: { user_id: [...new Set(memberships.map((row) => row.user_id))] }, attributes: ['user_id', [fn('MAX', fn('GREATEST', col('last_seen_at'), col('created_at'))), 'last']], group: ['user_id'], raw: true })).map((row) => [row.user_id, row.last]));
  const lastActive = new Map();
  for (const { organization_id, user_id } of memberships) {
    const last = seen.get(user_id);
    if (last && (!lastActive.has(organization_id) || +new Date(last) > +lastActive.get(organization_id))) lastActive.set(organization_id, new Date(last));
  }
  const billingOn = require('./billing/subscriptions').enabled();
  const aiSettings = await require('./ai/settings').load();
  const result = { churn: [], upsell: [], checked_at: now };
  for (const organization of organizations) {
    const subscription = billingOn ? subscriptions.find((row) => row.organization_id === organization.organization_id) : null;
    const usage = subscription ? await usageFor(organization.organization_id, subscription, aiSettings) : [];
    const signals = signalsFor({ createdAt: organization.created_at, subscription, lastActive: lastActive.get(organization.organization_id) || null, usage }, now);
    const base = { organization_id: organization.organization_id, name: organization.name, slug: organization.slug };
    if (signals.churn.length) result.churn.push({ ...base, reasons: signals.churn });
    if (signals.upsell.length) result.upsell.push({ ...base, reasons: signals.upsell });
  }
  return result;
}
module.exports = { signalsFor, accountsToWatch, TRIAL_DAYS, QUIET_DAYS, NEAR_LIMIT };
