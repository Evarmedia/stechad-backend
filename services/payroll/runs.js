// An organization's payroll for a month, from draft to submitted (docs/payroll.md, "Payroll states").
// A payslip copies the salary, settings and bank account it was worked out from, so what was submitted is
// what is approved, paid and reported, whatever changes later. Audits name what was done, never amounts.
const { isDeepStrictEqual } = require('node:util');
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { pagination } = require('../../utils/http');
const { recordAudit } = require('../../utils/audit');
const { getWorkforceMoment } = require('../../utils/attendanceScheduler');
const { calculate, daysEmployed, daysIn, RATES } = require('./calculate');
const access = require('./access');
const people = require('./people');
const { organizationSettings } = require('./settings');

const PAYOUT_LIMIT_MINOR = 100000000; // ₦1,000,000, the most Fairsure sends in one transfer
const models = () => require('../../models');
const MONEY = ['gross_minor', 'paye_minor', 'pension_employee_minor', 'pension_employer_minor', 'nhf_minor', 'net_minor'];
const COPIED = ['person', 'settings', 'bank', 'one_off_items', 'days_override', 'paid_outside', 'calculation'];
// Postgres returns bigint as text.
const amounts = (row) => Object.fromEntries(MONEY.map((key) => [key, Number(row[key])]));
const monthName = (period) => new Date(`${period}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const audit = (actor, run, action, changes, transaction, target = { target_type: 'PayrollRun', target_id: run.run_id }) => recordAudit({ action: `payroll.${action}`, ...target, organizationId: run.organization_id, actor, changes: { period: run.period, ...changes } }, transaction);

// A payslip's figures from what it holds.
function workOut(period, { person, settings, one_off_items, days_override }) {
  const { days, earnings, deductions, tax, ...result } = calculate({ person, settings, period, one_off_items, days_override });
  return { calculation: { days, earnings, deductions, tax }, ...amounts(result) };
}
// The payslips a draft would hold if it were made now, keeping the preparer's edits on the ones it has.
async function compose(run, current, transaction) {
  const everyone = await people.toPay(run.organization_id, transaction);
  const { split, pension_enabled } = await organizationSettings(run.organization_id, transaction);
  const held = new Map(current.map((row) => [row.user_id, row]));
  return everyone.filter(({ person }) => daysEmployed(run.period, person.pay_from, person.pay_until) > 0).map(({ user_id, person, bank }) => {
    const old = held.get(user_id);
    const edited = old && old.paid_outside !== old.person.paid_outside;
    const inputs = { person, settings: { split, pension_enabled }, bank, one_off_items: old?.one_off_items ?? [], days_override: old?.days_override ?? null, paid_outside: edited ? old.paid_outside : person.paid_outside };
    return { user_id, ...inputs, ...workOut(run.period, inputs) };
  });
}
const content = (row) => [...COPIED.map((key) => row[key]), amounts(row)];
// What differs between a draft and the live salaries, people, settings and bank details.
async function differences(run, current, transaction) {
  const fresh = await compose(run, current, transaction);
  const held = new Map(current.map((row) => [row.user_id, row])), staying = new Set(fresh.map((row) => row.user_id));
  return {
    added: fresh.filter((row) => !held.has(row.user_id)),
    changed: fresh.filter((row) => held.has(row.user_id) && !isDeepStrictEqual(content(row), content(held.get(row.user_id)))).map((row) => ({ ...row, payslip_id: held.get(row.user_id).payslip_id, revision: held.get(row.user_id).revision + 1 })),
    removed: current.filter((row) => !staying.has(row.user_id)),
  };
}
// Bring a draft's payslips up to date in one insert and one delete, however many people there are.
async function bringUpToDate(run, current, transaction) {
  const { PayrollPayslip } = models();
  const { added, changed, removed } = await differences(run, current, transaction);
  await PayrollPayslip.bulkCreate([...added, ...changed].map((row) => ({ ...row, run_id: run.run_id, organization_id: run.organization_id })), { transaction, updateOnDuplicate: [...COPIED, ...MONEY, 'revision'] });
  if (removed.length) await PayrollPayslip.destroy({ where: { organization_id: run.organization_id, payslip_id: removed.map((row) => row.payslip_id) }, transaction });
  return { added: added.length, changed: changed.length, removed: removed.length };
}
const payslipsOf = (run, transaction) => models().PayrollPayslip.findAll({ where: { organization_id: run.organization_id, run_id: run.run_id }, raw: true, transaction });
async function totalsOf(run, transaction) {
  const [row] = await people.select(`SELECT COUNT(*) AS people, ${MONEY.map((key) => `COALESCE(SUM(${key}), 0) AS ${key}`).join(', ')},
    COUNT(*) FILTER (WHERE NOT paid_outside AND net_minor > 0) AS wallet_people, COALESCE(SUM(net_minor) FILTER (WHERE NOT paid_outside), 0) AS wallet_net_minor
    FROM ${people.table('payroll_payslips')} WHERE organization_id = :organizationId AND run_id = :runId`, { organizationId: run.organization_id, runId: run.run_id }, transaction);
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
}

// Why a payslip can't be submitted. Each problem names the person.
function problemsOf(row) {
  const { name } = row.person, net = Number(row.net_minor);
  return [
    !row.person.gross_minor && ['missing_pay', `${name} has no monthly pay yet. Add it under People and pay, or leave them out of payroll.`],
    row.person.left && !row.person.pay_until && ['missing_last_day', `${name} has left. Set their last day of pay under People and pay, or leave them out of payroll.`],
    !row.paid_outside && !row.bank && ['missing_bank', `${name} has no bank account yet. They add it on their profile, or you mark them as paid outside.`],
    net < 0 && ['negative_net', `${name}'s deductions are more than their pay.`],
    !row.paid_outside && net > PAYOUT_LIMIT_MINOR && ['over_limit', `${name}'s net pay is over ₦1,000,000, the most one transfer can carry. Mark them as paid outside.`],
  ].filter(Boolean).map(([code, message]) => ({ user_id: row.user_id, payslip_id: row.payslip_id, name, code, message }));
}

// Each payslip's payment that counts, by payslip ID: the live one, or the last one that failed.
const CURRENT = "ORDER BY payslip_id, (status = 'failed'), attempt DESC";
async function paymentsOf(run, transaction) {
  const rows = await people.select(`SELECT DISTINCT ON (payslip_id) * FROM ${people.table('payroll_payments')} WHERE organization_id = :organizationId AND run_id = :runId ${CURRENT}`, { organizationId: run.organization_id, runId: run.run_id }, transaction);
  return new Map(rows.map((row) => [row.payslip_id, row]));
}
async function paymentTotals(rows) {
  if (!rows.length) return new Map();
  const found = await people.select(`SELECT run_id, COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'succeeded') AS paid, COUNT(*) FILTER (WHERE status = 'failed') AS failed,
    COUNT(*) FILTER (WHERE status NOT IN ('succeeded', 'failed')) AS unfinished,
    COALESCE(SUM(amount_minor) FILTER (WHERE status = 'succeeded'), 0) AS paid_minor, COALESCE(SUM(fee_minor) FILTER (WHERE status = 'succeeded'), 0) AS fees_minor
    FROM (SELECT DISTINCT ON (payslip_id) run_id, status, amount_minor, fee_minor FROM ${people.table('payroll_payments')} WHERE organization_id = :organizationId AND run_id IN (:runIds) ${CURRENT}) latest GROUP BY run_id`, { organizationId: rows[0].organization_id, runIds: rows.map((row) => row.run_id) });
  return new Map(found.map(({ run_id, ...counts }) => [run_id, Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value)]))]));
}
async function runViews(rows) {
  const named = await people.names([...new Set(rows.flatMap((row) => [row.created_by_user_id, row.preparer_user_id, row.returned_by_user_id, row.approver_user_id, row.pay_again_by_user_id]).filter(Boolean))]);
  const who = (userId) => named.get(userId) || null, payments = await paymentTotals(rows);
  return rows.map((row) => ({
    id: row.run_id, period: row.period, status: row.status, revision: row.revision, totals: row.totals,
    created_at: row.created_at, created_by: who(row.created_by_user_id), preparer: who(row.preparer_user_id), submitted_at: row.submitted_at,
    returned: row.returned_at && { by: who(row.returned_by_user_id), at: row.returned_at, reason: row.return_reason },
    approver: who(row.approver_user_id), approved_at: row.approved_at, hold: row.hold_code && { code: row.hold_code, reason: row.hold_reason, since: row.held_at }, payments: payments.get(row.run_id) || null,
    pay_again: row.pay_again_payslips && { by: who(row.pay_again_by_user_id), at: row.pay_again_at, payslip_ids: row.pay_again_payslips },
  }));
}
const runView = async (run) => (await runViews([run]))[0];
const paymentView = (row) => ({ status: row.status, attempt: row.attempt, fee_minor: row.fee_minor === null ? null : Number(row.fee_minor), failure_reason: row.failure_reason, sent_at: row.sent_at, settled_at: row.settled_at });
const payslipView = (row, payment) => ({
  id: row.payslip_id, user_id: row.user_id,
  ...Object.fromEntries(['name', 'employee_id', 'job_title', 'left', 'tax_state', 'tax_id', 'pension_provider', 'pension_pin'].map((key) => [key, row.person[key]])),
  monthly_gross_minor: row.person.gross_minor,
  bank: row.bank && { bank_name: row.bank.bank_name, last4: row.bank.account_number.slice(-4), account_name: row.bank.account_name },
  paid_outside: row.paid_outside, one_off_items: row.one_off_items, days_override: row.days_override,
  days: row.calculation.days, earnings: row.calculation.earnings, deductions: row.calculation.deductions, ...amounts(row), tax: row.calculation.tax,
  paid_at: row.paid_at, payment: payment ? paymentView(payment) : null, revision: row.revision,
});

const runNotFound = () => fail(404, 'PAYROLL_RUN_NOT_FOUND', 'Payroll not found');
const payslipNotFound = () => fail(404, 'PAYROLL_PAYSLIP_NOT_FOUND', 'Payslip not found');
const stale = () => fail(409, 'PAYROLL_CHANGED', 'Someone else changed this. Reload to see their changes.');
const find = (organizationId, id, options) => (isUUID(id) ? models().PayrollRun.findOne({ where: { run_id: id, organization_id: organizationId }, ...options }) : null);

async function list(organizationId, query = {}) {
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const { rows, count } = await models().PayrollRun.findAndCountAll({ where: { organization_id: organizationId }, order: [['period', 'DESC'], ['created_at', 'DESC'], ['run_id', 'ASC']], limit, offset });
  return { runs: await runViews(rows), total: count };
}
// shortcut: reads the whole payroll to page it (a draft's problems and freshness need every payslip anyway); page in SQL if organizations pass a few thousand people.
async function get(organizationId, id, query = {}) {
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const search = people.searchText(query).toLowerCase();
  // The run first: if someone saves in between, its revision is the older one and the next change is refused.
  const run = await find(organizationId, id);
  if (!run) throw runNotFound();
  const rows = await payslipsOf(run), payments = await paymentsOf(run);
  const draft = run.status === 'draft';
  const problems = draft ? rows.flatMap(problemsOf) : [];
  const stuck = new Set([...problems, ...[...payments.values()].filter((payment) => payment.status === 'failed')].map((each) => each.payslip_id));
  const matching = rows.filter(({ person }) => `${person.name} ${person.employee_id || ''}`.toLowerCase().includes(search))
    .sort((a, b) => stuck.has(b.payslip_id) - stuck.has(a.payslip_id) || a.person.name.localeCompare(b.person.name) || a.user_id.localeCompare(b.user_id));
  return {
    run: await runView(run), payslips: matching.slice(offset, offset + limit).map((row) => payslipView(row, payments.get(row.payslip_id))), total: matching.length, problems,
    out_of_date: draft && Object.values(await differences(run, rows)).some((found) => found.length > 0),
  };
}

async function create(actor, organizationId, input) {
  const period = input?.period, first = RATES.at(-1).effective_from, last = getWorkforceMoment().add(1, 'month').format('YYYY-MM');
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period < first || period > last) throw fail(400, 'PAYROLL_PERIOD_INVALID', `Choose a month from ${monthName(first)} to ${monthName(last)}`);
  const run = await db.transaction(async (transaction) => {
    const row = await models().PayrollRun.create({ organization_id: organizationId, period, created_by_user_id: actor.user_id }, { transaction })
      .catch((error) => { throw error.name === 'SequelizeUniqueConstraintError' ? fail(409, 'PAYROLL_RUN_EXISTS', `There is already a payroll for ${monthName(period)}`) : error; });
    await bringUpToDate(row, [], transaction);
    await audit(actor, row, 'run_created', {}, transaction);
    return row.update({ totals: await totalsOf(row, transaction) }, { transaction });
  });
  return runView(run);
}

const wrongStatus = (run) => fail(409, 'PAYROLL_WRONG_STATUS', `This can't be done while the payroll is ${run.status.replace('_', ' ')}. Reload to see the latest.`);
// One change at a time: the payroll is locked, in one of these states, and the one the person saw.
async function change(organizationId, id, statuses, revision, action) {
  const run = await db.transaction(async (transaction) => {
    const row = await find(organizationId, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw runNotFound();
    if (!statuses.includes(row.status)) throw wrongStatus(row);
    if (revision !== undefined && row.revision !== revision) throw stale();
    return row.update({ ...await action(row, transaction), revision: row.revision + 1 }, { transaction });
  });
  return runView(run);
}
const seen = (input) => input?.revision ?? null; // a missing revision is a stale one

function editsFrom(input, period) {
  const invalid = (message) => fail(400, 'PAYROLL_PAYSLIP_INVALID', message);
  const { days_override, paid_outside } = input, inMonth = daysIn(period);
  if (typeof paid_outside !== 'boolean') throw invalid('paid_outside must be true or false');
  if (days_override !== null && (!Number.isInteger(days_override) || days_override < 0 || days_override > inMonth)) throw invalid(`Days to pay must be from 0 to ${inMonth}`);
  let items;
  try { items = people.payItems(input.one_off_items); } catch (error) { throw invalid(error.message); }
  return { one_off_items: items, days_override, paid_outside };
}
async function editPayslip(actor, organizationId, id, payslipId, input) {
  let payslip;
  const run = await change(organizationId, id, ['draft'], undefined, async (row, transaction) => {
    payslip = isUUID(payslipId) ? await models().PayrollPayslip.findOne({ where: { payslip_id: payslipId, run_id: row.run_id, organization_id: organizationId }, transaction }) : null;
    if (!payslip) throw payslipNotFound();
    if (payslip.revision !== seen(input)) throw stale();
    const edits = editsFrom(input, row.period);
    const changed = Object.keys(edits).filter((key) => !isDeepStrictEqual(edits[key], payslip[key]));
    await payslip.update({ ...edits, ...workOut(row.period, { ...payslip.get(), ...edits }), revision: payslip.revision + 1 }, { transaction });
    await audit(actor, row, 'payslip_updated', { user_id: payslip.user_id, changed_fields: changed }, transaction, { target_type: 'PayrollPayslip', target_id: payslip.payslip_id });
    return { totals: await totalsOf(row, transaction) };
  });
  return { payslip: payslipView(payslip), run };
}
const refresh = (actor, organizationId, id, input) => change(organizationId, id, ['draft'], seen(input), async (run, transaction) => {
  const people_changed = await bringUpToDate(run, await payslipsOf(run, transaction), transaction);
  await audit(actor, run, 'run_refreshed', people_changed, transaction);
  return { totals: await totalsOf(run, transaction) };
});
const submit = (actor, organizationId, id, input) => change(organizationId, id, ['draft'], seen(input), async (run, transaction) => {
  // Everything is worked out again from the live details; the draft must hold exactly that.
  const rows = await payslipsOf(run, transaction);
  if (Object.values(await differences(run, rows, transaction)).some((found) => found.length)) throw fail(409, 'PAYROLL_OUT_OF_DATE', 'Salaries, people, settings or bank details changed since this draft was made. Refresh it and check it again.');
  if (!rows.length) throw fail(422, 'PAYROLL_EMPTY', 'There is nobody in this payroll');
  const problems = rows.flatMap(problemsOf);
  if (problems.length) throw Object.assign(fail(422, 'PAYROLL_HAS_PROBLEMS', problems.length === 1 ? problems[0].message : `${problems.length} problems must be fixed before you can submit. ${problems[0].message}`), { problems });
  await audit(actor, run, 'run_submitted', {}, transaction);
  await access.notifyHolders(organizationId, ['approve'], actor.user_id, { title: 'Payroll to approve', message: `The payroll for ${monthName(run.period)} is waiting for approval.`, path: `/admin/payroll/runs/${run.run_id}`, kind: 'payroll.submitted' }, transaction);
  return { status: 'submitted', preparer_user_id: actor.user_id, submitted_at: new Date(), returned_by_user_id: null, returned_at: null, return_reason: null };
});
const sendBack = (actor, organizationId, id, input, { can_approve }) => change(organizationId, id, ['submitted'], seen(input), async (run, transaction) => {
  const own = run.preparer_user_id === actor.user_id;
  if (!own && !can_approve) throw fail(403, 'PAYROLL_FORBIDDEN', 'Only an approver, or the person who submitted this payroll, can return it');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if ((input.reason != null && typeof input.reason !== 'string') || reason.length > 500 || (!reason && !own)) throw fail(400, 'PAYROLL_REASON_INVALID', 'Say why, in up to 500 characters, so the preparer knows what to change');
  await audit(actor, run, 'run_returned', {}, transaction);
  if (!own) await access.notify(organizationId, [run.preparer_user_id], { title: 'Payroll returned', message: `The payroll for ${monthName(run.period)} was returned to you. Open it to see why.`, path: `/admin/payroll/runs/${run.run_id}`, kind: 'payroll.returned' }, transaction);
  return { status: 'draft', returned_by_user_id: actor.user_id, returned_at: new Date(), return_reason: reason || null };
});
const cancel = (actor, organizationId, id, input) => change(organizationId, id, ['draft', 'submitted'], seen(input), async (run, transaction) => {
  await audit(actor, run, 'run_cancelled', { from: run.status }, transaction);
  return { status: 'cancelled' };
});

// A person's own payslips, once they are settled. Paying someone else again doesn't hide the ones already announced.
async function mine(organizationId, userId) {
  const rows = await people.select(`SELECT slip.payslip_id AS id, run.period, slip.gross_minor, slip.net_minor, slip.paid_outside, slip.paid_at
    FROM ${people.table('payroll_payslips')} slip JOIN ${people.table('payroll_runs')} run ON run.run_id = slip.run_id AND run.organization_id = slip.organization_id
    WHERE slip.organization_id = :organizationId AND slip.user_id = :userId AND (run.status IN ('paid', 'part_paid') OR slip.told_at IS NOT NULL) AND (slip.paid_outside OR slip.paid_at IS NOT NULL)
    ORDER BY run.period DESC`, { organizationId, userId });
  return rows.map((row) => ({ ...row, gross_minor: Number(row.gross_minor), net_minor: Number(row.net_minor) }));
}
async function payslipPdf(organizationId, id) {
  const { PayrollPayslip, PayrollRun, Organization } = models();
  const payslip = isUUID(id) ? await PayrollPayslip.findOne({ where: { payslip_id: id, organization_id: organizationId }, raw: true }) : null;
  if (!payslip) throw payslipNotFound();
  const run = await PayrollRun.findByPk(payslip.run_id), organization = await Organization.findByPk(organizationId, { attributes: ['name'] });
  return require('./payslipPdf')({ organization: organization.name, period: run.period, month: monthName(run.period), status: run.status, payslip: { ...payslip, ...amounts(payslip) } });
}
async function minePdf(organizationId, userId, id) {
  if (!(await mine(organizationId, userId)).some((row) => row.id === id)) throw payslipNotFound();
  return payslipPdf(organizationId, id);
}

module.exports = {
  list, get, create, editPayslip, refresh, submit, sendBack, cancel, mine, payslipPdf, minePdf, problemsOf, PAYOUT_LIMIT_MINOR,
  // For approving and paying.
  find, change, seen, audit, monthName, payslipsOf, paymentsOf, runView, payslipView, runNotFound, payslipNotFound, wrongStatus, stale,
};
