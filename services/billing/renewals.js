const { Op, literal } = require('sequelize');
const db = require('../../config/database');
const m = require('../../models');
const d = require('./domain');
const subscriptions = require('./subscriptions');
async function accountFor(organizationId, actor, transaction) {
  let account = await m.BillingAccount.findOne({ where: { organization_id: organizationId }, transaction });
  if (account) return account;
  const owner = actor || (await m.OrganizationMembership.findOne({ where: { organization_id: organizationId, status: 'active', membership_role: 'owner' }, include: [{ model: m.User.unscoped(), as: 'user', attributes: ['email'] }], transaction }))?.user;
  if (!owner?.email) throw d.fail(409, 'BILLING_CONTACT_REQUIRED');
  return m.BillingAccount.create({ organization_id: organizationId, email: owner.email }, { transaction });
}
async function invoice({ subscription, plan, seats, purpose, periodKey, start, end, lines, actor, transaction }) {
  const existing = await m.BillingInvoice.findOne({ where: { subscription_id: subscription.subscription_id, period_key: periodKey }, transaction });
  if (existing) return existing;
  const account = await accountFor(subscription.organization_id, actor, transaction);
  const result = await m.BillingInvoice.create({ organization_id: subscription.organization_id, product_key: subscription.product_key, subscription_id: subscription.subscription_id, billing_account_id: account.billing_account_id, plan_id: plan.plan_id, purpose, period_key: periodKey, period_start: start, period_end: end, status: d.total(lines) === 0 ? 'paid' : 'open', currency: plan.currency, amount_minor: d.total(lines), lines, plan_snapshot: subscriptions.planView(plan), seat_quantity: seats, paid_at: d.total(lines) === 0 ? new Date() : null }, { transaction });
  await subscriptions.history(subscription, 'invoice.created', { invoice_id: result.invoice_id, amount_minor: d.total(lines), currency: plan.currency, purpose }, actor, transaction);
  return result;
}
// An ended trial moves to HR Free when everyone using HR fits its seats; otherwise
// access stays stopped until the organization pays, picks a plan or removes people.
async function endTrial(row, transaction) {
  const free = await subscriptions.trialFallback(row, transaction);
  if (!free) return;
  const now = new Date(), seats = free.max_seats ?? free.included_seats, ended = { trial_plan_id: row.plan_id, trial_end: new Date(row.trial_end).toISOString() };
  await row.update({ plan_id: free.plan_id, seat_quantity: seats, status: 'active', period_start: now, period_end: d.monthAfter(now), trial_end: null, pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null, cancel_at_period_end: false, auto_renew: false, revision: row.revision + 1 }, { transaction });
  await subscriptions.history(row, 'trial.ended', { moved_to_plan_id: free.plan_id, seats, ...ended }, null, transaction);
}
async function advanceLocked(row, transaction) {
  if (row.status === 'trialing') return endTrial(row, transaction);
  if (['suspended', 'canceled', 'incomplete'].includes(row.status) || +new Date(row.period_end) > Date.now()) return;
  const plan = await m.BillingPlan.findByPk(row.plan_id, { transaction });
  // A plan move whose notice has not run yet waits for a later renewal.
  const pending = d.pendingDueAt(row) && await m.BillingPlan.findByPk(row.pending_plan_id, { transaction });
  const target = pending || plan, seats = pending ? row.pending_seat_quantity : row.seat_quantity;
  const oldEnd = new Date(row.period_end), usageLines = await require('./usage').overageLines(row, plan, transaction);
  if (row.cancel_at_period_end || !d.paidPlan(target)) {
    if (usageLines.length) await invoice({ subscription: row, plan, seats: row.seat_quantity, purpose: 'usage', periodKey: `usage:${oldEnd.toISOString()}`, start: row.period_start, end: oldEnd, lines: usageLines, transaction });
    if (row.cancel_at_period_end) {
      await row.update({ status: 'canceled', auto_renew: false }, { transaction });
      await subscriptions.history(row, 'subscription.canceled', {}, null, transaction);
    } else {
      let start = oldEnd, end = d.monthAfter(start);
      while (+end <= Date.now()) { start = end; end = d.monthAfter(end); }
      await row.update({ plan_id: target.plan_id, seat_quantity: seats, status: 'active', period_start: start, period_end: end, ...(pending ? { pending_plan_id: null, pending_seat_quantity: null, pending_not_before: null } : {}), revision: row.revision + 1 }, { transaction });
      if (pending) await subscriptions.history(row, 'change.applied', { plan_id: target.plan_id, seats }, null, transaction);
    }
    return;
  }
  await invoice({ subscription: row, plan: target, seats, purpose: 'renewal', periodKey: `renew:${oldEnd.toISOString()}`, start: oldEnd, end: d.monthAfter(oldEnd), lines: [...d.recurringLines(target, seats), ...usageLines], transaction });
  if (row.status !== 'past_due') {
    await row.update({ status: 'past_due' }, { transaction });
    await subscriptions.history(row, 'renewal.due', { period_end: oldEnd }, null, transaction);
  }
}
async function advanceOrganization(organizationId) {
  await db.transaction(async transaction => {
    await require('../productAccess').lockOrganization(organizationId, transaction);
    const rows = await m.BillingSubscription.findAll({ where: { organization_id: organizationId }, order: [['product_key', 'ASC']], transaction });
    for (const row of rows) { await advanceLocked(row, transaction); await row.update({ last_billing_check_at: new Date() }, { transaction }); }
  });
}
async function run({ limit = 100 } = {}) {
  d.integer(limit, 'batch limit', { min: 1, max: 1000 });
  const quote = model => db.getQueryInterface().queryGenerator.quoteTable(model.getTableName());
  const organizationActive = literal(`EXISTS (SELECT 1 FROM ${quote(m.Organization)} o WHERE o.organization_id="BillingSubscription".organization_id AND o.status='active')`);
  const rows = await m.BillingSubscription.findAll({ where: { [Op.and]: organizationActive, status: { [Op.in]: ['active', 'past_due', 'trialing'] }, period_end: { [Op.lte]: new Date() }, [Op.or]: [{ last_billing_check_at: null }, { last_billing_check_at: { [Op.lt]: new Date(Date.now() - 60000) } }] }, limit, order: [['last_billing_check_at', 'ASC NULLS FIRST'], ['period_end', 'ASC']] });
  let processed = 0, failed = 0;
  for (const organizationId of [...new Set(rows.map(row => row.organization_id))]) {
    try { await advanceOrganization(organizationId); processed++; } catch { failed++; }
  }
  const payments = await m.BillingPayment.findAll({ where: { status: { [Op.in]: ['initializing', 'pending', 'unknown'] }, next_check_at: { [Op.lte]: new Date() } }, order: [['next_check_at', 'ASC']], limit });
  for (const payment of payments) {
    try { await require('./payments').reconcile(payment); } catch { failed++; }
  }
  const automaticEligible = literal(`EXISTS (SELECT 1 FROM ${quote(m.BillingSubscription)} s JOIN ${quote(m.Organization)} o ON o.organization_id=s.organization_id WHERE s.subscription_id="BillingInvoice".subscription_id AND o.status='active' AND s.auto_renew=true AND s.cancel_at_period_end=false AND s.status IN ('active','past_due'))`);
  const due = await m.BillingInvoice.findAll({ where: { status: 'open', purpose: 'renewal', [Op.and]: automaticEligible, [Op.or]: [{ next_attempt_at: null }, { next_attempt_at: { [Op.lte]: new Date() } }] }, limit, order: [['next_attempt_at', 'ASC NULLS FIRST'], ['created_at', 'ASC']] });
  for (const row of due) { try { await require('./payments').automatic(row); } catch { failed++; } }
  const emails = await require('./trialEmails').run({ limit }), moveEmails = await require('./planMoves').runEmails({ limit });
  return { processed_organizations: processed, reconciled_payments: payments.length, trial_emails: emails.sent, plan_move_emails: moveEmails.sent, failed: failed + emails.failed + moveEmails.failed };
}
function startScheduler() {
  let running = false;
  const tick = async () => { if (running) return; running = true; try { await run(); } catch { console.error('Billing renewal runner failed'); } finally { running = false; } };
  const timer = setInterval(tick, 60000); timer.unref(); return timer;
}
module.exports = { accountFor, invoice, advanceLocked, advanceOrganization, run, startScheduler };
