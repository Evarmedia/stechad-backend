// The payslip PDF without a database: what it says, and that long names and many lines keep every page readable.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculate } = require('../services/payroll/calculate');
const payslipPdf = require('../services/payroll/payslipPdf');
const pdfPages = require('./support/pdfText');

const settings = { split: { basic: 5000, housing: 2000, transport: 2000, other: 1000 }, pension_enabled: true };
async function make({ person = {}, one_off_items = [], status = 'paid', organization = 'Kora Studio', ...rest } = {}) {
  const who = { name: 'Ada Eze', employee_id: 'KS-002', job_title: 'Designer', gross_minor: 30000000, annual_rent_minor: 0, nhf_enabled: false, tax_state: 'Lagos', tax_id: 'TIN-7788', pension_provider: 'Stanbic IBTC', pension_pin: 'PEN100200300', recurring_items: [], pay_from: null, pay_until: null, ...person };
  const { days, earnings, deductions, tax, ...money } = calculate({ person: who, settings, period: '2026-12', one_off_items });
  const { file, filename } = await payslipPdf({ organization, period: '2026-12', month: 'December 2026', status, payslip: { person: who, bank: { bank_name: 'Access Bank', account_number: '0123456789', account_name: 'ADA EZE' }, calculation: { days, earnings, deductions, tax }, ...money, paid_outside: false, paid_at: new Date('2026-12-28T10:00:00Z'), ...rest } });
  return { filename, pages: pdfPages(file) };
}

test('a payslip shows the organization, person, year, every line, the net pay and the tax working', async () => {
  const { filename, pages } = await make({ one_off_items: [{ kind: 'allowance', label: 'Bonus', amount_minor: 30000000, taxable: true }] });
  assert.equal(filename, 'Payslip 2026-12 Ada Eze.pdf');
  assert.equal(pages.length, 1, 'an ordinary payslip fits one page');
  // Example E of docs/payroll-examples.md.
  const lines = pages[0].split('\n');
  for (const text of ['Kora Studio', 'Payslip, December 2026', 'Paid on 28 December 2026', 'Ada Eze', 'KS-002', 'Designer', '1 to 31 December 2026', 'Lagos', 'TIN-7788', 'Stanbic IBTC', 'PEN100200300', 'Access Bank, account ending 6789',
    'Basic salary', '150,000.00', 'Bonus', '300,000.00', '600,000.00', 'PAYE tax', '86,612.00', '21,600.00', 'Net pay', 'NGN 491,788.00', 'Employer pension contribution', '27,000.00', '3,340,800.00', '340,800.00 at 18%', '61,344.00', '391,344.00', '32,612.00', '54,000.00']) assert.ok(lines.includes(text), `${text}\n${pages[0]}`);
  assert.doesNotMatch(pages[0], /0123456789|12345/, 'the bank account is its last four digits');
});

test('a payslip that is not paid says so', async () => {
  const first = async (values) => (await make({ paid_at: null, ...values })).pages[0];
  assert.match(await first({ status: 'draft' }), /Draft\. This payslip is not final\./);
  assert.match(await first({ status: 'cancelled' }), /Cancelled\./);
  for (const status of ['submitted', 'paying', 'part_paid']) assert.match(await first({ status }), /Not paid yet/);
  assert.match(await first({ status: 'paying', paid_outside: true }), /Not paid yet/);
  const outside = await first({ paid_outside: true });
  assert.match(outside, /Paid outside STECHAD/); assert.doesNotMatch(outside, /account ending/);
});

test('part months, untaxed lines and the minimum wage are explained', async () => {
  const { pages: [text] } = await make({ person: { gross_minor: 7000000, pay_from: '2026-12-16' }, one_off_items: [{ kind: 'allowance', label: 'Travel refund', amount_minor: 500000, taxable: false }] });
  assert.match(text, /1 to 31 December 2026 \(16 of 31 days\)/); assert.match(text, /Travel refund \(not taxed\)/);
  assert.match(text, /No PAYE this month: taxable pay is at or below the national minimum wage\./);
});

test('long names and forty long lines run over several pages, each numbered, with nothing lost', async () => {
  const label = (index) => `Line ${index} ${'long words that go on '.repeat(3)}`.slice(0, 80).trim();
  const items = (kind, from) => Array.from({ length: 20 }, (_, index) => ({ id: String(from + index), kind, label: label(from + index), amount_minor: 100000 + from + index, taxable: true }));
  const { pages, filename } = await make({ organization: 'Kora Studio International Holdings '.repeat(6).trim(), person: { name: 'Oluwaseunfunmi '.repeat(14).trim(), job_title: 'W'.repeat(150), recurring_items: items('allowance', 100) }, one_off_items: items('deduction', 200) });
  assert.ok(pages.length >= 2 && pages.length <= 4, `${pages.length} pages`);
  pages.forEach((text, index) => assert.match(text, new RegExp(`Page ${index + 1} of ${pages.length}\\.`)));
  const all = pages.join('\n');
  for (let index = 0; index < 20; index += 1) for (const from of [100, 200]) {
    assert.ok(all.includes(`Line ${from + index} `)); assert.ok(all.includes(`1,00${Math.floor((from + index) / 100)}.${String((from + index) % 100).padStart(2, '0')}`), `amount ${from + index}`);
  }
  assert.equal(all.match(/Oluwaseunfunmi/g).length, 14); assert.equal(all.match(/Net pay/g).length, 1);
  assert.ok(filename.length < 120);
});

test('letters the built-in font lacks are written plainly, never garbled', async () => {
  const { printable } = payslipPdf;
  assert.equal(printable('Ọlá Ṣadé Ẹ̀bùn'), 'Olá Sadé Ebùn'); assert.equal(printable('Bonus ₦5,000'), 'Bonus NGN 5,000');
  assert.equal(printable('Data\n– “plan”'), 'Data – “plan”'); assert.equal(printable('李 😀'), '? ?');
  const { pages: [text], filename } = await make({ person: { name: 'Ọlá Ṣadé' } });
  assert.match(text, /Olá Sadé/); assert.equal(filename, 'Payslip 2026-12 Ola Sade.pdf');
});
