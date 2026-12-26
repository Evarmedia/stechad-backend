const { Op } = require('sequelize');
const db = require('../../config/database');
const m = require('../../models');
const d = require('./domain');
const product = () => require('../productAccess');
const enabled = () => process.env.BILLING_ENFORCED === 'true';
const planView = row => { const value = row.get ? row.get({ plain: true }) : row; return { ...value, base_amount_minor: d.amount(value.base_amount_minor), seat_amount_minor: d.amount(value.seat_amount_minor) }; };
const invoiceView = row => { const value = row.get ? row.get({ plain: true }) : row; return { ...value, amount_minor: d.amount(value.amount_minor) }; };
async function history(subscription, action, details, actor, transaction) {
  await m.BillingHistory.create({ organization_id: subscription.organization_id, product_key: subscription.product_key, subscription_id: subscription.subscription_id, action, details }, { transaction });
  await m.AuditLog.create({ organization_id: subscription.organization_id, actor_user_id: actor?.user_id || null, actor_name: actor?.email || null, action: `billing.${action}`, target_type: 'ProductSubscription', target_id: subscription.subscription_id, changes: { product_key: subscription.product_key, ...details } }, { transaction });
}
// The newest public HR Free version: where ended trials and ended legacy terms land.
async function freePlan(productKey = 'hr', transaction) {
  return m.BillingPlan.findOne({ where: { product_key: productKey, plan_key: 'free', visibility: 'public', available: true }, order: [['version', 'DESC']], transaction });
}
async function trialFallback(subscription, transaction) {
  if (subscription.status !== 'trialing' || !subscription.trial_end || +new Date(subscription.trial_end) > Date.now()) return null;
  return freeFits(subscription.organization_id, subscription.product_key, transaction);
}
// Put a subscription on HR Free for a fresh month, clearing scheduled changes. `details` go to history.
async function moveToFree(subscription, free, action, details, actor, transaction) {
  const now = new Date(), seats = free.max_seats ?? free.included_seats;
  await subscription.update({ plan_id: free.plan_id, seat_quantity: seats, status: 'active', grace_waived: false, period_start: now, period_end: d.monthAfter(now), trial_end: null, pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, revision: subscription.revision + 1 }, { transaction });
  await history(subscription, action, { moved_to_plan_id: free.plan_id, seats, ...details }, actor, transaction);
}
// Whether everyone using the product fits HR Free; returns the free plan when they do.
async function freeFits(organizationId, key, transaction) {
  const free = await freePlan(key, transaction);
  return free && await seatCount(organizationId, key, transaction) <= (free.max_seats ?? free.included_seats) ? free : null;
}
// A person gets one free trial across every organization, as well as one per organization.
async function trialUsedBy(actor, transaction) {
  return Boolean(actor?.user_id) && await m.AuditLog.count({ where: { actor_user_id: actor.user_id, action: 'billing.trial.started' }, transaction }) > 0;
}
async function plans(transaction, internal = false) {
  const rows = await m.BillingPlan.findAll({ where: internal ? {} : { available: true, visibility: 'public' }, order: [['plan_key', 'ASC'], ['version', 'DESC']], transaction });
  const latest = new Map();
  for (const row of rows) if (internal || !latest.has(`${row.product_key}:${row.plan_key}`)) latest.set(internal ? row.plan_id : `${row.product_key}:${row.plan_key}`, planView(row));
  if (internal || await require('../payroll/access').platformEnabled(transaction)) return [...latest.values()];
  // Payroll isn't announced while the platform has it switched off.
  return [...latest.values()].map(plan => ({ ...plan, features: Object.fromEntries(Object.entries(plan.features).filter(([key]) => key !== 'hr.payroll')) }));
}
async function publicPlan(planId, transaction) {
  product().uuid(planId);
  const plan = await m.BillingPlan.findOne({ where: { plan_id: planId, product_key: 'hr', available: true, visibility: 'public' }, transaction });
  if (!plan) throw d.fail(404, 'BILLING_PLAN_UNAVAILABLE');
  return plan;
}
async function ensureSubscription(activation, transaction) {
  let subscription = await m.BillingSubscription.findOne({ where: { organization_id: activation.organization_id, product_key: activation.product_key }, transaction });
  if (subscription) return subscription;
  const plan = await m.BillingPlan.findOne({ where: { product_key: activation.product_key, plan_key: 'free', available: true, visibility: 'public' }, order: [['version', 'DESC']], transaction });
  if (!plan || d.paidPlan(plan)) throw d.fail(409, 'BILLING_FREE_PLAN_UNAVAILABLE');
  const now = new Date();
  subscription = await m.BillingSubscription.create({ organization_id: activation.organization_id, product_key: activation.product_key, activation_id: activation.activation_id, plan_id: plan.plan_id, seat_quantity: d.seatsFor(plan), status: 'active', period_start: now, period_end: d.monthAfter(now) }, { transaction });
  await history(subscription, 'subscription.created', { plan_id: plan.plan_id, source: 'free_activation' }, null, transaction);
  return subscription;
}
async function context(organizationId, key = 'hr', transaction) {
  const subscription = await m.BillingSubscription.findOne({ where: { organization_id: organizationId, product_key: key }, transaction });
  const plan = subscription && await m.BillingPlan.findByPk(subscription.plan_id, { transaction });
  if (!subscription || !plan) throw d.fail(403, 'SUBSCRIPTION_REQUIRED');
  const pending = subscription.pending_plan_id && await m.BillingPlan.findByPk(subscription.pending_plan_id, { transaction });
  // A scheduled free downgrade becomes effective on time even without a timer.
  const freeDue = pending && d.pendingDueAt(subscription) && !d.paidPlan(pending) && +new Date(subscription.period_end) <= Date.now() && !subscription.cancel_at_period_end && subscription.status !== 'suspended';
  // An ended trial falls back to HR Free when everyone using HR fits, even before the runner records it.
  const fallback = await trialFallback(subscription, transaction);
  const effectivePlan = fallback || (freeDue ? pending : plan);
  const state = fallback || freeDue ? { allowed: true, status: 'active' } : d.accessState(subscription, plan);
  return { subscription, plan, pending, effectivePlan, state };
}
// The HR features this organization's plan includes now; every feature when billing is off.
async function enabledFeatures(organizationId, transaction) {
  if (!enabled()) return [...d.FEATURES];
  const current = await context(organizationId, 'hr', transaction).catch(() => null);
  if (!current?.state.allowed) return [];
  return d.FEATURES.filter((key) => d.featureEnabled(current.effectivePlan, key));
}
async function requireAccess(organizationId, key = 'hr', { transaction, feature } = {}) {
  if (!enabled()) return null;
  const current = await context(organizationId, key, transaction);
  if (!current.state.allowed) throw d.fail(403, 'SUBSCRIPTION_UNAVAILABLE', 'Product subscription is unavailable; manage billing to restore access');
  if (feature && !d.featureEnabled(current.effectivePlan, feature)) throw d.fail(403, 'FEATURE_NOT_ENTITLED', 'This feature is not included in the product plan');
  return current;
}
// Talent (the system talent role) never use seats: seats count the people who work in HR.
async function talentRoleIds(organizationId, transaction) {
  return (await m.Role.findAll({ where: { organization_id: organizationId, product_key: 'hr', role_key: 'talent', is_system: true }, attributes: ['role_id'], transaction })).map(row => row.role_id);
}
async function seatCount(organizationId, key = 'hr', transaction) {
  const memberships = await m.OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active' }, attributes: ['membership_id'], transaction });
  if (!memberships.length) return 0;
  const talent = key === 'hr' ? await talentRoleIds(organizationId, transaction) : [];
  return m.ProductAssignment.count({ where: { organization_id: organizationId, product_key: key, status: 'active', membership_id: { [Op.in]: memberships.map(row => row.membership_id) }, ...(talent.length ? { role_id: { [Op.notIn]: talent } } : {}) }, transaction });
}
// Seat capacity is the smallest of: the plan's seats, a scheduled reduction, and a
// first-term checkout whose payment is in progress (it may settle at its seat count).
// A checkout whose payment failed, expired or never started holds no seats.
async function seatLimit(organizationId, current, transaction) {
  const row = current.subscription, limits = [];
  if (row.seat_quantity !== null) limits.push({ seats: row.seat_quantity, message: seats => `All ${seats} seats on your plan are in use. Add seats or remove someone first.` });
  if (row.pending_plan_id && row.pending_seat_quantity !== null) limits.push({ seats: row.pending_seat_quantity, message: seats => `Your plan changes to ${seats} seats on ${d.pendingEffectiveAt(row).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}, and every assignment must fit it.` });
  const checkout = await m.BillingInvoice.findOne({ where: { organization_id: organizationId, subscription_id: row.subscription_id, purpose: 'initial', status: 'open' }, transaction });
  if (checkout?.seat_quantity != null && await m.BillingPayment.count({ where: { invoice_id: checkout.invoice_id, status: { [Op.in]: ['initializing', 'pending', 'unknown'] } }, transaction })) limits.push({ seats: checkout.seat_quantity, message: seats => `A payment for a plan with ${seats} seats is in progress. Wait for it to finish, or check its status in Billing.` });
  return limits.reduce((low, entry) => (!low || entry.seats < low.seats ? entry : low), null);
}
// roleId is the role being given; without it the member keeps their current role.
async function assertSeats(organizationId, { transaction, membershipId, roleId, restoring = false } = {}) {
  if (!enabled()) return;
  const current = await requireAccess(organizationId, 'hr', { transaction });
  const existing = membershipId && await m.ProductAssignment.findOne({ where: { organization_id: organizationId, product_key: 'hr', membership_id: membershipId, status: 'active' }, transaction });
  const talent = await talentRoleIds(organizationId, transaction);
  if (talent.includes(roleId ?? existing?.role_id)) return;
  const limit = await seatLimit(organizationId, current, transaction);
  if (!limit) return;
  const count = await seatCount(organizationId, 'hr', transaction);
  const holdsSeat = Boolean(existing) && !talent.includes(existing.role_id);
  const needsSeat = restoring ? Boolean(existing) : !holdsSeat;
  if (count + (needsSeat ? 1 : 0) > limit.seats) throw d.fail(409, 'SUBSCRIPTION_SEAT_LIMIT', limit.message(limit.seats));
}
// The seats chosen for a plan must cover everyone already using HR.
async function assertFits(organizationId, seats, transaction) {
  const used = await seatCount(organizationId, 'hr', transaction);
  if (used > seats) throw d.fail(409, 'SUBSCRIPTION_SEAT_LIMIT', `${used} people use HR now, more than the ${seats} seats chosen. Choose more seats or remove someone from HR first.`);
}
async function assertMembershipRestore(organizationId, membershipId, transaction) {
  if (enabled() && await m.ProductAssignment.findOne({ where: { organization_id: organizationId, membership_id: membershipId, product_key: 'hr', status: 'active' }, transaction })) await assertSeats(organizationId, { membershipId, restoring: true, transaction });
}
async function manager(actor, organizationId, transaction) {
  await product().requireMember(actor.user_id, organizationId, { manage: true, transaction });
}
async function quote(actor, organizationId, input) {
  await manager(actor, organizationId);
  const plan = await publicPlan(input.plan_id), seats = d.seatsFor(plan, input.seats);
  await assertFits(organizationId, seats);
  const subscription = await m.BillingSubscription.findOne({ where: { organization_id: organizationId, product_key: 'hr' } });
  const currentPlan = subscription && await m.BillingPlan.findByPk(subscription.plan_id);
  const atRenewal = subscription && d.paidPlan(currentPlan) && subscription.status !== 'trialing' && d.accessState(subscription, currentPlan).allowed;
  const lines = d.recurringLines(plan, seats);
  // Paying for the plan being trialed keeps the unused trial days: the paid month starts at the trial's end.
  const keeping = subscription?.status === 'trialing' && subscription.plan_id === plan.plan_id && subscription.trial_end && +new Date(subscription.trial_end) > Date.now();
  return { plan: planView(plan), seats, paid_until: keeping ? d.monthAfter(new Date(subscription.trial_end)) : null, currency: plan.currency, amount_minor: d.total(lines), lines, effective_at: atRenewal ? subscription.period_end : null, trial_available: Boolean(d.paidPlan(plan) && plan.trial_days && !subscription?.trial_used && (!currentPlan || !d.paidPlan(currentPlan)) && !await trialUsedBy(actor)) };
}
async function prepare(actor, organizationId, transaction) {
  await product().lockOrganization(organizationId, transaction);
  await manager(actor, organizationId, transaction);
  const activation = await m.OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr' }, transaction });
  if (!activation) {
    await product().activate({ actor, organizationId, transaction });
  } else await ensureSubscription(activation, transaction);
  return context(organizationId, 'hr', transaction);
}
// An invoice's mode is the mode of the payment that settled it (null when free or legacy).
async function settledModes(where) {
  const rows = await m.BillingPayment.findAll({ where: { ...where, status: 'succeeded' }, attributes: ['invoice_id', 'mode'] });
  return new Map(rows.map(row => [row.invoice_id, row.mode]));
}
async function paymentMode(subscription) {
  const latest = await m.BillingInvoice.findOne({ where: { subscription_id: subscription.subscription_id, status: 'paid', purpose: { [Op.ne]: 'usage' } }, attributes: ['invoice_id'], order: [['paid_at', 'DESC'], ['created_at', 'DESC']] });
  return latest ? (await settledModes({ organization_id: subscription.organization_id, invoice_id: latest.invoice_id })).get(latest.invoice_id) || null : null;
}
async function summary(actor, organizationId, { platformRead = false } = {}) {
  product().uuid(organizationId);
  if (!platformRead) { await manager(actor, organizationId); await require('./renewals').advanceOrganization(organizationId); }
  const subscriptions = await m.BillingSubscription.findAll({ where: { organization_id: organizationId }, order: [['product_key', 'ASC']] });
  const data = [];
  for (const row of subscriptions) {
    const current = await context(organizationId, row.product_key);
    data.push({ ...row.get({ plain: true }), payment_method_id: undefined, status: current.state.status, stored_status: row.status, can_access: current.state.allowed, grace_end: current.state.grace_end || null, plan: planView(current.plan), pending_plan: current.pending ? planView(current.pending) : null, pending_effective_at: d.pendingEffectiveAt(row), plan_move: Boolean(row.pending_not_before), seats_used: await seatCount(organizationId, row.product_key), usage: await require('./usage').usageView(row), has_payment_method: Boolean(row.payment_method_id), payment_mode: await paymentMode(row) });
  }
  const account = await m.BillingAccount.findOne({ where: { organization_id: organizationId } });
  const modes = await settledModes({ organization_id: organizationId });
  return { subscriptions: data, plans: await plans(), account: { email: account?.email || actor.email, trial_used: await trialUsedBy(actor) }, providers: await require('./providers').available(), features: d.FEATURES, invoices: (await m.BillingInvoice.findAll({ where: { organization_id: organizationId }, limit: 100, order: [['created_at', 'DESC']] })).map(invoiceView).map(invoice => ({ ...invoice, mode: modes.get(invoice.invoice_id) || null })), history: await m.BillingHistory.findAll({ where: { organization_id: organizationId }, limit: 100, order: [['created_at', 'DESC']] }), payments: (await m.BillingPayment.findAll({ where: { organization_id: organizationId }, attributes: ['payment_id', 'invoice_id', 'provider_key', 'mode', 'reference', 'status', 'automatic', 'created_at'], limit: 100, order: [['created_at', 'DESC']] })).map(row => row.get({ plain: true })) };
}
async function trial(actor, organizationId, input) {
  return db.transaction(async transaction => {
    const current = await prepare(actor, organizationId, transaction), plan = await publicPlan(input.plan_id, transaction);
    if (current.subscription.status === 'suspended') throw d.fail(409, 'SUBSCRIPTION_UNAVAILABLE');
    if (!d.paidPlan(plan) || !plan.trial_days || current.subscription.trial_used || d.paidPlan(current.plan)) throw d.fail(409, 'BILLING_TRIAL_UNAVAILABLE');
    if (await trialUsedBy(actor, transaction)) throw d.fail(409, 'BILLING_TRIAL_UNAVAILABLE', "You've already used a free trial with another organization.");
    await prepareTermsChange(current.subscription, transaction);
    const seats = d.seatsFor(plan, input.seats);
    await assertFits(organizationId, seats, transaction);
    const now = new Date(), end = new Date(+now + plan.trial_days * d.DAY);
    await current.subscription.update({ plan_id: plan.plan_id, seat_quantity: seats, status: 'trialing', trial_used: true, trial_end: end, period_start: now, period_end: end, pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, renewal_consent_revision: current.subscription.renewal_consent_revision + 1, revision: current.subscription.revision + 1 }, { transaction });
    await history(current.subscription, 'trial.started', { plan_id: plan.plan_id, ends_at: end }, actor, transaction);
    return { subscription_id: current.subscription.subscription_id, trial_end: end };
  });
}
async function prepareTermsChange(subscription, transaction) {
  const invoices = await m.BillingInvoice.findAll({ where: { subscription_id: subscription.subscription_id, status: 'open' }, attributes: ['invoice_id'], transaction });
  if (invoices.length && await m.BillingPayment.count({ where: { invoice_id: { [Op.in]: invoices.map(row => row.invoice_id) }, status: { [Op.in]: ['initializing', 'pending', 'unknown'] } }, transaction })) throw d.fail(409, 'BILLING_PAYMENT_PENDING', 'Reconcile the existing payment before changing subscription terms');
  await m.BillingInvoice.update({ status: 'void' }, { where: { subscription_id: subscription.subscription_id, purpose: 'initial', status: 'open' }, transaction });
}
function movePending(current) {
  const day = d.pendingEffectiveAt(current.subscription).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return d.fail(409, 'BILLING_PLAN_MOVE_SCHEDULED', `Your plan moves to ${current.pending?.name || 'a newer version'} on ${day}. Choose another plan or cancel instead.`);
}
async function change(actor, organizationId, input) {
  return db.transaction(async transaction => {
    const current = await prepare(actor, organizationId, transaction), row = current.subscription;
    await prepareTermsChange(row, transaction);
    if (d.paidPlan(current.plan) && !['trialing', 'canceled'].includes(row.status) && +new Date(row.period_end) <= Date.now()) throw d.fail(409, 'BILLING_RENEWAL_PENDING', 'Settle the current renewal before changing its terms');
    if (input.clear === true) {
      if (current.plan.plan_id === d.LEGACY_PLAN_ID && row.pending_plan_id) throw d.fail(409, 'BILLING_LEGACY_ENDING', 'STECHAD support scheduled the end of Preserved legacy HR; contact them to change it');
      if (row.pending_not_before) throw movePending(current);
      await row.update({ pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, revision: row.revision + 1 }, { transaction });
      await history(row, 'change.cleared', {}, actor, transaction); return {};
    }
    const plan = await publicPlan(input.plan_id, transaction), seats = d.seatsFor(plan, input.seats);
    // During a plan move's notice any other plan can be chosen, but not the version being retired.
    if (row.pending_not_before && plan.plan_id === current.plan.plan_id) throw movePending(current);
    await assertFits(organizationId, seats, transaction);
    if (!d.paidPlan(current.plan) || row.status === 'trialing' || !current.state.allowed) {
      if (d.paidPlan(plan)) throw d.fail(409, 'BILLING_CHECKOUT_REQUIRED');
      const now = new Date();
      // Selecting another free version or seat count never resets metered usage.
      const anchor = !d.paidPlan(current.plan) ? { period_start: row.period_start, period_end: row.period_end } : { period_start: now, period_end: d.monthAfter(now) };
      await row.update({ plan_id: plan.plan_id, seat_quantity: seats, status: row.status === 'suspended' ? 'suspended' : 'active', ...anchor, trial_end: null, pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, renewal_consent_revision: row.renewal_consent_revision + 1, revision: row.revision + 1 }, { transaction });
    } else await row.update({ pending_plan_id: plan.plan_id, pending_seat_quantity: seats, pending_not_before: null, cancel_at_period_end: false, revision: row.revision + 1 }, { transaction });
    await history(row, 'change.selected', { plan_id: plan.plan_id, seats, effective_at: row.pending_plan_id ? row.period_end : row.period_start }, actor, transaction);
    return { effective_at: row.pending_plan_id ? row.period_end : row.period_start };
  });
}
async function cancel(actor, organizationId, input) {
  if (typeof input.cancel !== 'boolean') throw d.fail(400, 'BILLING_VALUE_INVALID');
  return db.transaction(async transaction => {
    const current = await prepare(actor, organizationId, transaction), row = current.subscription;
    if (!input.cancel && (row.status === 'canceled' || (row.cancel_at_period_end && +new Date(row.period_end) <= Date.now()))) throw d.fail(409, 'BILLING_CANCELLATION_EFFECTIVE', 'Cancellation has taken effect; select a free plan or start a new paid term');
    await prepareTermsChange(row, transaction);
    // An unpaid renewal must not remain payable alongside final usage charges.
    if (input.cancel && +new Date(row.period_end) <= Date.now()) {
      await m.BillingInvoice.update({ status: 'void' }, { where: { subscription_id: row.subscription_id, purpose: 'renewal', status: 'open' }, transaction });
    }
    // Cancelling keeps a scheduled plan move, so undoing the cancellation cannot skip it.
    await row.update({ cancel_at_period_end: input.cancel, ...(row.pending_not_before ? {} : { pending_plan_id: null, pending_seat_quantity: null }), auto_renew: input.cancel ? false : row.auto_renew, renewal_consent_revision: row.renewal_consent_revision + 1, revision: row.revision + 1 }, { transaction });
    await history(row, input.cancel ? 'cancellation.scheduled' : 'cancellation.cleared', { effective_at: row.period_end }, actor, transaction);
    if (input.cancel) await require('./renewals').advanceLocked(row, transaction);
    return { effective_at: row.period_end };
  });
}
async function renewalPreference(actor, organizationId, input) {
  if (typeof input.auto_renew !== 'boolean') throw d.fail(400, 'BILLING_VALUE_INVALID');
  return db.transaction(async transaction => {
    const current = await prepare(actor, organizationId, transaction), row = current.subscription;
    if (input.auto_renew && (!row.payment_method_id || row.cancel_at_period_end)) throw d.fail(409, 'BILLING_REUSABLE_METHOD_REQUIRED');
    if (input.auto_renew) require('./providers').encryptionKey();
    await row.update({ auto_renew: input.auto_renew, renewal_consent_revision: row.renewal_consent_revision + 1 }, { transaction }); await history(row, 'renewal.preference', { auto_renew: input.auto_renew }, actor, transaction); return {};
  });
}
module.exports = { enabledFeatures, trialUsedBy, freePlan, freeFits, moveToFree, trialFallback, assertFits, enabled, planView, invoiceView, history, plans, publicPlan, ensureSubscription, context, requireAccess, seatCount, assertSeats, assertMembershipRestore, manager, prepare, quote, summary, trial, change, cancel, renewalPreference, prepareTermsChange };
