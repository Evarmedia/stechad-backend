const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculate, daysEmployed } = require('../services/payroll/calculate');

// Expected figures are worked out by hand in the comments, never copied from the code's output.
const N = (naira) => Math.round(naira * 100);
const settings = { split: { basic: 5000, housing: 2000, transport: 2000, other: 1000 }, pension_enabled: true };
const pay = (person, rest = {}) => calculate({ person: { gross_minor: 0, annual_rent_minor: 0, nhf_enabled: false, recurring_items: [], ...person }, settings, period: '2026-12', ...rest });
const figures = (result) => [result.gross_minor, result.pension_employee_minor, result.nhf_minor, result.paye_minor, result.net_minor];

test('₦300,000: pension on basic, housing and transport, tax across two bands', () => {
  // Pension 8% of 270,000 = 21,600. Year 12 x 278,400 = 3,340,800. Tax 2.2m x 15% + 340,800 x 18% = 391,344, a month 32,612.
  const result = pay({ gross_minor: N(300000) });
  assert.deepEqual(figures(result), [N(300000), N(21600), 0, N(32612), N(245788)]);
  assert.equal(result.pension_employer_minor, N(27000));
  assert.deepEqual(result.earnings.map((line) => line.amount_minor), [N(150000), N(60000), N(60000), N(30000)]);
});
test('₦1,000,000 with rent relief at its cap and the housing fund', () => {
  // 20% of 3m rent = 600,000, capped at 500,000. Year 12 x (1,000,000 - 72,000 - 12,500) - 500,000 = 10,486,000.
  // Tax 330,000 + 7,486,000 x 18% = 1,677,480, a month 139,790.
  assert.deepEqual(figures(pay({ gross_minor: N(1000000), annual_rent_minor: N(3000000), nhf_enabled: true })), [N(1000000), N(72000), N(12500), N(139790), N(775710)]);
});
test('₦5,000,000 reaches every band', () => {
  // Year 12 x 4,640,000 = 55,680,000. Tax 330,000 + 1,620,000 + 2,730,000 + 5,750,000 + 5,680,000 x 25% = 11,850,000, a month 987,500.
  const result = pay({ gross_minor: N(5000000) });
  assert.deepEqual(figures(result), [N(5000000), N(360000), 0, N(987500), N(3652500)]);
  assert.deepEqual(result.tax.bands.map((band) => band.rate), [0, 15, 18, 21, 23, 25]);
});
test('minimum wage pays no tax; just above it only pays on what passes the first band', () => {
  assert.deepEqual(figures(pay({ gross_minor: N(70000) })), [N(70000), N(5040), 0, 0, N(64960)]);
  // No pension: 12 x 80,000 = 960,000, less 800,000 = 160,000 x 15% = 24,000, a month 2,000.
  const noPension = calculate({ person: { gross_minor: N(80000) }, settings: { ...settings, pension_enabled: false }, period: '2026-12' });
  assert.deepEqual(figures(noPension), [N(80000), 0, 0, N(2000), N(78000)]);
});
test('a bonus is taxed at the rate it reaches, not as if paid every month', () => {
  // On top of 3,340,800 the whole 300,000 sits in the 18% band: 54,000.
  const result = pay({ gross_minor: N(300000) }, { one_off_items: [{ kind: 'allowance', label: 'Bonus', amount_minor: N(300000), taxable: true }] });
  assert.equal(result.tax.one_off_tax_minor, N(54000));
  assert.deepEqual(figures(result), [N(600000), N(21600), 0, N(86612), N(491788)]);
});
test('unused rent relief also covers a bonus', () => {
  // Year 12 x (70,100 - 5,047.20) = 780,633.60, less 500,000 relief = 280,633.60. With a 100,000 bonus still under 800,000: no tax.
  const result = pay({ gross_minor: N(70100), annual_rent_minor: N(2500000) }, { one_off_items: [{ kind: 'allowance', label: 'Bonus', amount_minor: N(100000) }] });
  assert.equal(result.paye_minor, 0);
});
test('allowances, untaxed refunds and deductions land where they should', () => {
  // Taxable 20,000 a month adds 240,000 a year at 18% = 43,200, a month 3,600: 32,612 + 3,600 = 36,212.
  const result = pay({ gross_minor: N(300000), recurring_items: [{ kind: 'allowance', label: 'Data', amount_minor: N(20000), taxable: true }, { kind: 'deduction', label: 'Loan', amount_minor: N(50000) }] },
    { one_off_items: [{ kind: 'allowance', label: 'Travel refund', amount_minor: N(15000), taxable: false }] });
  assert.equal(result.paye_minor, N(36212));
  assert.equal(result.net_minor, N(300000 + 20000 + 15000 - 21600 - 36212 - 50000));
});
test('someone who joins on the 16th is paid 16 of 31 days, exact to the kobo', () => {
  // 300,000 x 16/31 = 154,838.71. Housing and transport 30,967.74 each, other 15,483.87, basic takes the rest: 77,419.36.
  // Pension 8% of 139,354.84 = 11,148.39. Year 12 x 143,690.32 = 1,724,283.84; tax (less 800,000) x 15% / 12 = 11,553.55.
  const result = pay({ gross_minor: N(300000), pay_from: '2026-12-16' });
  assert.deepEqual(result.days, { employed: 16, in_month: 31 });
  assert.deepEqual(result.earnings.map((line) => line.amount_minor), [7741936, 3096774, 3096774, 1548387]);
  assert.deepEqual(figures(result), [15483871, 1114839, 0, 1155355, 13213677]);
});
test('days employed: whole month, leaver, one day, before joining, after leaving, leap February', () => {
  assert.deepEqual([[null, null], [null, '2026-12-10'], ['2026-12-31', null], ['2027-01-01', null], [null, '2026-11-30'], ['2026-12-05', '2026-12-05']].map(([from, until]) => daysEmployed('2026-12', from, until)), [31, 10, 1, 0, 0, 1]);
  assert.equal(daysEmployed('2028-02', null, null), 29);
});
test('an override replaces the days; no days means no salary and no recurring items', () => {
  assert.equal(pay({ gross_minor: N(310000) }, { days_override: 10 }).gross_minor, N(100000));
  assert.equal(pay({ gross_minor: N(310000), recurring_items: [{ kind: 'allowance', label: 'Data', amount_minor: 100 }] }, { days_override: 0 }).gross_minor, 0);
});
test('deductions above pay give a negative net instead of hiding it', () => {
  assert.ok(pay({ gross_minor: N(70000), recurring_items: [{ kind: 'deduction', label: 'Loan', amount_minor: N(90000) }] }).net_minor < 0);
});
test('every payslip adds up, whatever the amounts', () => {
  for (let gross = 1; gross < 900000000; gross = Math.ceil(gross * 1.37) + 13) for (const days of [1, 17, 31]) {
    const result = pay({ gross_minor: gross, nhf_enabled: gross % 2 === 0, annual_rent_minor: gross }, { days_override: days });
    const total = (lines) => lines.reduce((sum, line) => sum + line.amount_minor, 0);
    assert.equal(total(result.earnings), Math.round((gross * days) / 31));
    assert.equal(result.net_minor, total(result.earnings) - total(result.deductions));
    for (const value of figures(result)) assert.ok(Number.isSafeInteger(value) && value >= 0, `${gross} for ${days} days`);
  }
});
test('a split without basic pay never makes basic negative', () => {
  const { earnings, nhf_minor: nhf } = calculate({ person: { gross_minor: 30000001, nhf_enabled: true }, settings: { split: { basic: 0, housing: 5000, transport: 5000, other: 0 }, pension_enabled: true }, period: '2026-12' });
  assert.deepEqual(earnings.map((line) => [line.key, line.amount_minor]), [['basic', 1], ['housing', 15000000], ['transport', 15000000]]);
  assert.ok(Object.is(nhf, 0));
});
test('refuses unusable input', () => {
  for (const bad of [{ gross_minor: 1.5 }, { gross_minor: -1 }, { gross_minor: 100000000001 }, { gross_minor: '100' }]) assert.throws(() => pay(bad), { code: 'PAYROLL_CALCULATION_INVALID' });
  assert.throws(() => pay({}, { period: '2025-12' })); assert.throws(() => pay({}, { period: '2026-13' })); assert.throws(() => pay({}, { days_override: 32 }));
  assert.throws(() => calculate({ person: { gross_minor: 1 }, settings: { split: { basic: 5000, housing: 0, transport: 0, other: 0 } }, period: '2026-12' }));
});
