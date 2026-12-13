'use strict';
// Talent page slice 2: which jobs are public, and each organization's talent pool status and consent.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      // Jobs open today stay public; new jobs are public only when someone allowed to publish says so.
      await run(`ALTER TABLE ${q('jobs')} ADD COLUMN IF NOT EXISTS show_on_talent_page boolean NOT NULL DEFAULT false`);
      await run(`UPDATE ${q('jobs')} SET show_on_talent_page = true WHERE status = 'active'`);
      // Everyone already in a pool joined before approval existed, so they are approved.
      await run(`ALTER TABLE ${q('talents')}
        ADD COLUMN IF NOT EXISTS pool_status varchar(20) NOT NULL DEFAULT 'approved' CONSTRAINT talents_pool_status_valid CHECK (pool_status IN ('pending', 'approved', 'declined')),
        ADD COLUMN IF NOT EXISTS pool_decided_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS pool_decided_by_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS consented_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS joined_via varchar(30) NULL CONSTRAINT talents_joined_via_valid CHECK (joined_via IS NULL OR joined_via IN ('talent_page', 'invitation', 'legacy')),
        ADD COLUMN IF NOT EXISTS interested_job_id uuid NULL REFERENCES ${q('jobs')}(jobs_id) ON DELETE SET NULL`);
      await run(`CREATE INDEX IF NOT EXISTS talents_organization_pool_status ON ${q('talents')} (organization_id, pool_status)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`DROP INDEX IF EXISTS ${queryInterface.queryGenerator.quoteIdentifier(schemaOf(queryInterface))}.talents_organization_pool_status`);
      await run(`ALTER TABLE ${q('talents')} DROP COLUMN IF EXISTS interested_job_id, DROP COLUMN IF EXISTS joined_via, DROP COLUMN IF EXISTS consented_at, DROP COLUMN IF EXISTS pool_decided_by_user_id, DROP COLUMN IF EXISTS pool_decided_at, DROP COLUMN IF EXISTS pool_status`);
      await run(`ALTER TABLE ${q('jobs')} DROP COLUMN IF EXISTS show_on_talent_page`);
    });
  },
};
