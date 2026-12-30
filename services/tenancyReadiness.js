const { migrateTenancy } = require('./tenancyMigration');

// A deployment must apply and verify tenancy explicitly before serving HR data.
// Verification uses a dedicated pooled connection and never changes search_path.
async function assertTenancyReady(sequelize) {
  const schema = sequelize.options.schema || sequelize.schema;
  if (!schema) throw new Error('DB_SCHEMA is required for tenancy readiness');
  const client = await sequelize.connectionManager.getConnection({ type: 'WRITE' });
  try {
    const checkpoint = await client.query('SELECT to_regclass($1) present', [`${schema}.tenancy_migration_state`]);
    if (!checkpoint.rows[0].present) throw new Error('Apply the explicit tenancy migration before starting the application');
    const report = await migrateTenancy(client, { schema, mode: 'verify' });
    if (!report.ok) throw new Error(`Tenancy verification failed: ${report.errors.join('; ')}`);
    return report;
  } finally { await sequelize.connectionManager.releaseConnection(client); }
}

async function assertApplicationReady(sequelize) {
  // Release tenancy's dedicated connection before checking session models; this
  // also works with a single-connection pool in serverless deployments.
  const tenancy = await assertTenancyReady(sequelize);
  const identity = await require('./legacyIdentityColumns').assertIdentityStorage(sequelize, require('../models'));
  const sessions = await require('./authSessions').assertSessionStorageReady();
  const products = process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? await assertProductAccessReady(sequelize) : null;
  const billing = process.env.BILLING_ENFORCED === 'true' ? await assertBillingReady(sequelize) : null;
  const platform = await assertPlatformStorageReady(sequelize);
  return { tenancy, identity, sessions, products, billing, platform };
}
// Additive platform storage introduced after the explicit cutovers. Serverless
// deployments do not run migrations at startup, so report a missing migration
// as unavailable storage instead of failing individual requests.
const PLATFORM_STORAGE = Object.freeze([
  { table: 'organizations', columns: ['join_code', 'join_code_enabled', 'join_code_rotated_at'], migration: '20261211120000-organization-join-requests.js' },
  { table: 'organization_join_requests', columns: ['request_id', 'status'], migration: '20261211120000-organization-join-requests.js' },
  { table: 'billing_payment_providers', columns: ['provider_key', 'enabled'], migration: '20261211130000-billing-payment-providers.js' },
  { table: 'support_access_grants', columns: ['grant_id', 'expires_at'], migration: '20261211140000-support-access-grants.js' },
  { table: 'demo_requests', columns: ['request_id', 'redacted_at'], migration: '20261212150000-demo-requests.js' },
  { table: 'data_exports', columns: ['export_id', 'status', 'expires_at'], migration: '20261219100000-data-exports.js' },
  { table: 'organizations', columns: ['deactivated_at', 'deactivated_by_user_id'], migration: '20261219110000-organization-deactivation.js' },
  { table: 'billing_subscriptions', columns: ['grace_waived'], migration: '20261219110000-organization-deactivation.js' },
  { table: 'organizations', columns: ['archived_at', 'purge_after', 'purged_at'], migration: '20261219120000-organization-deletion.js' },
  { table: 'users', columns: ['purge_after', 'purged_at'], migration: '20261219130000-account-deletion.js' },
  { table: 'confirmation_codes', columns: ['code_id', 'code_hash', 'expires_at'], migration: '20261219120000-organization-deletion.js' },
  { table: 'ai_settings', columns: ['settings_key', 'config', 'alerts'], migration: '20261220100000-ai-foundation.js' },
  { table: 'ai_usage', columns: ['usage_id', 'cost_usd', 'error_code'], migration: '20261220100000-ai-foundation.js' },
  { table: 'payroll_settings', columns: ['settings_key', 'enabled'], migration: '20261226100000-payroll-people.js' },
  { table: 'payroll_applications', columns: ['application_id', 'director_bvn_encrypted', 'terms_version'], migration: '20261226120000-payroll-wallets.js' },
  { table: 'payroll_application_documents', columns: ['document_id', 'object_name'], migration: '20261226120000-payroll-wallets.js' },
  { table: 'payroll_wallets', columns: ['external_ref', 'approving_until', 'provider_frozen', 'reminded_on'], migration: '20261226140000-payroll-fee.js' },
  { table: 'payroll_organization_settings', columns: ['organization_id', 'revision'], migration: '20261226100000-payroll-people.js' },
  { table: 'payroll_people', columns: ['user_id', 'gross_minor', 'revision'], migration: '20261226100000-payroll-people.js' },
  { table: 'payroll_bank_accounts', columns: ['account_id', 'status', 'decided_by_user_id'], migration: '20261226100000-payroll-people.js' },
  { table: 'payroll_runs', columns: ['run_id', 'status', 'preparer_user_id'], migration: '20261226110000-payroll-payslips.js' },
  { table: 'payroll_payslips', columns: ['payslip_id', 'calculation', 'paid_at', 'fee_due_at'], migration: '20261226140000-payroll-fee.js' },
  { table: 'payroll_payments', columns: ['payment_id', 'reference', 'next_check_at'], migration: '20261226130000-payroll-payments.js' },
  { table: 'payroll_withdrawals', columns: ['withdrawal_id', 'payment_id', 'holds_told'], migration: '20261226150000-payroll-withdrawals.js' },
  { table: 'attendance_entries', columns: ['punctuality'], migration: '20261230100000-attendance-punctuality.js' },
  { table: 'public_holidays', columns: ['public_holiday_id', 'removed_at'], migration: '20261230200000-public-holidays.js' },
  { table: 'holidays', columns: ['public_holiday_id', 'expected'], migration: '20261230200000-public-holidays.js' },
  { table: 'attendance_entries', columns: ['sessions', 'worked_seconds'], migration: '20261231100000-interval-attendance.js' },
  { table: 'hr_profiles', columns: ['interval_agreed_at'], migration: '20261231100000-interval-attendance.js' },
  { table: 'attendance_locations', columns: ['location_id', 'recorded_at'], migration: '20261231100000-interval-attendance.js' },
  { table: 'platform_roles', columns: ['permission_keys', 'deleted_at'], migration: '20261231110000-platform-roles.js' },
  { table: 'sales_settings', columns: ['settings_key', 'copy_to'], migration: '20261231110000-platform-roles.js' },
]);
async function assertPlatformStorageReady(sequelize) {
  const schema = sequelize.options.schema || sequelize.schema;
  if (!schema) throw new Error('DB_SCHEMA is required for platform storage readiness');
  const [rows] = await sequelize.query('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1', { bind: [schema] });
  const present = new Set(rows.map((row) => `${row.table_name}.${row.column_name}`));
  const missing = [...new Set(PLATFORM_STORAGE.filter(({ table, columns }) => columns.some((column) => !present.has(`${table}.${column}`))).map(({ migration }) => migration))];
  if (missing.length) throw new Error(`Apply pending platform migrations before starting the application: ${missing.join(', ')}`);
  return { ok: true };
}
async function assertProductAccessReady(sequelize) {
  const schema = sequelize.options.schema || sequelize.schema;
  if (!schema) throw new Error('DB_SCHEMA is required for product readiness');
  const client = await sequelize.connectionManager.getConnection({ type: 'WRITE' });
  try {
    const report = await require('./productAccessMigration').migrateProductAccess(client, { schema, mode: 'verify' });
    if (!report.ok) throw new Error(report.errors.join('; '));
    return report;
  } finally { await sequelize.connectionManager.releaseConnection(client); }
}
async function assertBillingReady(sequelize) {
  const schema = sequelize.options.schema || sequelize.schema;
  if (!schema) throw new Error('DB_SCHEMA is required for billing readiness');
  const client = await sequelize.connectionManager.getConnection({ type: 'WRITE' });
  try {
    const report = await require('./billing/cutover').migrateBilling(client, { schema, mode: 'verify' });
    if (!report.ok) throw new Error(report.errors.join('; '));
    return report;
  } finally { await sequelize.connectionManager.releaseConnection(client); }
}
module.exports = { assertTenancyReady, assertApplicationReady, assertProductAccessReady, assertBillingReady, assertPlatformStorageReady, PLATFORM_STORAGE };
