const { randomUUID } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../../config/database');
const m = require('../../models');
const authorization = require('../platformAuthorization');
const d = require('./domain');
const subscriptions = require('./subscriptions');

// Plan moves (issue #74): a platform admin moves the subscribers of older versions of a plan to a
// newer version. Each subscription gets the version as its pending plan with a notice date; it
// applies at the first renewal at least NOTICE_DAYS later. Customers may still choose any other
// plan or cancel, but not keep the old version. A higher price pauses automatic renewal.
const NOTICE_DAYS = 30;
const monthly = (plan, seats) => d.total(d.recurringLines(plan, seats));
const view = ({ subscription: ignored, from: skip, ...entry }) => entry;

async function target(planId, transaction) {
  require('../productAccess').uuid(planId);
  const plan = await m.BillingPlan.findByPk(planId, { transaction });
  if (!plan || plan.visibility !== 'public') throw d.fail(404, 'BILLING_PLAN_UNAVAILABLE');
  return plan;
}
async function olderSubscriptions(plan, transaction, lock = false) {
  const older = await m.BillingPlan.findAll({ where: { product_key: plan.product_key, plan_key: plan.plan_key, version: { [Op.lt]: plan.version } }, transaction });
  if (!older.length) return { older: new Map(), rows: [], organizations: new Map() };
  const rows = await m.BillingSubscription.findAll({ where: { product_key: plan.product_key, plan_id: { [Op.in]: older.map((row) => row.plan_id) } }, order: [['organization_id', 'ASC']], transaction });
  // Organizations are locked in a fixed order so a move never races a customer's own change.
  const organizations = await m.Organization.findAll({ where: { organization_id: { [Op.in]: rows.map((row) => row.organization_id) } }, attributes: ['organization_id', 'name', 'status'], order: [['organization_id', 'ASC']], transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (lock && rows.length) for (const row of rows) await row.reload({ transaction });
  return { older: new Map(older.map((row) => [row.plan_id, row])), rows, organizations: new Map(organizations.map((row) => [row.organization_id, row])) };
}
// Sorts every subscription on an older version into those that move and those skipped, with why.
async function candidates(plan, transaction, lock = false) {
  const { older, rows, organizations } = await olderSubscriptions(plan, transaction, lock);
  const moving = [], skipped = [];
  for (const row of rows) {
    const from = older.get(row.plan_id), organization = organizations.get(row.organization_id);
    const entry = { subscription: row, from, organization_id: row.organization_id, organization_name: organization?.name || 'Unknown organization', from_version: from.version };
    const skip = (reason) => skipped.push({ ...entry, reason });
    if (organization?.status !== 'active') { skip('organization_inactive'); continue; }
    if (row.status === 'trialing') { skip('trial'); continue; }
    if (!['active', 'past_due'].includes(row.status)) { skip(row.status); continue; }
    if (row.cancel_at_period_end) { skip('canceling'); continue; }
    if (row.pending_plan_id === plan.plan_id && row.pending_not_before) { skip('already_moving'); continue; }
    if (row.pending_plan_id && !row.pending_not_before) { skip('own_change'); continue; }
    let seats;
    try { seats = d.seatsFor(plan, d.paidPlan(plan) ? row.seat_quantity : undefined); } catch { skip('seats'); continue; }
    if (await subscriptions.seatCount(row.organization_id, row.product_key, transaction) > seats) { skip('seats'); continue; }
    moving.push({ ...entry, seats, price_from: monthly(from, row.seat_quantity), price_to: monthly(plan, seats) });
  }
  return { moving, skipped };
}
async function scheduledCount(plan, transaction) {
  return m.BillingSubscription.count({ where: { pending_plan_id: plan.plan_id, pending_not_before: { [Op.ne]: null } }, transaction });
}
async function preview(req) {
  const plan = await target(req.params.planId);
  const { moving, skipped } = await candidates(plan);
  return { plan: subscriptions.planView(plan), notice_days: NOTICE_DAYS, not_before: new Date(Date.now() + NOTICE_DAYS * d.DAY), moving: moving.map(view), skipped: skipped.map(view), scheduled: await scheduledCount(plan) };
}
async function schedule(req, mutate) {
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const plan = await target(req.params.planId, transaction);
    if (!plan.available) throw d.fail(409, 'BILLING_PLAN_RETIRED', 'Make this version available before moving subscribers to it.');
    const { moving, skipped } = await candidates(plan, transaction, true);
    if (!moving.length) throw d.fail(409, 'BILLING_PLAN_MOVE_EMPTY', 'No subscription can move to this version.');
    const moveId = randomUUID(), notBefore = new Date(Date.now() + NOTICE_DAYS * d.DAY);
    for (const { subscription: row, from, seats, price_from: priceFrom, price_to: priceTo } of moving) {
      const paused = row.auto_renew && priceTo > priceFrom;
      await row.update({ pending_plan_id: plan.plan_id, pending_seat_quantity: seats, pending_not_before: notBefore, ...(paused ? { auto_renew: false, renewal_consent_revision: row.renewal_consent_revision + 1 } : {}), revision: row.revision + 1 }, { transaction });
      await subscriptions.history(row, 'plan_move.scheduled', { move_id: moveId, plan_id: plan.plan_id, from_plan_id: from.plan_id, seats, not_before: notBefore.toISOString(), effective_at: d.pendingEffectiveAt(row).toISOString(), price_from: priceFrom, price_to: priceTo, auto_renew_paused: paused }, null, transaction);
    }
    await authorization.audit(req.identity, 'platform.billing.plan_move_scheduled', 'BillingPlan', plan.plan_id, { move_id: moveId, plan_key: plan.plan_key, version: plan.version, scheduled: moving.length, skipped: skipped.length, not_before: notBefore.toISOString(), reason }, transaction);
    return { move_id: moveId, scheduled: moving.length, not_before: notBefore, skipped: skipped.map(view) };
  });
}
async function cancel(req, mutate) {
  return mutate(req, 'platform.billing.manage', async (transaction, reason) => {
    const plan = await target(req.params.planId, transaction);
    const where = { pending_plan_id: plan.plan_id, pending_not_before: { [Op.ne]: null } };
    const ids = [...new Set((await m.BillingSubscription.findAll({ where, attributes: ['organization_id'], transaction })).map((row) => row.organization_id))].sort();
    if (!ids.length) throw d.fail(409, 'BILLING_PLAN_MOVE_NONE', 'No subscription is moving to this version.');
    await m.Organization.findAll({ where: { organization_id: { [Op.in]: ids } }, attributes: ['organization_id'], order: [['organization_id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    const rows = await m.BillingSubscription.findAll({ where, transaction });
    for (const row of rows) {
      const effectiveAt = d.pendingEffectiveAt(row);
      await row.update({ pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, revision: row.revision + 1 }, { transaction });
      await subscriptions.history(row, 'plan_move.canceled', { notice_id: randomUUID(), plan_id: plan.plan_id, effective_at: effectiveAt.toISOString() }, null, transaction);
    }
    await authorization.audit(req.identity, 'platform.billing.plan_move_canceled', 'BillingPlan', plan.plan_id, { plan_key: plan.plan_key, version: plan.version, canceled: rows.length, reason }, transaction);
    return { canceled: rows.length };
  });
}

// One email per notice: recorded in billing history in the same transaction, so a retry never
// repeats it. A move that was undone before its email went out sends neither email.
function notice(entry, { organization, plan, from }) {
  const emails = require('./trialEmails'), day = (value) => new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const money = (minor) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' }).format(minor / 100);
  const cta = { url: emails.billingLink(organization.organization_id, false), label: 'Review billing' };
  const at = day(entry.details.effective_at);
  if (entry.action === 'plan_move.canceled') return {
    subject: 'Your HR plan is no longer changing', title: 'Your HR plan is no longer changing',
    message: `The move to ${plan.name} planned for ${at} is canceled, and ${organization.name} stays on its current plan. If automatic renewal was paused for the move, you can turn it back on in Billing.`, cta,
  };
  const { price_from: before, price_to: after, seats, auto_renew_paused: paused } = entry.details;
  const price = !d.paidPlan(plan) ? ' It stays free.' : after === before ? ` The price stays ${money(after)} a month for ${seats} seats.` : ` The price becomes ${money(after)} a month for ${seats} seats (now ${money(before)}).`;
  return {
    subject: `Your HR plan changes on ${at}`, title: `${organization.name} moves to the current ${plan.name} plan`,
    message: `On ${at}, ${organization.name} moves from version ${from.version} of ${from.name} to the current version of ${plan.name}.${price}${paused ? ' Automatic renewal is paused because the price goes up; turn it back on in Billing to pay the new price automatically.' : ''} Before then you can choose another plan or cancel.`, cta,
  };
}
async function sendNotice(historyId) {
  return db.transaction(async (transaction) => {
    const entry = await m.BillingHistory.findByPk(historyId, { transaction });
    const row = entry && await m.BillingSubscription.findByPk(entry.subscription_id, { transaction });
    if (!row) return false;
    const organization = await require('../productAccess').lockOrganization(row.organization_id, transaction).catch(() => null);
    if (!organization) return false;
    const key = entry.details.move_id || entry.details.notice_id, scheduled = entry.action === 'plan_move.scheduled';
    if (await m.BillingHistory.count({ where: { subscription_id: row.subscription_id, action: 'plan_move.email_sent', details: { [Op.contains]: { notice: key } } }, transaction })) return false;
    const live = scheduled ? row.pending_plan_id === entry.details.plan_id && Boolean(row.pending_not_before)
      : await m.BillingHistory.count({ where: { subscription_id: row.subscription_id, action: 'plan_move.email_sent', details: { [Op.contains]: { stage: 'scheduled', plan_id: entry.details.plan_id } } }, transaction }) > 0;
    const to = live ? await require('./trialEmails').recipients(row.organization_id, transaction) : [];
    await subscriptions.history(row, 'plan_move.email_sent', { notice: key, stage: scheduled ? 'scheduled' : 'canceled', plan_id: entry.details.plan_id, recipients: to.length, ...(live ? {} : { skipped: true }) }, null, transaction);
    if (!live) return false;
    const plan = await m.BillingPlan.findByPk(entry.details.plan_id, { transaction }), from = scheduled ? await m.BillingPlan.findByPk(entry.details.from_plan_id, { transaction }) : null;
    await require('./trialEmails').deliver(to, notice(entry, { organization, plan, from }), organization.name);
    return true;
  });
}
async function runEmails({ limit = 100 } = {}) {
  const sentKeys = (await m.BillingHistory.findAll({ where: { action: 'plan_move.email_sent', created_at: { [Op.gte]: new Date(Date.now() - 8 * d.DAY) } }, attributes: ['subscription_id', 'details'] })).map((row) => `${row.subscription_id}:${row.details.notice}`);
  const entries = await m.BillingHistory.findAll({ where: { action: { [Op.in]: ['plan_move.scheduled', 'plan_move.canceled'] }, created_at: { [Op.gte]: new Date(Date.now() - 7 * d.DAY) } }, order: [['created_at', 'ASC']], limit: limit + sentKeys.length });
  let sent = 0, failed = 0, tried = 0;
  for (const entry of entries) {
    if (tried >= limit || sentKeys.includes(`${entry.subscription_id}:${entry.details.move_id || entry.details.notice_id}`)) continue;
    tried++;
    try { if (await sendNotice(entry.history_id)) sent++; } catch { failed++; }
  }
  return { sent, failed };
}
module.exports = { NOTICE_DAYS, preview, schedule, cancel, runEmails, notice };
