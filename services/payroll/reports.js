// The PAYE and pension schedules an organization sends to its tax offices and pension providers (docs/payroll.md,
// "Reports"), made from a month's payslips as they were approved.
const { fail } = require('../billing/domain');
const runs = require('./runs');

const models = () => require('../../models');
const APPROVED = ['paying', 'paid', 'part_paid'];
const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);
const byName = (a, b) => a.name.localeCompare(b.name);
// [heading, key, width]; amounts are kobo here and naira in the file.
const PERSON = [['Name', 'name', 30], ['Employee ID', 'employee_id', 16]];
const money = (heading, key) => [heading, key, 20, true];

function rowOf({ person, settings, calculation: { earnings, tax }, ...slip }) {
  const line = (key) => earnings.find((each) => each.key === key)?.amount_minor || 0, basic = line('basic');
  const [gross, paye, pension, employer, nhf] = ['gross', 'paye', 'pension_employee', 'pension_employer', 'nhf'].map((key) => Number(slip[`${key}_minor`]));
  return {
    name: person.name, employee_id: person.employee_id, state: person.tax_state, tax_id: person.tax_id, provider: person.pension_provider?.trim() || null, pin: person.pension_pin, gross, paye, basic, nhf,
    taxable: tax.taxable_minor, reliefs: pension + nhf + Math.round(tax.rent_relief_minor / 12),
    pensionable: settings.pension_enabled ? basic + line('housing') + line('transport') : 0, employee: pension, employer, both: pension + employer,
  };
}
// One table with its total. Text cells are marked as text, so a name that starts with = stays a name, even when someone edits it.
function addSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map(([header, key, width, amount]) => ({ header, key, width, style: { numFmt: amount ? '#,##0.00' : key === 'people' ? '0' : '@' } }));
  const add = (row) => sheet.addRow(Object.fromEntries(columns.map(([, key, , amount]) => [key, amount ? row[key] / 100 : row[key] ?? null])));
  rows.forEach(add);
  add({ ...Object.fromEntries(columns.filter(([, key, , amount]) => amount || key === 'people').map(([, key]) => [key, total(rows, key)])), [columns[0][1]]: 'Total' }).font = { bold: true };
  sheet.getRow(1).font = { bold: true };
}
// A line for each group, in alphabetical order, with the people who have none last.
function grouped(rows, key, sums, none) {
  const groups = new Map();
  for (const row of rows) { const id = row[key]?.toLowerCase() ?? ''; groups.set(id, [...groups.get(id) || [], row]); }
  // Sorted first: a group is called what its first person by name wrote, whatever order the database answers in.
  for (const members of groups.values()) members.sort(byName);
  return [...groups].sort(([a], [b]) => !a - !b || a.localeCompare(b)).map(([, members]) => ({ group: members[0][key] ?? none, members, people: members.length, ...Object.fromEntries(sums.map((sum) => [sum, total(members, sum)])) }));
}
const REPORTS = {
  paye(workbook, rows) {
    const amounts = [money('Gross pay', 'gross'), money('Taxable pay', 'taxable'), money('Reliefs', 'reliefs'), money('PAYE', 'paye')];
    const states = grouped(rows, 'state', ['gross', 'taxable', 'paye'], 'No tax state');
    addSheet(workbook, 'Summary', [['State', 'group', 24], ['People', 'people', 10], amounts[0], amounts[1], amounts[3]], states);
    for (const { group, members } of states) addSheet(workbook, group, [...PERSON, ['Tax ID', 'tax_id', 20], ...amounts], members);
  },
  pension(workbook, rows) {
    const amounts = [money('Pensionable pay', 'pensionable'), money('Employee 8%', 'employee'), money('Employer 10%', 'employer'), money('Total', 'both')];
    const providers = grouped(rows.filter((row) => row.both), 'provider', ['pensionable', 'employee', 'employer', 'both'], 'No provider'), housing = rows.filter((row) => row.nhf).sort(byName);
    addSheet(workbook, 'Summary', [['Provider', 'group', 30], ['People', 'people', 10], ...amounts], providers);
    addSheet(workbook, 'Contributions', [...PERSON, ['Pension PIN', 'pin', 20], ['Provider', 'provider', 30], ...amounts], providers.flatMap((provider) => provider.members));
    if (housing.length) addSheet(workbook, 'Housing fund', [...PERSON, money('Basic pay', 'basic'), money('Housing fund 2.5%', 'nhf')], housing);
  },
};
async function report(actor, organizationId, kind, period) {
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw fail(400, 'PAYROLL_PERIOD_INVALID', 'Choose a month, like 2026-12');
  const run = await models().PayrollRun.findOne({ where: { organization_id: organizationId, period, status: APPROVED } });
  if (!run) throw fail(404, 'PAYROLL_REPORT_NOT_READY', `There is no approved payroll for ${runs.monthName(period)} yet. This report is ready once it is approved.`);
  const workbook = new (require('exceljs').Workbook)();
  REPORTS[kind](workbook, (await runs.payslipsOf(run)).map(rowOf));
  const file = Buffer.from(await workbook.xlsx.writeBuffer());
  await runs.audit(actor, run, 'report_downloaded', { report: kind });
  return { file, filename: `${kind}-${period}.xlsx` };
}

module.exports = { report };
