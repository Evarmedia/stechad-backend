'use strict';
// A person deletes their own account: `deleted_at` is set at once (sign-in and sessions already refuse
// it) and the account is purged after 30 days. The row stays, renamed "Deleted user", because
// employer records point at it; its email is freed for reuse.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
async function inSchema(queryInterface, fn) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    const schema = schemaOf(queryInterface);
    const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await fn({ quote, run: (sql) => queryInterface.sequelize.query(sql, { transaction }) });
  });
}
module.exports = {
  async up(queryInterface) {
    await inSchema(queryInterface, async ({ quote, run }) => {
      const users = quote('users');
      await run(`ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS purge_after timestamptz NULL`);
      await run(`ALTER TABLE ${users} ADD COLUMN IF NOT EXISTS purged_at timestamptz NULL`);
      await run(`CREATE INDEX IF NOT EXISTS users_purge_due ON ${users} (purge_after) WHERE purge_after IS NOT NULL AND purged_at IS NULL`);
    });
  },
  async down(queryInterface) {
    await inSchema(queryInterface, async ({ quote, run }) => {
      const users = quote('users');
      const [[used]] = await run(`SELECT count(*)::int AS n FROM ${users} WHERE purge_after IS NOT NULL`);
      if (used.n) throw new Error('Accounts have been deleted under this migration; it cannot be rolled back');
      await run(`DROP INDEX IF EXISTS ${queryInterface.queryGenerator.quoteIdentifier(schemaOf(queryInterface))}.users_purge_due`);
      await run(`ALTER TABLE ${users} DROP COLUMN IF EXISTS purged_at`);
      await run(`ALTER TABLE ${users} DROP COLUMN IF EXISTS purge_after`);
    });
  },
};
