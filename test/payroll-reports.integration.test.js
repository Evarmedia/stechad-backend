// PAYE and pension reports (docs/payroll.md, slice 5): real numbers that add up to the payroll, and nobody else's.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll reports HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const ExcelJS = require('exceljs');
  let h, m;
  before(async () => { h = await require('./support/payrollHarness').start(url, 'reports'); ({ m } = h); });
  after(() => h.stop());
  const ask = (c, as, kind, period = '2026-12') => h.raw(`/payroll/reports/${kind}?period=${period}`, { as, organization: c.organization });
  async function open(response) {
    assert.equal(response.status, 200); const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(await response.arrayBuffer());
    return { workbook, sheets: Object.fromEntries(workbook.worksheets.map((sheet) => [sheet.name, sheet.getSheetValues().slice(1).map((row) => Array.from(row).slice(1).map((value) => value ?? null))])) };
  }
  const refused = async (response, status, code) => h.refused((async () => ({ status: (await response).status, ...await (await response).json() }))(), status, code);

  test('the reports hold what was approved, add up to the payroll and keep strange names as text', async () => {
    const c = await h.company({ staff: 5 }), [ada, ben, chi, dan, efe] = c.staff;
    await ada.update({ first_name: '=HYPERLINK("http://evil")', last_name: '+1' });
    await h.payOf(c, ada, { tax_id: '@SUM(A1)', pension_provider: 'ARM ', annual_rent_minor: 120000000 });
    await h.payOf(c, ben, { tax_state: 'Ogun', pension_provider: 'arm', nhf_enabled: true, paid_outside: true });
    await h.payOf(c, chi, { tax_state: null, pension_provider: null, pension_pin: null });
    await h.payOf(c, dan, { gross_minor: 6000000 }); h.transfers.set(efe.account, ['FAILED']);
    const run = await h.submitted(c); await refused(ask(c, c.preparer, 'paye'), 404, 'PAYROLL_REPORT_NOT_READY');
    await h.approve(c, run); await h.finish(c); assert.equal((await m.PayrollRun.findByPk(run.id)).status, 'part_paid');
    // What changes after approval isn't in it.
    await h.payOf(c, efe, { gross_minor: 99000000, tax_state: 'Kano' });
    const { totals } = await m.PayrollRun.findByPk(run.id), naira = (key) => totals[`${key}_minor`] / 100;

    const response = await ask(c, c.approver, 'paye');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="paye-2026-12.xlsx"'); assert.match(response.headers.get('content-type'), /spreadsheetml/); assert.equal(response.headers.get('cache-control'), 'no-store');
    const { workbook, sheets } = await open(response);
    assert.deepEqual(Object.keys(sheets), ['Summary', 'Lagos', 'Ogun', 'No tax state']);
    assert.deepEqual(sheets.Summary[0], ['State', 'People', 'Gross pay', 'Taxable pay', 'PAYE']);
    assert.deepEqual(sheets.Summary.slice(1).map((row) => row.slice(0, 3)), [['Lagos', 3, 660000], ['Ogun', 1, 300000], ['No tax state', 1, 300000], ['Total', 5, 1260000]]);
    assert.deepEqual([sheets.Summary.at(-1)[2], sheets.Summary.at(-1)[4]], [naira('gross'), naira('paye')]);
    const people = ['Lagos', 'Ogun', 'No tax state'].flatMap((state) => sheets[state].slice(1, -1));
    assert.equal(Math.round(people.reduce((sum, row) => sum + row[6] * 100, 0)), totals.paye_minor); assert.equal(people.length, totals.people);
    // Ada: 8% of ₦270,000 and a twelfth of ₦240,000 (20% of the rent) come off first. Dan earns the minimum wage.
    const first = sheets.Lagos.find((row) => row[0].startsWith('=')); assert.deepEqual([first[0], first[2], first[3], first[4], first[5]], ['=HYPERLINK("http://evil") +1', '@SUM(A1)', 300000, 300000, 41600]);
    assert.equal(sheets.Lagos.find((row) => row[0] === 'Dan Eze')[6], 0);
    workbook.eachSheet((sheet) => sheet.eachRow((row) => row.eachCell((cell) => { assert.ok([ExcelJS.ValueType.String, ExcelJS.ValueType.Number].includes(cell.type)); assert.equal(cell.formula, undefined); if (cell.type === ExcelJS.ValueType.String && Number(cell.row) > 1 && cell.value.startsWith('=')) assert.equal(cell.numFmt, '@'); })));

    const pension = (await open(await ask(c, c.preparer, 'pension'))).sheets;
    assert.deepEqual(Object.keys(pension), ['Summary', 'Contributions', 'Housing fund']);
    assert.deepEqual(pension.Summary.slice(1).map((row) => row.slice(0, 2)), [['ARM', 2], ['Stanbic', 2], ['No provider', 1], ['Total', 5]]);
    assert.deepEqual(pension.Summary.at(-1).slice(3), [naira('pension_employee'), naira('pension_employer'), naira('pension_employee') + naira('pension_employer')]);
    assert.deepEqual(pension.Contributions.find((row) => row[0] === 'Ben Eze').slice(2), ['PEN1', 'arm', 270000, 21600, 27000, 48600]);
    assert.equal(Math.round(pension.Contributions.slice(1, -1).reduce((sum, row) => sum + row[7] * 100, 0)), totals.pension_employee_minor + totals.pension_employer_minor);
    assert.deepEqual(pension['Housing fund'].slice(1).map((row) => [row[0], row[2], row[3]]), [['Ben Eze', 150000, 3750], ['Total', 150000, naira('nhf')]]);
    const audits = await m.AuditLog.findAll({ where: { organization_id: c.id, action: 'payroll.report_downloaded' }, order: [['occurred_at', 'ASC']] });
    assert.deepEqual(audits.map((row) => [row.actor_user_id, row.changes]), [[c.approver.user_id, { period: '2026-12', report: 'paye' }], [c.preparer.user_id, { period: '2026-12', report: 'pension' }]]);
  });

  test('only people with a payroll permission get a report, of their own organization, for a real month', async () => {
    const c = await h.company({ staff: 1 }), other = await h.company({ staff: 1 }), [ada] = c.staff, run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    for (const kind of ['paye', 'pension']) {
      await refused(ask(c, ada, kind), 403, 'PAYROLL_FORBIDDEN'); await refused(ask(other, other.preparer, kind), 404, 'PAYROLL_REPORT_NOT_READY');
      assert.equal((await ask(c, other.preparer, kind)).status, 403);
      for (const period of ['2026-13', '', '2026-1', "2026-12'"]) await refused(ask(c, c.preparer, kind, period), 400, 'PAYROLL_PERIOD_INVALID');
      await refused(ask(c, c.preparer, kind, '2026-11'), 404, 'PAYROLL_REPORT_NOT_READY');
      assert.equal((await ask(c, c.owner, kind)).status, 200); // set up the organization, so an HR super admin
    }
    await h.switchTo(false); await refused(ask(c, c.preparer, 'paye'), 403, 'PAYROLL_OFF'); await h.switchTo(true);
  });
}
