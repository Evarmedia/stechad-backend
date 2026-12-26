// The people an organization can pay, and each one's pay details. Everyone with an active HR profile whose
// role isn't talent is payable, and so is someone who left (suspended or removed) with saved pay, until the
// month after their last day, so their last month can be paid. Audits name the fields that changed, never
// their values.
const { randomUUID } = require('node:crypto');
const { QueryTypes } = require('sequelize');
const db = require('../../config/database');
const { fail, integer } = require('../billing/domain');
const { isUUID } = require('../tenantContext');
const { pagination } = require('../../utils/http');
const { getWorkforceMoment } = require('../../utils/attendanceScheduler');
const { recordAudit } = require('../../utils/audit');
const { editable } = require('./settings');

const table = (tableName) => db.getQueryInterface().queryGenerator.quoteTable({ tableName, schema: db.options.schema });
const DISPLAY_NAME = "COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.email)";
// Suspending or removing someone changes only the membership; removing them in HR also archives their profile;
// revoking their HR access changes only the product assignment. Their role stays on the profile each way, so
// talent are still left out.
const LEFT = "(member.status <> 'active' OR p.archived_at IS NOT NULL OR p.deleted_at IS NOT NULL OR access.status IS DISTINCT FROM 'active')";
const monthStart = (back = 0) => `${getWorkforceMoment().subtract(back, 'month').format('YYYY-MM')}-01`;
const lastMonth = () => monthStart(1);
// Every table is joined on the organization as well as the person. A deleted account is never payable.
const payable = () => `FROM ${table('hr_profiles')} p
  JOIN ${table('organization_memberships')} member ON member.membership_id = p.membership_id AND member.organization_id = p.organization_id
  JOIN ${table('users')} u ON u.user_id = p.user_id AND u.deleted_at IS NULL AND u.purge_after IS NULL AND u.purged_at IS NULL
  JOIN ${table('roles')} r ON r.role_id = p.role_id AND r.organization_id = p.organization_id AND r.role_key <> 'talent'
  LEFT JOIN ${table('product_assignments')} access ON access.organization_id = p.organization_id AND access.membership_id = p.membership_id AND access.product_key = 'hr'
  LEFT JOIN ${table('departments')} d ON d.department_id = p.department_id AND d.organization_id = p.organization_id
  LEFT JOIN ${table('payroll_people')} pay ON pay.organization_id = p.organization_id AND pay.user_id = p.user_id
  LEFT JOIN ${table('payroll_bank_accounts')} bank ON bank.organization_id = p.organization_id AND bank.user_id = p.user_id AND bank.status = 'active'
  LEFT JOIN ${table('payroll_bank_accounts')} change ON change.organization_id = p.organization_id AND change.user_id = p.user_id AND change.status = 'pending'
  WHERE p.organization_id = :organizationId AND (NOT ${LEFT} OR (pay.user_id IS NOT NULL
    AND (pay.pay_until IS NULL OR pay.pay_until >= '${lastMonth()}') AND (pay.included OR GREATEST(pay.updated_at, member.updated_at) >= '${lastMonth()}')))`;
const select = (sql, replacements, transaction) => db.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

const ITEM_KEYS = ['id', 'kind', 'label', 'amount_minor', 'taxable'];
const TEXT = { tax_state: 60, tax_id: 40, pension_provider: 120, pension_pin: 40 };
// Where PAYE is filed: the 36 states and the capital territory. The PAYE report groups people by it.
const STATES = Object.freeze(['Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue', 'Borno', 'Cross River', 'Delta', 'Ebonyi', 'Edo', 'Ekiti', 'Enugu', 'FCT Abuja', 'Gombe', 'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi', 'Kogi', 'Kwara', 'Lagos', 'Nasarawa', 'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo', 'Plateau', 'Rivers', 'Sokoto', 'Taraba', 'Yobe', 'Zamfara']);
const MAX_MINOR = 100000000000; // ₦1bn: the pay calculation's own limit, so a saved salary can always be worked out
const FLAGS = ['included', 'paid_outside', 'nhf_enabled'];
const SETUP_COLUMNS = `${[...Object.keys(TEXT), ...FLAGS, 'gross_minor', 'annual_rent_minor', 'recurring_items', 'revision'].map((key) => `pay.${key}`).join(', ')},
      TO_CHAR(pay.pay_from, 'YYYY-MM-DD') AS pay_from, TO_CHAR(pay.pay_until, 'YYYY-MM-DD') AS pay_until`;
// The API's `setup`, always with the same keys in the same order. Postgres returns bigint as text.
const setupView = (row) => ({
  gross_minor: Number(row.gross_minor), included: row.included, paid_outside: row.paid_outside, annual_rent_minor: Number(row.annual_rent_minor), nhf_enabled: row.nhf_enabled,
  tax_state: row.tax_state, tax_id: row.tax_id, pension_provider: row.pension_provider, pension_pin: row.pension_pin,
  recurring_items: row.recurring_items.map((item) => Object.fromEntries(ITEM_KEYS.map((key) => [key, item[key]]))),
  pay_from: row.pay_from, pay_until: row.pay_until, revision: row.revision,
});

const invalid = (message) => fail(400, 'PAYROLL_PERSON_INVALID', message);
function amount(value, name, min = 0) {
  try { return integer(value, name, { min, max: MAX_MINOR }); } catch { throw invalid(`${name} must be a whole number of kobo from ${min} to ${MAX_MINOR}`); }
}
// The database can't store broken characters, and control characters don't belong in a name.
const readable = (value) => typeof value === 'string' && value.isWellFormed() && !/\p{Cc}/u.test(value);
function optionalText(value, name, max) {
  if (value === null) return null;
  if (!readable(value) || value.trim().length > max) throw invalid(`${name} can be up to ${max} plain characters`);
  return value.trim() || null;
}
function optionalDate(value, name) {
  if (value === null || value === '') return null;
  // Round-trip through Date so 2026-02-30 is refused.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw invalid(`${name} must be a date like 2026-01-31`);
  return value;
}
// Recurring items, and a payslip's one-off items.
function payItems(value) {
  if (!Array.isArray(value) || value.length > 20) throw invalid('List at most 20 pay items');
  const items = value.map((item) => {
    if (!item || !['allowance', 'deduction'].includes(item.kind)) throw invalid('Each pay item must be an allowance or a deduction');
    if (!readable(item.label) || !item.label.trim() || item.label.trim().length > 80) throw invalid('Each pay item needs a name of up to 80 characters');
    if (typeof item.taxable !== 'boolean') throw invalid('taxable must be true or false');
    if (item.id != null && (typeof item.id !== 'string' || !/^[\w-]{1,64}$/.test(item.id))) throw invalid('A pay item has an invalid id');
    return { id: item.id ?? randomUUID(), kind: item.kind, label: item.label.trim(), amount_minor: amount(item.amount_minor, 'The amount of a pay item', 1), taxable: item.taxable };
  });
  if (new Set(items.map((item) => item.id)).size !== items.length) throw invalid('Pay items must have different ids');
  return items;
}
function validate(input) {
  if (!input || typeof input !== 'object') throw invalid('Send the whole setup');
  for (const key of FLAGS) if (typeof input[key] !== 'boolean') throw invalid(`${key} must be true or false`);
  const values = {
    gross_minor: amount(input.gross_minor, 'Monthly gross'), annual_rent_minor: amount(input.annual_rent_minor, 'Annual rent'),
    ...Object.fromEntries(FLAGS.map((key) => [key, input[key]])),
    ...Object.fromEntries(Object.entries(TEXT).map(([key, max]) => [key, optionalText(input[key], key, max)])),
    recurring_items: payItems(input.recurring_items),
    pay_from: optionalDate(input.pay_from, 'pay_from'), pay_until: optionalDate(input.pay_until, 'pay_until'),
  };
  if (values.tax_state && !STATES.includes(values.tax_state)) throw invalid('Choose a state from the list');
  if (values.pay_from && values.pay_until && values.pay_until < values.pay_from) throw invalid('The last day of pay must be on or after the first');
  return values;
}

// The profile photo, if there is one and it can still be opened.
const avatarUrl = async (name) => (name ? require('../../config/gcpStorage').getV4ReadSignedUrl(name).catch(() => null) : null);
async function personView(row) {
  return {
    user_id: row.user_id, name: row.name, email: row.email, employee_id: row.employee_id, job_title: row.job_title, department: row.department, avatar: await avatarUrl(row.avatar_object_name), left: row.has_left,
    setup: row.revision === null ? null : setupView(row),
    bank: { status: !row.account_number ? 'missing' : row.change_waiting ? 'pending' : 'active', bank_name: row.bank_name, last4: row.account_number ? row.account_number.slice(-4) : null, account_name: row.account_name },
  };
}
function searchText({ search = '' }) {
  if (typeof search !== 'string' || search.length > 100) throw fail(400, 'PAYROLL_SEARCH_INVALID', 'Search for up to 100 characters');
  return search.trim();
}
async function list(organizationId, query = {}) {
  const { limit, offset } = pagination({ page: query.page, limit: query.size });
  const search = searchText(query);
  const matching = `${payable()}${search ? ` AND CONCAT_WS(' ', ${DISPLAY_NAME}, u.email, p.employee_id) ILIKE :search` : ''}`;
  const values = { organizationId, limit, offset, search: `%${search.replace(/[\\%_]/g, '\\$&')}%` };
  const [rows, [{ total }], [summary]] = await Promise.all([
    select(`SELECT u.user_id, ${DISPLAY_NAME} AS name, u.email, u.avatar_object_name, p.employee_id, p.job_title, d.name AS department, ${LEFT} AS has_left,
      ${SETUP_COLUMNS},
      bank.bank_name, bank.account_number, bank.account_name, change.account_id IS NOT NULL AS change_waiting
      ${matching} ORDER BY LOWER(${DISPLAY_NAME}), u.user_id LIMIT :limit OFFSET :offset`, values),
    select(`SELECT COUNT(*) AS total ${matching}`, values),
    select(`SELECT COUNT(*) AS people,
      COUNT(*) FILTER (WHERE paid AND this_month AND has_pay AND has_bank) AS ready,
      COUNT(*) FILTER (WHERE paid AND NOT has_pay) AS missing_pay,
      COUNT(*) FILTER (WHERE paid AND NOT has_bank) AS missing_bank,
      COALESCE(SUM(gross) FILTER (WHERE paid AND this_month), 0) AS monthly_gross_minor
      FROM (SELECT COALESCE(pay.included, true) AS paid, COALESCE(pay.gross_minor, 0) AS gross, COALESCE(pay.gross_minor, 0) > 0 AS has_pay,
        COALESCE(pay.paid_outside, false) OR bank.account_id IS NOT NULL AS has_bank,
        CASE WHEN pay.pay_until IS NULL THEN NOT ${LEFT} ELSE pay.pay_until >= '${monthStart()}' END AS this_month ${payable()}) everyone`, values),
  ]);
  return { people: await Promise.all(rows.map(personView)), total: Number(total), summary: Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, Number(value)])) };
}
// Names and emails of these people, if the organization can pay them.
async function payees(organizationId, userIds, transaction) {
  return userIds.length ? select(`SELECT u.user_id, ${DISPLAY_NAME} AS name, u.first_name, u.email ${payable()} AND p.user_id IN (:userIds)`, { organizationId, userIds }, transaction) : [];
}

// Everyone a payroll pays, with what it copies onto their payslip: who they are, their saved pay (0 when
// nothing is saved yet) and the bank account in use.
const NO_SETUP = { gross_minor: 0, paid_outside: false, annual_rent_minor: 0, nhf_enabled: false, tax_state: null, tax_id: null, pension_provider: null, pension_pin: null, recurring_items: [], pay_from: null, pay_until: null };
async function toPay(organizationId, transaction) {
  const rows = await select(`SELECT u.user_id, ${DISPLAY_NAME} AS name, p.employee_id, p.job_title, ${LEFT} AS has_left, ${SETUP_COLUMNS},
    bank.bank_code, bank.bank_name, bank.account_number, bank.account_name ${payable()} AND COALESCE(pay.included, true)`, { organizationId }, transaction);
  return rows.map((row) => {
    const { included, revision, ...setup } = row.revision === null ? NO_SETUP : setupView(row);
    return {
      user_id: row.user_id, person: { name: row.name, employee_id: row.employee_id, job_title: row.job_title, left: row.has_left, ...setup },
      bank: row.account_number ? { bank_code: row.bank_code, bank_name: row.bank_name, account_number: row.account_number, account_name: row.account_name } : null,
    };
  });
}
// { user_id, name } for each of these accounts, by ID.
async function names(userIds, transaction) {
  const rows = userIds.length ? await select(`SELECT u.user_id, ${DISPLAY_NAME} AS name FROM ${table('users')} u WHERE u.user_id IN (:userIds)`, { userIds }, transaction) : [];
  return new Map(rows.map((row) => [row.user_id, row]));
}

async function save(actor, organizationId, userId, input) {
  const values = validate(input);
  return db.transaction(async (transaction) => {
    if (!isUUID(userId) || !(await payees(organizationId, [userId], transaction)).length) throw fail(404, 'PAYROLL_PERSON_NOT_FOUND', "This person isn't on your payroll");
    const row = await editable(require('../../models').PayrollPerson, { organization_id: organizationId, user_id: userId }, input.revision, transaction);
    const before = setupView(row);
    const changed = Object.keys(values).filter((key) => JSON.stringify(values[key]) !== JSON.stringify(before[key]));
    await row.update({ ...values, revision: row.revision + 1 }, { transaction });
    await recordAudit({ action: 'payroll.person_updated', target_type: 'PayrollPerson', target_id: userId, organizationId, actor, changes: { changed_fields: changed } }, transaction);
    return setupView(row);
  });
}

module.exports = { STATES, list, payees, toPay, names, save, payItems, searchText, payable, LEFT, select, table };
