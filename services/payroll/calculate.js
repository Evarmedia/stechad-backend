// One person's pay for one month, in integer kobo. Pure: no database, no clock (docs/payroll.md, "Calculation").
const fail = (message) => Object.assign(new Error(message), { status: 400, code: 'PAYROLL_CALCULATION_INVALID' });

// Annual PAYE bands on chargeable income, newest first. `width` in kobo; null is everything above.
// Nigeria Tax Act 2025, from PwC and Legal 500 summaries; approved by the accountant 2026-12-25 (docs/payroll-examples.md).
const NAIRA = 100;
const RATES = Object.freeze([{
  effective_from: '2026-01',
  bands: [[800000, 0], [2200000, 15], [9000000, 18], [13000000, 21], [25000000, 23], [null, 25]].map(([width, rate]) => ({ width: width && width * NAIRA, rate })),
  exempt_up_to: 70000 * NAIRA, // a month's taxable pay at or below the national minimum wage
  rent_relief: { percent: 20, cap: 500000 * NAIRA },
  pension: { employee: 8, employer: 10 },
  nhf_tenths: 25, // 2.5%
}]);
// ₦1bn a month: large enough for anyone, small enough that every product below stays an exact integer.
const MAX_MINOR = 100000000000;

const minor = (value, name) => { if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MINOR) throw fail(`${name} must be a whole number of kobo`); return value; };
const percent = (amount, rate) => Math.round((amount * rate) / 100);
const sum = (items) => items.reduce((total, item) => total + item.amount_minor, 0);

function daysIn(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw fail('period must be YYYY-MM');
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
// Calendar days employed in the month. Dates are YYYY-MM-DD, both inclusive, so they compare as text.
function daysEmployed(period, from, until) {
  const last = daysIn(period), start = `${period}-01`, end = `${period}-${last}`;
  if ((from && from > end) || (until && until < start)) return 0;
  const first = from && from > start ? Number(from.slice(8, 10)) : 1;
  const final = until && until < end ? Number(until.slice(8, 10)) : last;
  return Math.max(0, final - first + 1);
}

// Tax on annual chargeable income, in hundredths of a kobo so nothing is rounded before the end.
function annualTax(chargeable, bands) {
  let left = Math.max(0, chargeable), hundredths = 0;
  const used = [];
  for (const { width, rate } of bands) {
    const amount = width === null ? left : Math.min(left, width);
    if (!amount) break;
    used.push({ rate, amount_minor: amount, tax_minor: percent(amount, rate) });
    hundredths += amount * rate; left -= amount;
  }
  return { hundredths, used };
}

function items(list, source) {
  return (list || []).map(({ kind, label, amount_minor: amount, taxable }) => {
    if (!['allowance', 'deduction'].includes(kind) || typeof label !== 'string' || !label.trim()) throw fail('Each pay item needs a kind and a name');
    return { key: source, kind, label: label.trim(), amount_minor: minor(amount, label), taxable: kind === 'allowance' && taxable !== false };
  });
}

function calculate({ person, settings, period, one_off_items: oneOffItems = [], days_override: daysOverride = null }) {
  const inMonth = daysIn(period);
  const rates = RATES.find((entry) => period >= entry.effective_from);
  if (!rates) throw fail('Payroll covers January 2026 onwards');
  const { split } = settings;
  if (['basic', 'housing', 'transport', 'other'].reduce((total, key) => total + split[key], 0) !== 10000) throw fail('The salary split must total 100%');
  const days = daysOverride ?? daysEmployed(period, person.pay_from, person.pay_until);
  if (!Number.isInteger(days) || days < 0 || days > inMonth) throw fail(`Days must be from 0 to ${inMonth}`);

  const base = Math.round((minor(person.gross_minor, 'Monthly gross') * days) / inMonth);
  const part = (key) => Math.floor((base * split[key]) / 10000); // down, so basic is never below 0
  const housing = part('housing'), transport = part('transport'), other = part('other');
  const basic = base - housing - transport - other; // takes the rounding remainder
  const recurring = days ? items(person.recurring_items, 'recurring') : [];
  const oneOff = items(oneOffItems, 'one_off');
  const allowances = (list) => list.filter((item) => item.kind === 'allowance');
  const taxable = (list) => sum(allowances(list).filter((item) => item.taxable));

  const pensionBase = settings.pension_enabled ? basic + housing + transport : 0;
  const pensionEmployee = percent(pensionBase, rates.pension.employee), pensionEmployer = percent(pensionBase, rates.pension.employer);
  const nhf = person.nhf_enabled ? Math.round((basic * rates.nhf_tenths) / 1000) : 0;

  // Regular pay is taxed as if every month were like this one; a one-off adds the extra tax it causes in the year.
  const regular = base + taxable(recurring), extra = taxable(oneOff);
  const relief = Math.min(percent(minor(person.annual_rent_minor || 0, 'Annual rent'), rates.rent_relief.percent), rates.rent_relief.cap);
  const annual = 12 * (regular - pensionEmployee - nhf) - relief; // below 0, unused relief also covers one-offs
  const exempt = regular + extra <= rates.exempt_up_to;
  const onRegular = annualTax(annual, rates.bands), onAll = annualTax(annual + extra, rates.bands);
  const monthly = exempt ? 0 : Math.round(onRegular.hundredths / 1200);
  const oneOffTax = exempt ? 0 : Math.round((onAll.hundredths - onRegular.hundredths) / 100);
  const paye = monthly + oneOffTax;

  const earnings = [
    ...[['basic', 'Basic salary', basic], ['housing', 'Housing allowance', housing], ['transport', 'Transport allowance', transport], ['other', 'Other allowance', other]].map(([key, label, amount]) => ({ key, label, amount_minor: amount, taxable: true })),
    ...allowances([...recurring, ...oneOff]).map(({ key, label, amount_minor: amount, taxable: taxed }) => ({ key, label, amount_minor: amount, taxable: taxed })),
  ].filter((line) => line.amount_minor);
  const deductions = [
    { key: 'paye', label: 'PAYE tax', amount_minor: paye },
    { key: 'pension', label: 'Pension (your 8%)', amount_minor: pensionEmployee },
    { key: 'nhf', label: 'National Housing Fund', amount_minor: nhf },
    ...[...recurring, ...oneOff].filter((item) => item.kind === 'deduction').map(({ key, label, amount_minor: amount }) => ({ key, label, amount_minor: amount })),
  ].filter((line) => line.amount_minor);
  const gross = sum(earnings);
  return {
    period, days: { employed: days, in_month: inMonth }, earnings, deductions,
    gross_minor: gross, paye_minor: paye, pension_employee_minor: pensionEmployee, pension_employer_minor: pensionEmployer, nhf_minor: nhf,
    net_minor: gross - sum(deductions), // may be negative: the payroll refuses to submit and names the person
    tax: {
      effective_from: rates.effective_from, taxable_minor: regular + extra, rent_relief_minor: relief, annual_chargeable_minor: Math.max(0, annual),
      annual_tax_minor: Math.round(onRegular.hundredths / 100), monthly_tax_minor: monthly, one_off_tax_minor: oneOffTax, minimum_wage_exempt: exempt, bands: onRegular.used,
    },
  };
}
module.exports = { calculate, daysEmployed, daysIn, RATES, MAX_MINOR };
