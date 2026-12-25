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
module.exports = { PayrollSettings, PayrollOrganizationSettings, PayrollPerson, PayrollBankAccount };
