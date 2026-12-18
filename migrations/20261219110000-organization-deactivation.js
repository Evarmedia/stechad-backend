'use strict';
// Owners can deactivate an organization: nothing is deleted, members lose access until an owner
// reactivates it. `deactivated` is separate from the platform's `suspended`; a platform suspension
// of a deactivated organization returns it to `deactivated` when lifted. A reactivated organization
// whose paid period ended meanwhile gets no grace period: `billing_subscriptions.grace_waived`.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
async function withTable(queryInterface, fn) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    const schema = schemaOf(queryInterface);
    const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await fn({ table: quote('organizations'), users: quote('users'), subscriptions: quote('billing_subscriptions'), run: (sql) => queryInterface.sequelize.query(sql, { transaction }) });
  });
}
module.exports = {
  async up(queryInterface) {
    await withTable(queryInterface, async ({ table, users, subscriptions, run }) => {
      await run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS organizations_status_valid`);
      await run(`ALTER TABLE ${table} ADD CONSTRAINT organizations_status_valid CHECK (status IN ('active','deactivated','suspended','archived'))`);
      await run(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS deactivated_at timestamptz NULL`);
      await run(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS deactivated_by_user_id uuid NULL REFERENCES ${users} (user_id) ON DELETE SET NULL`);
      // Owner deactivation is recorded with its time; a deactivated organization always has one.
      await run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS organizations_deactivation_recorded`);
      await run(`ALTER TABLE ${table} ADD CONSTRAINT organizations_deactivation_recorded CHECK (status <> 'deactivated' OR deactivated_at IS NOT NULL)`);
      await run(`ALTER TABLE ${subscriptions} ADD COLUMN IF NOT EXISTS grace_waived boolean NOT NULL DEFAULT false`);
    });
  },
  async down(queryInterface) {
    await withTable(queryInterface, async ({ table, subscriptions, run }) => {
      const [[{ count }]] = await run(`SELECT count(*)::int AS count FROM ${table} WHERE status = 'deactivated' OR deactivated_at IS NOT NULL`);
      if (count) throw new Error(`${count} organizations are deactivated; reactivate them before reverting this migration`);
      await run(`ALTER TABLE ${subscriptions} DROP COLUMN IF EXISTS grace_waived`);
      await run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS organizations_deactivation_recorded`);
      await run(`ALTER TABLE ${table} DROP COLUMN IF EXISTS deactivated_by_user_id`);
      await run(`ALTER TABLE ${table} DROP COLUMN IF EXISTS deactivated_at`);
      await run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS organizations_status_valid`);
      await run(`ALTER TABLE ${table} ADD CONSTRAINT organizations_status_valid CHECK (status IN ('active','suspended','archived'))`);
    });
  },
};
