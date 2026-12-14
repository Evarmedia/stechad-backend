const path = require('node:path');
const { Op } = require('sequelize');
const db = require('../../config/database');
const m = require('../../models');
const d = require('./domain');
const subscriptions = require('./subscriptions');

// Trial emails: reminders 3 days and 1 day before a trial ends (with a link to keep the plan),
// one "your plan continues" note for those who kept it, and one email when a trial ends.
// Each is recorded in billing history before the transaction commits, so a retry never repeats it
// and a failed send is retried on the next run.
// Outside production nothing is sent unless BILLING_EMAILS_ENABLED=true; the log names no recipient.
const sending = () => process.env.NODE_ENV === 'production' || process.env.BILLING_EMAILS_ENABLED === 'true';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (minor) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' }).format(minor / 100);
const day = (value) => new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
function billingLink(organizationId, keep) {
  try {
    const url = new URL('/organization/billing', process.env.FRONTEND_URL);
    url.searchParams.set('organization', organizationId);
    if (keep) url.searchParams.set('keep', '1');
    return url.href;
  } catch { return null; }
}
async function recipients(organizationId, transaction) {
  const account = await m.BillingAccount.findOne({ where: { organization_id: organizationId }, transaction });
  const owners = await m.OrganizationMembership.findAll({ where: { organization_id: organizationId, status: 'active', membership_role: 'owner' }, include: [{ model: m.User.unscoped(), as: 'user', attributes: ['email'] }], transaction });
  return [...new Set([account?.email, ...owners.map((row) => row.user?.email)].filter(Boolean).map((email) => email.trim().toLowerCase()))];
}
async function deliver(to, notice, organizationName) {
  if (!to.length) return;
  if (!sending()) { console.log(`[billing email not sent outside production] ${notice.subject} (${to.length} recipient${to.length === 1 ? '' : 's'})`); return; }
  const link = notice.cta && notice.cta.url;
  await require('../../utils/sendEmail')({
    to, subject: notice.subject, htmlFilePath: path.join(__dirname, '../../templates/billingNotice.html'),
    replacements: { title: escape(notice.title), message: escape(notice.message), cta_url: escape(link || ''), cta_label: escape(link ? notice.cta.label : ''), cta_display: link ? 'block' : 'none', organization: escape(organizationName) },
  });
}
function notice(stage, { organization, subscription, plan, free, used }) {
  const name = plan.name, ends = day(subscription.trial_end || subscription.period_start);
  const price = money(d.total(d.recurringLines(plan, subscription.seat_quantity)));
  const freeSeats = free ? free.max_seats ?? free.included_seats : null;
  const fallback = free ? `Otherwise ${organization.name} moves to ${free.name} if everyone using HR fits its ${freeSeats} seats, or HR access stops until you choose a plan.` : 'Otherwise HR access stops until you choose a plan.';
  if (stage === 'reminder_3' || stage === 'reminder_1') return {
    subject: stage === 'reminder_1' ? `Your ${name} trial ends tomorrow` : `Your ${name} trial ends in 3 days`,
    title: `Your ${name} trial ends ${stage === 'reminder_1' ? 'tomorrow' : 'soon'}`,
    message: `The free trial of ${name} for ${organization.name} ends on ${ends}. To keep it, pay ${price} a month; your remaining trial days carry over. ${fallback} Your records are kept either way.`,
    cta: { url: billingLink(organization.organization_id, true), label: `Keep ${name}` },
  };
  if (stage === 'kept') return {
    subject: `${name} continues after your trial`,
    title: `${name} continues after your trial`,
    message: `${organization.name}'s trial ends on ${ends} and its paid ${name} plan continues. ${subscription.auto_renew ? `Your saved card will be charged ${price} on ${day(subscription.period_end)}.` : `Pay the renewal invoice by ${day(subscription.period_end)} to keep it.`}`,
    cta: null,
  };
  if (stage === 'ended_free') return {
    subject: `Your ${name} trial has ended`,
    title: `Your ${name} trial has ended`,
    message: `${organization.name} has moved to ${free?.name || 'HR Free'}. Everyone keeps their HR access and your records are kept. You can choose a paid plan at any time.`,
    cta: { url: billingLink(organization.organization_id, false), label: 'Choose a plan' },
  };
  return {
    subject: `HR access is paused for ${organization.name}`,
    title: 'Your trial has ended and HR access is paused',
    message: `The ${name} trial for ${organization.name} ended on ${ends}. ${used} people use HR, more than ${free?.name || 'HR Free'} allows${freeSeats ? ` (${freeSeats})` : ''}. Pay for a plan, or remove people from HR to move to ${free?.name || 'HR Free'}. Your records are kept.`,
    cta: { url: billingLink(organization.organization_id, false), label: 'Choose a plan' },
  };
}
// Sends one stage for one subscription, at most once per trial.
async function send(subscriptionId, stage, trialEnd, planId) {
  return db.transaction(async (transaction) => {
    const row = await m.BillingSubscription.findByPk(subscriptionId, { transaction });
    if (!row) return false;
    await require('../productAccess').lockOrganization(row.organization_id, transaction);
    const key = { stage, trial_end: trialEnd };
    if (await m.BillingHistory.count({ where: { subscription_id: row.subscription_id, action: 'trial.email_sent', details: { [Op.contains]: key } }, transaction })) return false;
    const organization = await m.Organization.findByPk(row.organization_id, { transaction });
    if (!organization || organization.status !== 'active') return false;
    const plan = await m.BillingPlan.findByPk(planId || row.plan_id, { transaction });
    const free = await subscriptions.freePlan(row.product_key, transaction);
    const used = await subscriptions.seatCount(row.organization_id, row.product_key, transaction);
    const message = notice(stage, { organization, subscription: { ...row.get({ plain: true }), trial_end: row.trial_end || trialEnd }, plan, free, used });
    const to = await recipients(row.organization_id, transaction);
    await subscriptions.history(row, 'trial.email_sent', { ...key, recipients: to.length }, null, transaction);
    await deliver(to, message, organization.name);
    return true;
  });
}
async function run({ limit = 100 } = {}) {
  const now = Date.now(), soon = new Date(now + 3 * d.DAY), recent = new Date(now - 2 * d.DAY);
  const jobs = [];
  for (const row of await m.BillingSubscription.findAll({ where: { status: 'trialing', trial_end: { [Op.lte]: soon } }, limit, order: [['trial_end', 'ASC']] })) {
    const end = +new Date(row.trial_end);
    const stage = end <= now ? 'ended_no_access' : end - now <= d.DAY ? 'reminder_1' : 'reminder_3';
    jobs.push([row.subscription_id, stage, new Date(row.trial_end).toISOString()]);
  }
  for (const entry of await m.BillingHistory.findAll({ where: { action: 'trial.ended', created_at: { [Op.gte]: recent } }, limit })) { if (entry.details.trial_end) jobs.push([entry.subscription_id, 'ended_free', entry.details.trial_end, entry.details.trial_plan_id]); }
  for (const entry of await m.BillingHistory.findAll({ where: { action: 'trial.kept', created_at: { [Op.gte]: new Date(now - 90 * d.DAY) } }, limit })) {
    const end = +new Date(entry.details.trial_end);
    if (end > now && end <= +soon) jobs.push([entry.subscription_id, 'kept', entry.details.trial_end]);
  }
  let sent = 0, failed = 0;
  for (const [id, stage, trialEnd, planId] of jobs) {
    try { if (await send(id, stage, trialEnd, planId)) sent++; } catch { failed++; }
  }
  return { sent, failed };
}
module.exports = { run, notice, recipients, deliver, billingLink };
