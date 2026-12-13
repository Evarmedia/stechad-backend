'use strict';
// The talent pool columns from 20261213150000 point at a person and a job. On a database that has
// finished the tenancy cutover, startup also requires those references to stay inside one organization,
// using the same constraint names `migrate-tenancy --apply` gives them (services/tenancyMigration.js).
// A database before the cutover gets them from that command instead.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;
const RELATIONS = Object.freeze([
  { column: 'pool_decided_by_user_id', parent: 'users', referenced: 'organization_memberships', key: 'user_id' },
  { column: 'interested_job_id', parent: 'jobs', referenced: 'jobs', key: 'jobs_id' },
]);
const names = ({ column, parent }) => ({ constraint: constraintName(`talents:${column}:${parent}`, 'same_org'), index: constraintName('talents', column, 'fk_index') });

module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema });
      const qi = (name) => queryInterface.queryGenerator.quoteIdentifier(name);
      if (!(await run('SELECT to_regclass($1) present', [`${schema}.tenancy_migration_state`]))[0].present) return;
      for (const relation of RELATIONS) {
        const { constraint, index } = names(relation);
        await run(`CREATE INDEX IF NOT EXISTS ${qi(index)} ON ${q('talents')} (organization_id, ${qi(relation.column)})`);
        const found = await run('SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3', [schema, 'talents', constraint]);
        if (found.length) continue;
        await run(`ALTER TABLE ${q('talents')} ADD CONSTRAINT ${qi(constraint)} FOREIGN KEY (organization_id, ${qi(relation.column)}) REFERENCES ${q(relation.referenced)} (organization_id, ${qi(relation.key)}) NOT VALID`);
        // Like the cutover, rows that point outside their organization are kept and reported by startup, not deleted.
        const [{ n }] = await run(`SELECT count(*)::int n FROM ${q('talents')} c WHERE c.${qi(relation.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q(relation.referenced)} p WHERE p.organization_id = c.organization_id AND p.${qi(relation.key)} = c.${qi(relation.column)})`);
        if (!n) await run(`ALTER TABLE ${q('talents')} VALIDATE CONSTRAINT ${qi(constraint)}`);
      }
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema });
      const qi = (name) => queryInterface.queryGenerator.quoteIdentifier(name);
      for (const relation of RELATIONS) {
        const { constraint, index } = names(relation);
        await queryInterface.sequelize.query(`ALTER TABLE ${q('talents')} DROP CONSTRAINT IF EXISTS ${qi(constraint)}`, { transaction });
        await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ${qi(schema)}.${qi(index)}`, { transaction });
      }
    });
  },
};
