const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// Payroll wallets (docs/payroll.md, slice 3). Amounts are whole kobo; Postgres returns bigint as text, so read them with Number().
const timestamps = { createdAt: 'created_at', updatedAt: 'updated_at' };
const optional = (type) => ({ type, allowNull: true });
const revision = { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 };
// The company and director details STECHAD reviews; one per organization. BVN and NIN are held encrypted,
// only until the wallet is open. Submitting accepts the payroll terms, so who, when and which version are here.
const PayrollApplication = sequelize.define('PayrollApplication', {
  application_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false, unique: true },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'draft' },
  legal_name: optional(DataTypes.STRING(200)),
  rc_number: optional(DataTypes.STRING(20)),
  tin: optional(DataTypes.STRING(20)),
  address: optional(DataTypes.STRING(500)),
  expected_payroll_minor: optional(DataTypes.BIGINT),
  director_first_name: optional(DataTypes.STRING(100)),
  director_last_name: optional(DataTypes.STRING(100)),
  director_phone: optional(DataTypes.STRING(11)),
  director_email: optional(DataTypes.STRING(254)),
  director_date_of_birth: optional(DataTypes.DATEONLY),
  director_bvn_encrypted: optional(DataTypes.TEXT),
  director_bvn_last4: optional(DataTypes.STRING(4)),
  director_nin_encrypted: optional(DataTypes.TEXT),
  director_nin_last4: optional(DataTypes.STRING(4)),
  director_consented_at: optional(DataTypes.DATE),
  withdrawal_bank_code: optional(DataTypes.STRING(20)),
  withdrawal_bank_name: optional(DataTypes.STRING(160)),
  withdrawal_account_number: optional(DataTypes.STRING(10)),
  withdrawal_account_name: optional(DataTypes.STRING(200)),
  submitted_by_user_id: optional(DataTypes.UUID),
  submitted_at: optional(DataTypes.DATE),
  terms_version: optional(DataTypes.INTEGER),
  decided_by_user_id: optional(DataTypes.UUID),
  decided_at: optional(DataTypes.DATE),
  rejection_reason: optional(DataTypes.STRING(1000)),
  provider_problem: optional(DataTypes.STRING(500)), // why Fairsure last refused, in our words
  revision,
}, { tableName: 'payroll_applications', ...timestamps });
// At most one of each kind; the file itself is in private storage.
const PayrollApplicationDocument = sequelize.define('PayrollApplicationDocument', {
  document_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(30), allowNull: false },
  object_name: { type: DataTypes.TEXT, allowNull: false },
  type: { type: DataTypes.STRING(40), allowNull: false },
  size_bytes: { type: DataTypes.INTEGER, allowNull: false },
}, { tableName: 'payroll_application_documents', ...timestamps });
// The organization's sub-user wallet at Fairsure. `creating` is committed before Fairsure is called.
const PayrollWallet = sequelize.define('PayrollWallet', {
  organization_id: { type: DataTypes.UUID, primaryKey: true },
  external_ref: { type: DataTypes.STRING(80), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'creating' },
  provider_wallet_id: optional(DataTypes.STRING(100)),
  account_number: optional(DataTypes.STRING(20)),
  bank_name: optional(DataTypes.STRING(160)),
  tier: optional(DataTypes.STRING(30)),
  spend_restricted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  opened_at: optional(DataTypes.DATE),
  approving_until: optional(DataTypes.DATE), // one approval at a time: whoever holds this talks to Fairsure
  frozen_at: optional(DataTypes.DATE),
  frozen_by_user_id: optional(DataTypes.UUID),
  freeze_reason: optional(DataTypes.STRING(1000)),
  provider_frozen: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }, // Fairsure confirmed the freeze
  reminded_on: optional(DataTypes.DATEONLY), // the last payday reminder (reminders.js)
  leftover_told_at: optional(DataTypes.DATE), // STECHAD was told money is left after the organization was erased (closing.js)
  revision,
}, { tableName: 'payroll_wallets', ...timestamps });
module.exports = { PayrollApplication, PayrollApplicationDocument, PayrollWallet };
