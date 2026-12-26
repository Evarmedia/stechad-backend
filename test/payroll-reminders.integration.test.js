// The payday reminder (docs/payroll.md, slice 5): three days before and on the day, once each, only when it helps.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payday reminder PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const moment = require('moment-timezone'), at = (text) => moment.tz(text, 'Africa/Lagos');
  let h, m, reminders;
  before(async () => { h = await require('./support/payrollHarness').start(url, 'reminders'); ({ m } = h); reminders = require('../services/payroll/reminders'); });
  after(() => h.stop());
  const told = async (c) => (await m.Notification.findAll({ where: { organization_id: c.id }, order: [['created_at', 'ASC']] })).filter((row) => row.metadata.kind === 'payroll.payday_reminder');
  const payday = (c, day) => m.PayrollOrganizationSettings.upsert({ organization_id: c.id, payday: day });
  const wait = () => new Promise((resolve) => { setTimeout(resolve, 150); });

  test('everyone who prepares payroll hears three days before payday and on the day, once each, without amounts', async () => {
    const c = await h.company({ staff: 1 }), other = await h.company({ staff: 0 }); await payday(other, 5);
    await reminders.run(at('2026-12-25 07:59')); assert.equal((await told(c)).length, 0);
    for (const time of ['2026-12-24 12:00', '2026-12-26 12:00', '2026-12-27 12:00']) await reminders.run(at(time));
    assert.equal((await told(c)).length, 0);
    await Promise.all([reminders.run(at('2026-12-25 08:00')), reminders.run(at('2026-12-25 08:00'))]); await reminders.run(at('2026-12-25 23:30'));
    const first = await told(c); // payday is 28 unless they chose another
    assert.deepEqual(first.map((row) => row.user_id).sort(), [c.owner.user_id, c.preparer.user_id].sort());
    assert.deepEqual([first[0].title, first[0].message, first[0].action_url], ['Payday is in 3 days', "Payday is on 28 December and the payroll for December 2026 hasn't been submitted.", '/admin/payroll/runs']);
    await reminders.run(at('2026-12-28 09:00')); await reminders.run(at('2026-12-28 10:00'));
    assert.deepEqual((await told(c)).slice(2).map((row) => row.title), ['Payday is today', 'Payday is today']);
    await wait(); const mails = h.sent.filter((mail) => /^Payday at/.test(mail.subject)); assert.deepEqual(mails.filter((mail) => mail.to === c.preparer.email).map((mail) => mail.subject.replace(/Kora \d+/, 'Kora')), ['Payday at Kora is in 3 days', 'Payday at Kora is today']);
    assert.equal((await told(other)).length, 0); assert.doesNotMatch(JSON.stringify(mails.map((mail) => mail.replacements)), /₦|300,000/);
  });

  test('payday 31 is the last day of a shorter month, and one early in a month belongs to that month', async () => {
    const c = await h.company({ staff: 0 }); await payday(c, 31);
    await reminders.run(at('2027-02-25 09:00')); await reminders.run(at('2027-02-28 09:00')); await reminders.run(at('2027-03-28 09:00'));
    assert.deepEqual((await told(c)).filter((row) => row.user_id === c.owner.user_id).map((row) => row.message.replace(/ and the.*for/, ',')), ["Payday is on 28 February, February 2027 hasn't been submitted.", "Payday is today, February 2027 hasn't been submitted.", "Payday is on 31 March, March 2027 hasn't been submitted."]);
    const early = await h.company({ staff: 0 }); await payday(early, 2); await reminders.run(at('2027-01-30 09:00'));
    assert.match((await told(early))[0].message, /2 February and the payroll for February 2027/);
  });

  test('nobody is reminded of a payroll that is submitted, or that they cannot run', async () => {
    const free = await m.BillingPlan.findOne({ where: { plan_key: 'free' } }), day = at('2026-12-28 09:00');
    const cases = { submitted: (c) => h.submitted(c), frozen: (c) => m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }), free: (c) => m.BillingSubscription.update({ plan_id: free.plan_id }, { where: { organization_id: c.id } }), deactivated: (c) => c.organization.update({ status: 'deactivated' }) };
    const companies = [];
    for (const [name, change] of Object.entries(cases)) { const c = await h.company({ staff: 1 }); await change(c); companies.push([name, c]); }
    const draft = await h.company({ staff: 1 }); await h.ok(draft.at('/runs', draft.preparer, { period: '2026-12' }));
    await h.switchTo(false); await reminders.run(day); assert.equal((await told(draft)).length, 0); await h.switchTo(true);
    await reminders.run(day); for (const [name, c] of companies) assert.equal((await told(c)).length, 0, name);
    assert.equal((await told(draft)).length, 2); // a draft isn't sent yet
  });
}
