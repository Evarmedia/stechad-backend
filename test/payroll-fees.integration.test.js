// The payroll fee (docs/payroll.md, slice 5): one unit for each person paid from the wallet, whatever billing does.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll fee HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  let h, m, fees;
  before(async () => { h = await require('./support/payrollHarness').start(url, 'fees'); ({ m } = h); fees = require('../services/payroll/fees'); });
  after(() => h.stop());
  const entries = async (c) => (await m.BillingUsageEvent.findAll({ where: { organization_id: c.id, feature_key: 'hr.payroll' }, order: [['created_at', 'ASC']] })).map((row) => row.quantity);
  const units = async (c) => (await entries(c)).reduce((sum, quantity) => sum + quantity, 0);
  const waiting = (c) => m.PayrollPayslip.count({ where: { organization_id: c.id, fee_due_at: { [require('sequelize').Op.ne]: null } } });
  const hourLater = () => h.db.query(`UPDATE "${h.schema}".payroll_payslips SET fee_due_at = now() WHERE fee_due_at IS NOT NULL`);
  const subscription = (c, values) => m.BillingSubscription.update(values, { where: { organization_id: c.id } });

  test('one unit for each person paid from the wallet, once, and a clear line on the invoice', async () => {
    const c = await h.company({ on: await h.plan({ price: 10000, included: 1 }) }), [ada, , chi] = c.staff;
    await h.payOf(c, chi, { paid_outside: true });
    const run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    assert.deepEqual(await entries(c), []);
    await assert.rejects(require('../migrations/20261226140000-payroll-fee').down(h.db.getQueryInterface()), /not recorded yet/);
    await Promise.all([fees.run(), fees.run()]); await fees.run();
    assert.deepEqual(await entries(c), [1, 1]); assert.equal(await waiting(c), 0);
    const usage = async () => (await h.ok(h.call(`/organizations/${c.id}/billing`, { as: c.owner }))).subscriptions[0].usage.quantities;
    assert.equal((await usage())['hr.payroll'], 2);
    // A bank returns one: its unit comes back, and paying again counts it once more.
    await h.bounce(run, ada); await fees.run(); assert.deepEqual(await entries(c), [1, 1, -1]); assert.equal((await usage())['hr.payroll'], 1);
    await h.payAgain(c, run, ada); await fees.run(); await fees.run(); assert.deepEqual(await entries(c), [1, 1, -1, 1]);
    // The period ends and its invoice is made. What comes back after that stays paid for, and isn't charged twice.
    await subscription(c, { period_end: new Date(Date.now() + 1000) }); await new Promise((resolve) => { setTimeout(resolve, 1100); });
    await require('../services/billing/renewals').advanceOrganization(c.id);
    const invoice = await m.BillingInvoice.findOne({ where: { organization_id: c.id, purpose: 'renewal' } }), line = invoice.lines.find((each) => each.kind === 'usage');
    assert.deepEqual([line.feature_key, line.description, line.quantity, line.unit_amount_minor, line.amount_minor, Number(invoice.amount_minor)], ['hr.payroll', 'People paid through Payroll, after the first 1', 1, 10000, 10000, 110000]);
    await h.bounce(run, ada); await fees.run(); assert.equal(await units(c), 2);
    await h.payAgain(c, run, ada); await fees.run(); assert.equal(await units(c), 2); assert.equal(await waiting(c), 0);
  });

  test('a failed payment costs nothing, and paying it again costs one unit', async () => {
    const c = await h.company({ staff: 1 }), [ada] = c.staff; h.transfers.set(ada.account, ['FAILED']);
    const run = await h.submitted(c); await h.approve(c, run); await h.finish(c); await fees.run();
    assert.deepEqual(await entries(c), []); await h.payAgain(c, run, ada); await fees.run(); assert.deepEqual(await entries(c), [1]);
  });

  test('billing that is broken or refuses never holds up a payment, and the fee is counted when it works again', async () => {
    const c = await h.company({ staff: 2, on: await h.plan({ price: 10000 }) }), free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } });
    const run = await h.submitted(c); await h.approve(c, run);
    await h.db.query(`ALTER TABLE "${h.schema}".billing_usage_events RENAME TO elsewhere`);
    try {
      await h.finish(c); await fees.run();
      assert.equal((await m.PayrollRun.findByPk(run.id)).status, 'paid'); assert.equal(await waiting(c), 2);
      await fees.run(); assert.equal(await waiting(c), 2); // not due for an hour
    } finally { await h.db.query(`ALTER TABLE "${h.schema}".elsewhere RENAME TO billing_usage_events`); }
    // The plan lapsed, then moved to Free: refused for the whole organization, and kept.
    const { plan_id } = await m.BillingSubscription.findOne({ where: { organization_id: c.id } });
    await hourLater(); await subscription(c, { status: 'suspended' }); await fees.run(); assert.deepEqual([await waiting(c), await entries(c)], [2, []]);
    await hourLater(); await subscription(c, { status: 'active', plan_id: free.plan_id }); await fees.run(); assert.deepEqual([await waiting(c), await entries(c)], [2, []]);
    await hourLater(); await subscription(c, { plan_id }); await fees.run(); assert.deepEqual([await waiting(c), await entries(c)], [0, [1, 1]]);
  });

  test('a process that dies while counting counts again from the start', async () => {
    const c = await h.company({ staff: 1 }), run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    const { update } = m.PayrollPayslip.prototype;
    m.PayrollPayslip.prototype.update = async () => { throw new Error('gone'); };
    try { await fees.run(); } finally { m.PayrollPayslip.prototype.update = update; }
    assert.deepEqual([await waiting(c), await entries(c)], [1, []]); // the entry and the mark go together
    await hourLater(); await fees.run(); assert.deepEqual([await waiting(c), await entries(c)], [0, [1]]);
  });

  test('payroll is announced only while it is on, takes a price but no limit, and other meters never go down', async () => {
    const c = await h.company({ staff: 0 }), { features } = await h.plan({ price: 5000 });
    await m.BillingPlan.create({ ...(await h.plan({ price: 5000 })).get(), plan_id: undefined, plan_key: 'shown', visibility: 'public' });
    const seen = async () => [
      (await h.ok(h.call('/public/billing/plans'))).plans, (await h.ok(h.call(`/organizations/${c.id}/billing/plans`, { as: c.owner }))).plans,
    ].map((plans) => plans.some((plan) => 'hr.payroll' in plan.features));
    const summary = async () => 'hr.payroll' in (await h.ok(h.call(`/organizations/${c.id}/billing`, { as: c.owner }))).subscriptions[0].usage.quantities;
    assert.deepEqual([await seen(), await summary()], [[true, true], true]);
    await h.switchTo(false); assert.deepEqual([await seen(), await summary()], [[false, false], false]); await h.switchTo(true);
    const { planValues } = require('../services/billing/domain');
    const plan = (payroll) => ({ plan_key: 'team', version: 1, name: 'Team', currency: 'NGN', base_amount_minor: 100, included_seats: 1, seat_amount_minor: 0, features: { ...features, 'hr.payroll': payroll } });
    assert.deepEqual(planValues(plan({ enabled: true, unit_amount_minor: 5000 })).features['hr.payroll'], { enabled: true, included_units: 0, hard_limit: null, unit_amount_minor: 5000 });
    assert.throws(() => planValues(plan({ enabled: true, unit_amount_minor: 5000, hard_limit: 10 })), { code: 'BILLING_FEATURE_INVALID' });
    const event = { organization_id: c.id, product_key: 'hr', subscription_id: (await m.BillingSubscription.findOne({ where: { organization_id: c.id } })).subscription_id, resource_id: c.id, period_start: new Date(0), period_end: new Date() };
    await assert.rejects(m.BillingUsageEvent.create({ ...event, feature_key: 'hr.projects', quantity: -1 }), /billing_usage_events_valid/);
  });
}
