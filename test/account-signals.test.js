// The Accounts to watch rules, without a database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { signalsFor } = require('../services/accountSignals');

const now = new Date('2027-03-01T12:00:00Z');
const ago = (days) => new Date(+now - days * 86400000);
const fresh = { createdAt: ago(100), lastActive: ago(1) };

test('churn risk: a trial ending within 7 days, a payment problem, or 14 quiet days', () => {
  assert.deepEqual(signalsFor({ ...fresh, subscription: { status: 'trialing', trial_end: ago(-3) } }, now).churn, ['Trial ends in 3 days']);
  assert.deepEqual(signalsFor({ ...fresh, subscription: { status: 'trialing', trial_end: ago(-8) } }, now).churn, [], 'more than 7 days left');
  assert.deepEqual(signalsFor({ ...fresh, subscription: { status: 'trialing', trial_end: ago(1) } }, now).churn, [], 'an ended trial is billing\'s job, not a countdown');
  assert.deepEqual(signalsFor({ ...fresh, subscription: { status: 'past_due' } }, now).churn, ['Payment is past due']);
  assert.deepEqual(signalsFor({ ...fresh, subscription: { status: 'suspended' } }, now).churn, ['Subscription is suspended']);
  assert.deepEqual(signalsFor({ createdAt: ago(100), lastActive: ago(14) }, now).churn, ['No one has signed in for 14 days']);
  assert.deepEqual(signalsFor({ createdAt: ago(100), lastActive: ago(13) }, now).churn, []);
  assert.deepEqual(signalsFor({ createdAt: ago(5), lastActive: null }, now).churn, [], 'a new organization gets 14 days');
  assert.deepEqual(signalsFor({ createdAt: ago(30), lastActive: null }, now).churn, ['No one has signed in since it was created 30 days ago']);
});

test('upsell: seats or a metered limit at 80% or more, or the AI allowance used up', () => {
  const upsell = (usage) => signalsFor({ ...fresh, usage }, now).upsell;
  assert.deepEqual(upsell([{ feature: 'seats', used: 4, limit: 5 }]), ['Seats: 4 of 5 in use']);
  assert.deepEqual(upsell([{ feature: 'seats', used: 3, limit: 5 }]), []);
  assert.deepEqual(upsell([{ feature: 'hr.projects', used: 8, limit: 10 }, { feature: 'hr.recruitment', used: 1, limit: 1 }]), ['Projects: 8 of 10 this period', 'Job posts: 1 of 1 this period']);
  assert.deepEqual(upsell([{ feature: 'hr.ai', used: 45, limit: 50 }]), [], 'AI counts only when used up');
  assert.deepEqual(upsell([{ feature: 'hr.ai', used: 50, limit: 50 }]), ['AI requests used up: 50 of 50 this period']);
  assert.deepEqual(upsell([{ feature: 'seats', used: 40, limit: null }, { feature: 'hr.projects', used: 3, limit: 0 }]), [], 'no limit, no signal');
});
