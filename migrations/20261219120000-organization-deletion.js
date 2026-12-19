'use strict';
// Owners delete a deactivated organization: it is archived at once and its data purged after 30 days.
// The organization row stays (its slug is reserved forever, and billing records point at it).
// Confirmation codes are emailed six-digit codes for actions that also need a typed phrase.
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
      const organizations = quote('organizations');
      await run(`ALTER TABLE ${organizations} ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL`);
      await run(`ALTER TABLE ${organizations} ADD COLUMN IF NOT EXISTS archived_by_user_id uuid NULL REFERENCES ${quote('users')} (user_id) ON DELETE SET NULL`);
      await run(`ALTER TABLE ${organizations} ADD COLUMN IF NOT EXISTS purge_after timestamptz NULL`);
      await run(`ALTER TABLE ${organizations} ADD COLUMN IF NOT EXISTS purged_at timestamptz NULL`);
      await run(`ALTER TABLE ${organizations} DROP CONSTRAINT IF EXISTS organizations_archive_recorded`);
      await run(`ALTER TABLE ${organizations} ADD CONSTRAINT organizations_archive_recorded CHECK (status <> 'archived' OR (archived_at IS NOT NULL AND purge_after IS NOT NULL))`);
      await run(`CREATE INDEX IF NOT EXISTS organizations_purge_due ON ${organizations} (purge_after) WHERE status = 'archived' AND purged_at IS NULL`);
      await run(`CREATE TABLE IF NOT EXISTS ${quote('confirmation_codes')} (
        code_id uuid PRIMARY KEY,
        purpose varchar(40) NOT NULL CONSTRAINT confirmation_codes_purpose_valid CHECK (purpose IN ('organization_deletion','account_deletion')),
        user_id uuid NOT NULL REFERENCES ${quote('users')} (user_id) ON DELETE CASCADE,
        organization_id uuid NULL REFERENCES ${organizations} (organization_id) ON DELETE RESTRICT,
        code_hash varchar(128) NOT NULL,
        attempts integer NOT NULL DEFAULT 0 CONSTRAINT confirmation_codes_attempts_valid CHECK (attempts >= 0),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS confirmation_codes_lookup ON ${quote('confirmation_codes')} (user_id, purpose, created_at)`);
    });
  },
  async down(queryInterface) {
    await inSchema(queryInterface, async ({ quote, run }) => {
      const organizations = quote('organizations');
      const [[{ count }]] = await run(`SELECT count(*)::int AS count FROM ${organizations} WHERE archived_at IS NOT NULL`);
      if (count) throw new Error(`${count} organizations are deleted or awaiting purge; this migration can't be reverted`);
      await run(`DROP TABLE IF EXISTS ${quote('confirmation_codes')}`);
      await run(`DROP INDEX IF EXISTS ${queryInterface.queryGenerator.quoteIdentifier(schemaOf(queryInterface))}.organizations_purge_due`);
      await run(`ALTER TABLE ${organizations} DROP CONSTRAINT IF EXISTS organizations_archive_recorded`);
      for (const column of ['purged_at', 'purge_after', 'archived_by_user_id', 'archived_at']) await run(`ALTER TABLE ${organizations} DROP COLUMN IF EXISTS ${column}`);
    });
  },
};
