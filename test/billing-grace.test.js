const { test } = require('node:test');
const assert = require('node:assert/strict');
const { accessState } = require('../services/billing/domain');

const plan = { plan_key: 'studio', base_amount_minor: 100000, seat_amount_minor: 0, grace_days: 7 };
const ended = { status: 'past_due', period_end: new Date(Date.now() - 2 * 86400000) };

test('an ended paid period keeps access during the grace days, unless reactivation waived them', () => {
  assert.equal(accessState(ended, plan).allowed, true);
  const waived = accessState({ ...ended, grace_waived: true }, plan);
  assert.equal(waived.allowed, false); assert.equal(waived.status, 'suspended');
  assert.equal(accessState({ ...ended, grace_waived: true, period_end: new Date(Date.now() + 86400000) }, plan).allowed, true, 'a paid period still running is unaffected');
});
