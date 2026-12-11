// Contract step of the global identity expand–migrate–contract transition (ADR 0001).
// After the tenancy, product access and billing cutovers are verified, HR state
// lives only in organization-owned HR profiles. This removes the duplicated legacy
// HR columns from the global users table, archiving their last values first.
const { PROFILE_FIELDS } = require('./tenancyInventory');

// deleted_at/deleted_by_user_id also describe global account soft deletion and stay.
const LEGACY_USER_COLUMNS = Object.freeze(PROFILE_FIELDS.filter((field) => !['deleted_at', 'deleted_by_user_id'].includes(field)));
const ARCHIVE_TABLE = 'legacy_user_columns_archive';
const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;

async function userColumns(client, schema) {
  const { rows } = await client.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', [schema, 'users']);
  return new Set(rows.map((row) => row.column_name));
}
// 'expanded' keeps every legacy column, 'contracted' has none; anything else is unsafe.
function contractionState(columns) {
  const present = LEGACY_USER_COLUMNS.filter((column) => columns.has(column));
  if (present.length === 0) return { state: 'contracted', present };
  if (present.length === LEGACY_USER_COLUMNS.length || present.includes('role_id')) return { state: 'expanded', present };
  return { state: 'partial', present };
}

async function contractLegacyIdentity(client, { schema, mode }) {
  if (!schema || !['dry-run', 'apply', 'verify'].includes(mode)) throw new Error('Explicit schema and contraction mode are required');
  const prerequisites = [];
  const tenancy = await require('./tenancyMigration').migrateTenancy(client, { schema, mode: 'verify' });
  if (!tenancy.ok) prerequisites.push(`tenancy verification failed: ${tenancy.errors.join('; ')}`);
  const products = await require('./productAccessMigration').migrateProductAccess(client, { schema, mode: 'verify' });
  if (!products.ok) prerequisites.push(`product access verification failed: ${products.errors.join('; ')}`);
  const billing = await require('./billing/cutover').migrateBilling(client, { schema, mode: 'verify' });
  if (!billing.ok) prerequisites.push(`billing verification failed: ${billing.errors.join('; ')}`);

  const table = (name) => `${quote(schema)}.${quote(name)}`;
  await client.query('BEGIN');
  try {
    if (mode !== 'apply') await client.query('SET TRANSACTION READ ONLY');
    else await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`stechad-identity-contraction:${schema}`]);
    const columns = await userColumns(client, schema);
    const { state, present } = contractionState(columns);
    const archived = (await client.query('SELECT to_regclass($1) present', [`${quote(schema)}.${quote(ARCHIVE_TABLE)}`])).rows[0].present;
    const report = { mode, ok: true, contracted: state === 'contracted', columns: present, archivable_users: 0, archived_users: null, errors: [...prerequisites] };
    if (state === 'partial') report.errors.push(`Legacy identity columns are partially removed: ${present.join(', ')} remain`);
    if (present.length) {
      const predicate = present.map((column) => `${quote(column)} IS NOT NULL`).join(' OR ');
      report.archivable_users = Number((await client.query(`SELECT count(*) n FROM ${table('users')} WHERE ${predicate}`)).rows[0].n);
    }
    if (archived) report.archived_users = Number((await client.query(`SELECT count(*) n FROM ${table(ARCHIVE_TABLE)}`)).rows[0].n);

    if (mode === 'verify') {
      if (state !== 'contracted') report.errors.push(`Legacy identity columns remain on users: ${present.join(', ')}`);
      if (!archived) report.errors.push(`${ARCHIVE_TABLE} is missing`);
    }
    if (mode === 'apply' && !report.errors.length && state === 'expanded') {
      await client.query(`SELECT 1 FROM ${table('users')} FOR UPDATE`);
      await client.query(`CREATE TABLE IF NOT EXISTS ${table(ARCHIVE_TABLE)} (user_id uuid PRIMARY KEY, legacy_values jsonb NOT NULL, archived_at timestamptz NOT NULL DEFAULT now())`);
      const predicate = present.map((column) => `${quote(column)} IS NOT NULL`).join(' OR ');
      const values = present.map((column) => `'${column}', ${quote(column)}`).join(', ');
      // json_build_object accepts at most 100 arguments; the legacy set is far smaller.
      await client.query(`INSERT INTO ${table(ARCHIVE_TABLE)} (user_id, legacy_values) SELECT user_id, jsonb_strip_nulls(json_build_object(${values})::jsonb) FROM ${table('users')} WHERE ${predicate} ON CONFLICT (user_id) DO NOTHING`);
      for (const index of ['users_role_id', 'users_single_super_admin']) await client.query(`DROP INDEX IF EXISTS ${quote(schema)}.${quote(index)}`);
      await client.query(`ALTER TABLE ${table('users')} ${present.map((column) => `DROP COLUMN ${quote(column)}`).join(', ')}`);
      report.contracted = true; report.columns = [];
      report.archived_users = Number((await client.query(`SELECT count(*) n FROM ${table(ARCHIVE_TABLE)}`)).rows[0].n);
    }
    report.ok = !report.errors.length;
    await client.query(report.ok || mode !== 'apply' ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

// Runtime switch: once the columns are gone, keep the User attribute names (the HR
// facade projects HR profile values under them) but never select them from users.
let applied = false;
function applyContractedIdentityModel(models) {
  if (applied) return;
  const { DataTypes } = require('sequelize');
  const { User } = models;
  for (const column of LEGACY_USER_COLUMNS) {
    if (!User.rawAttributes[column]) continue;
    const { allowNull, defaultValue } = User.rawAttributes[column];
    User.rawAttributes[column] = { type: new DataTypes.VIRTUAL(), allowNull, defaultValue, fieldName: column, field: column, Model: User };
  }
  User.refreshAttributes();
  // The legacy Role join used users.role_id. HR roles come from the tenant context.
  const scope = { ...User.options.defaultScope }; delete scope.include;
  User.options.defaultScope = scope; User._scope = scope;
  User.options.indexes = (User.options.indexes || []).filter((index) => !(index.fields || []).some((field) => LEGACY_USER_COLUMNS.includes(field)));
  applied = true;
}
async function assertIdentityStorage(sequelize, models) {
  const schema = sequelize.options.schema || sequelize.schema;
  const client = await sequelize.connectionManager.getConnection({ type: 'READ' });
  let columns;
  try { columns = await userColumns(client, schema); } finally { await sequelize.connectionManager.releaseConnection(client); }
  const { state, present } = contractionState(columns);
  if (state === 'partial') throw new Error(`Legacy identity columns are partially removed (${present.join(', ')} remain); restore from backup or rerun the contraction`);
  if (state === 'contracted') applyContractedIdentityModel(models);
  return { state };
}

module.exports = { LEGACY_USER_COLUMNS, ARCHIVE_TABLE, contractionState, contractLegacyIdentity, applyContractedIdentityModel, assertIdentityStorage };
