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
  const sessions = await require('./authSessions').assertSessionStorageReady();
  const products = process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? await assertProductAccessReady(sequelize) : null;
  const billing = process.env.BILLING_ENFORCED === 'true' ? await assertBillingReady(sequelize) : null;
  return { tenancy, sessions, products, billing };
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
module.exports = { assertTenancyReady, assertApplicationReady, assertProductAccessReady, assertBillingReady };
