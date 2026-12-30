// Commercial eligibility is independent of product assignments and HR RBAC.
const fail = (status, code, message = code) => Object.assign(new Error(message), { status, code });
const FREE_PLAN_ID = 'b1441000-0000-4000-8000-000000000001';
const LEGACY_PLAN_ID = 'b1441000-0000-4000-8000-000000000002';
const { FEATURES, METERS } = require('../../modules/hr/features');
const MAX_AMOUNT = 1000000000000;
const DAY = 86400000;
function integer(value, name, { min = 0, max = MAX_AMOUNT, nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw fail(400, 'BILLING_VALUE_INVALID', `Invalid ${name}`);
  return value;
}
function amount(value) { const result = Number(value); return integer(result, 'amount'); }
function text(value, name, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw fail(400, 'BILLING_VALUE_INVALID', `Invalid ${name}`);
  return value.trim();
}
function monthAfter(value) {
  const result = new Date(value); const day = result.getUTCDate();
  result.setUTCDate(1); result.setUTCMonth(result.getUTCMonth() + 1);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last)); return result;
}
// AI and payroll are left out: the plans seeded from this predate them, so LATER_FEATURES decides (not on Free, on for legacy).
function defaultFeatures() { return Object.fromEntries(FEATURES.filter(key => !['hr.ai', 'hr.payroll'].includes(key)).map(key => [key, { enabled: true, included_units: null, hard_limit: null, unit_amount_minor: 0 }])); }
function planValues(input) {
  const allowed = ['plan_key', 'version', 'name', 'currency', 'base_amount_minor', 'included_seats', 'max_seats', 'seat_amount_minor', 'trial_days', 'grace_days', 'features'];
  if (!input || Object.keys(input).some(key => !allowed.includes(key))) throw fail(400, 'BILLING_PLAN_INVALID');
  const key = text(input.plan_key, 'plan key', 64);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || key === 'legacy') throw fail(400, 'BILLING_PLAN_INVALID');
  if (input.currency !== 'NGN') throw fail(400, 'BILLING_CURRENCY_UNSUPPORTED');
  const features = {};
  if (!input.features || typeof input.features !== 'object' || Array.isArray(input.features) || Object.keys(input.features).some(key => !FEATURES.includes(key))) throw fail(400, 'BILLING_FEATURE_INVALID');
  for (const key of FEATURES) {
    const value = input.features[key] || { enabled: false };
    if (typeof value.enabled !== 'boolean' || Object.keys(value).some(field => !['enabled', 'included_units', 'hard_limit', 'unit_amount_minor'].includes(field))) throw fail(400, 'BILLING_FEATURE_INVALID');
    const included = value.included_units ?? (key === 'hr.payroll' && value.unit_amount_minor ? 0 : null), hard = value.hard_limit ?? null;
    if (!METERS[key] && (included !== null || hard !== null || value.unit_amount_minor)) throw fail(400, 'BILLING_FEATURE_NOT_METERED');
    features[key] = { enabled: value.enabled, included_units: integer(included, 'included units', { nullable: true }), hard_limit: integer(hard, 'hard limit', { nullable: true }), unit_amount_minor: integer(value.unit_amount_minor ?? 0, 'unit price') };
    if (included !== null && hard !== null && hard < included) throw fail(400, 'BILLING_FEATURE_INVALID');
    if (features[key].unit_amount_minor && included === null) throw fail(400, 'BILLING_FEATURE_INVALID');
    // AI requests are capped, never billed per request (no AI overage yet).
    if (key === 'hr.ai' && features[key].unit_amount_minor) throw fail(400, 'BILLING_FEATURE_INVALID', 'AI requests cannot have an overage price');
    // Paying people is never stopped by a plan's limit, so it can only have a price.
    if (key === 'hr.payroll' && hard !== null) throw fail(400, 'BILLING_FEATURE_INVALID', 'Payroll cannot have a hard limit');
  }
  if (!features['hr.core'].enabled) throw fail(400, 'BILLING_CORE_REQUIRED');
  // Without a limit of its own, Free would get the platform's default one.
  if (key === 'free' && features['hr.ai'].enabled && !(features['hr.ai'].included_units > 0)) throw fail(400, 'BILLING_FEATURE_INVALID', 'AI on the free plan needs a monthly limit of at least 1 request');
  if (key === 'free' && features['hr.payroll'].enabled) throw fail(400, 'BILLING_FEATURE_INVALID', 'The free plan cannot include payroll');
  if (key === 'free' ? input.base_amount_minor !== 0 || input.seat_amount_minor !== 0 || Object.values(features).some(value => value.unit_amount_minor) : !(input.base_amount_minor > 0)) throw fail(400, 'BILLING_PLAN_PRICE_INVALID', 'Free plans cannot charge; paid plans require a positive base price');
  const included = integer(input.included_seats, 'included seats', { max: 1000000 });
  const max = integer(input.max_seats ?? null, 'maximum seats', { max: 1000000, nullable: true });
  if (max !== null && max < included) throw fail(400, 'BILLING_SEATS_INVALID');
  return { plan_key: key, version: integer(input.version, 'version', { min: 1, max: 1000000 }), name: text(input.name, 'plan name'), currency: 'NGN', base_amount_minor: integer(input.base_amount_minor, 'base price'), seat_amount_minor: integer(input.seat_amount_minor, 'seat price'), included_seats: included, max_seats: max, trial_days: integer(input.trial_days ?? 14, 'trial days', { max: 90 }), grace_days: integer(input.grace_days ?? 7, 'grace days', { max: 30 }), features, visibility: 'public', available: true };
}
// Plan versions are immutable, so a feature added after a version was published takes a default there.
// Versions published since then say explicitly whether they include it.
const LATER_FEATURES = Object.freeze({ 'hr.talent_page': (plan) => plan.plan_key !== 'free', 'hr.ai': (plan) => plan.plan_key !== 'free', 'hr.payroll': (plan) => plan.plan_key !== 'free' });
function featureEnabled(plan, key) {
  const value = plan?.features?.[key];
  if (value) return Boolean(value.enabled);
  return Boolean(plan && LATER_FEATURES[key]?.(plan));
}
function paidPlan(plan) { return amount(plan.base_amount_minor) > 0 || amount(plan.seat_amount_minor) > 0 || Object.values(plan.features).some(feature => feature.unit_amount_minor > 0); }
function seatsFor(plan, requested) {
  if (plan.plan_id === LEGACY_PLAN_ID) return null;
  const seats = integer(requested ?? plan.included_seats, 'seats', { min: 1, max: 1000000 });
  if (seats < plan.included_seats || (plan.max_seats !== null && seats > plan.max_seats)) {
    const range = plan.max_seats === null ? `at least ${plan.included_seats}` : plan.max_seats === plan.included_seats ? `exactly ${plan.max_seats}` : `${plan.included_seats}–${plan.max_seats}`;
    throw fail(400, 'BILLING_SEATS_INVALID', `${plan.name} allows ${range} seats.`);
  }
  return seats;
}
function recurringLines(plan, seats) {
  const lines = [{ kind: 'plan', description: plan.name, quantity: 1, unit_amount_minor: amount(plan.base_amount_minor), amount_minor: amount(plan.base_amount_minor), plan_id: plan.plan_id, plan_version: plan.version }];
  const extra = Math.max(0, (seats ?? plan.included_seats) - plan.included_seats);
  if (extra) lines.push({ kind: 'seats', description: 'Additional product seats', quantity: extra, unit_amount_minor: amount(plan.seat_amount_minor), amount_minor: integer(extra * amount(plan.seat_amount_minor), 'seat total') });
  return lines;
}
// A platform plan move applies at the first renewal on or after its notice ends; a customer's own
// scheduled change (no date) applies at the next renewal.
function pendingDueAt(row, renewalAt = row.period_end) { return !row.pending_plan_id ? false : !row.pending_not_before || +new Date(row.pending_not_before) <= +new Date(renewalAt); }
function pendingEffectiveAt(row) {
  if (!row.pending_plan_id) return null;
  let at = new Date(row.period_end);
  if (row.pending_not_before) while (+at < +new Date(row.pending_not_before)) at = monthAfter(at);
  return at;
}
function total(lines) { return integer(lines.reduce((sum, line) => sum + amount(line.amount_minor), 0), 'invoice total'); }
function accessState(subscription, plan, now = new Date()) {
  if (!subscription) return { allowed: false, status: 'missing' };
  const time = +now, end = +new Date(subscription.period_end);
  if (subscription.status === 'suspended') return { allowed: false, status: 'suspended' };
  if (subscription.status === 'canceled' || subscription.status === 'incomplete') return { allowed: false, status: subscription.status };
  if (subscription.status === 'trialing') return { allowed: time < +new Date(subscription.trial_end), status: time < +new Date(subscription.trial_end) ? 'trialing' : 'trial_expired' };
  if (subscription.cancel_at_period_end && time >= end) return { allowed: false, status: 'canceled' };
  if (!paidPlan(plan)) return { allowed: true, status: 'active' };
  if (time < end) return { allowed: true, status: 'active' };
  // A reactivated organization whose paid period ended pays before anyone uses HR again.
  const graceEnd = subscription.grace_waived ? end : end + plan.grace_days * DAY;
  return { allowed: time < graceEnd, status: time < graceEnd ? 'past_due' : 'suspended', grace_end: new Date(graceEnd) };
}
module.exports = { pendingDueAt, pendingEffectiveAt, featureEnabled, FREE_PLAN_ID, LEGACY_PLAN_ID, FEATURES, METERS, MAX_AMOUNT, DAY, integer, amount, text, monthAfter, defaultFeatures, planValues, paidPlan, seatsFor, recurringLines, total, accessState, fail };
