const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// HR Payroll (docs/payroll.md). Amounts are whole kobo; Postgres returns bigint as text, so read them with Number().
const timestamps = { createdAt: 'created_at', updatedAt: 'updated_at' };
const flag = (defaultValue) => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue });
const whole = (defaultValue, type = DataTypes.INTEGER) => ({ type, allowNull: false, defaultValue });
const optional = (type) => ({ type, allowNull: true });
// The platform's master switch (one row). No row means off.
const PayrollSettings = sequelize.define('PayrollSettings', {
  settings_key: { type: DataTypes.STRING(20), primaryKey: true },
  enabled: flag(false),
  updated_by_user_id: optional(DataTypes.UUID),
}, { tableName: 'payroll_settings', ...timestamps });
// How an organization splits gross pay (basis points), pensions and payday.
const PayrollOrganizationSettings = sequelize.define('PayrollOrganizationSettings', {
  organization_id: { type: DataTypes.UUID, primaryKey: true },
  basic_bp: whole(5000), housing_bp: whole(2000), transport_bp: whole(2000), other_bp: whole(1000),
  pension_enabled: flag(true),
  payday: whole(28, DataTypes.SMALLINT),
  revision: whole(0),
}, { tableName: 'payroll_organization_settings', ...timestamps });
// One member's pay details.
const PayrollPerson = sequelize.define('PayrollPerson', {
  organization_id: { type: DataTypes.UUID, primaryKey: true },
  user_id: { type: DataTypes.UUID, primaryKey: true },
  gross_minor: whole(0, DataTypes.BIGINT),
  included: flag(true),
  paid_outside: flag(false),
  annual_rent_minor: whole(0, DataTypes.BIGINT),
  nhf_enabled: flag(false),
  tax_state: optional(DataTypes.STRING(60)),
  tax_id: optional(DataTypes.STRING(40)),
  pension_provider: optional(DataTypes.STRING(120)),
  pension_pin: optional(DataTypes.STRING(40)),
  recurring_items: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  pay_from: optional(DataTypes.DATEONLY),
  pay_until: optional(DataTypes.DATEONLY),
  revision: whole(0),
}, { tableName: 'payroll_people', ...timestamps });
// Every bank account a member gave: one active, at most one waiting for a decision, and the past ones.
const PayrollBankAccount = sequelize.define('PayrollBankAccount', {
  account_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  bank_code: { type: DataTypes.STRING(20), allowNull: false },
  bank_name: { type: DataTypes.STRING(160), allowNull: false },
  account_number: { type: DataTypes.STRING(10), allowNull: false },
  account_name: { type: DataTypes.STRING(200), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false },
  requested_by_user_id: { type: DataTypes.UUID, allowNull: false },
  decided_by_user_id: optional(DataTypes.UUID),
  decided_at: optional(DataTypes.DATE),
  decision_reason: optional(DataTypes.STRING(500)),
}, { tableName: 'payroll_bank_accounts', ...timestamps });
// One organization's pay for one month.
const PayrollRun = sequelize.define('PayrollRun', {
  run_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  period: { type: DataTypes.CHAR(7), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'draft' },
  totals: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  created_by_user_id: { type: DataTypes.UUID, allowNull: false },
  preparer_user_id: optional(DataTypes.UUID), // whoever submitted last; someone else must approve
  submitted_at: optional(DataTypes.DATE),
  returned_by_user_id: optional(DataTypes.UUID),
  returned_at: optional(DataTypes.DATE),
  return_reason: optional(DataTypes.STRING(500)),
  approver_user_id: optional(DataTypes.UUID),
  approved_at: optional(DataTypes.DATE),
  // Why nothing is being sent right now, while `paying`.
  hold_code: optional(DataTypes.STRING(40)),
  hold_reason: optional(DataTypes.STRING(500)),
  held_at: optional(DataTypes.DATE),
  holds_told: optional(DataTypes.JSONB), // the holds people already heard about, until they are over
  // The last Pay again: who asked and when, and its payslips while it waits for approval.
  pay_again_by_user_id: optional(DataTypes.UUID),
  pay_again_at: optional(DataTypes.DATE),
  pay_again_payslips: optional(DataTypes.JSONB),
  revision: whole(0),
}, { tableName: 'payroll_runs', ...timestamps });
// One person's pay in a payroll, with a copy of everything it was worked out from (services/payroll/runs.js).
const PayrollPayslip = sequelize.define('PayrollPayslip', {
  payslip_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  run_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  person: { type: DataTypes.JSONB, allowNull: false },
  settings: { type: DataTypes.JSONB, allowNull: false },
  bank: optional(DataTypes.JSONB),
  one_off_items: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  days_override: optional(DataTypes.SMALLINT),
  paid_outside: flag(false),
  calculation: { type: DataTypes.JSONB, allowNull: false },
  ...Object.fromEntries(['gross', 'paye', 'pension_employee', 'pension_employer', 'nhf', 'net'].map((name) => [`${name}_minor`, { type: DataTypes.BIGINT, allowNull: false }])),
  paid_at: optional(DataTypes.DATE),
  told_at: optional(DataTypes.DATE), // when they heard their payslip is ready
  // The payroll fee (fees.js): when to look at it next, and the usage entries made for it (+1, then -1, and so on).
  fee_due_at: optional(DataTypes.DATE),
  fee_entries: whole(0, DataTypes.SMALLINT),
  revision: whole(0),
}, { tableName: 'payroll_payslips', ...timestamps });
// One transfer from the organization's wallet (services/payroll/payments.js). The database refuses changes to its
// amount, account and reference, a second live one for a payslip, and an unfinished one that nobody will look at.
const PayrollPayment = sequelize.define('PayrollPayment', {
  payment_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false },
  run_id: optional(DataTypes.UUID),
  payslip_id: optional(DataTypes.UUID),
  user_id: optional(DataTypes.UUID),
  attempt: whole(1),
  reference: { type: DataTypes.STRING(60), allowNull: false },
  amount_minor: { type: DataTypes.BIGINT, allowNull: false },
  fee_minor: optional(DataTypes.BIGINT),
  bank: { type: DataTypes.JSONB, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'queued' },
  provider_transaction_id: optional(DataTypes.STRING(100)),
  failure_reason: optional(DataTypes.STRING(500)),
  problem: optional(DataTypes.STRING(40)), // needs STECHAD: nothing else is sent for its payroll meanwhile
  approved_by_user_id: optional(DataTypes.UUID),
  approved_at: { type: DataTypes.DATE, allowNull: false },
  sent_at: optional(DataTypes.DATE),
  settled_at: optional(DataTypes.DATE),
  checks: whole(0),
  next_check_at: optional(DataTypes.DATE),
  claimed_until: optional(DataTypes.DATE), // one worker at a time: whoever holds this talks to Fairsure
}, { tableName: 'payroll_payments', ...timestamps });
// Money going back to the company account STECHAD verified (services/payroll/withdrawals.js). Once approved, its
// payment says how it is getting on.
const PayrollWithdrawal = sequelize.define('PayrollWithdrawal', {
  withdrawal_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  amount_minor: { type: DataTypes.BIGINT, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'waiting' },
  asked_by_user_id: { type: DataTypes.UUID, allowNull: false },
  asked_at: { type: DataTypes.DATE, allowNull: false },
  approved_by_user_id: optional(DataTypes.UUID),
  approved_at: optional(DataTypes.DATE),
  payment_id: optional(DataTypes.UUID),
  holds_told: optional(DataTypes.JSONB), // the problems people were told about
  revision: whole(0),
}, { tableName: 'payroll_withdrawals', ...timestamps });
module.exports = { PayrollSettings, PayrollOrganizationSettings, PayrollPerson, PayrollBankAccount, PayrollRun, PayrollPayslip, PayrollPayment, PayrollWithdrawal };
