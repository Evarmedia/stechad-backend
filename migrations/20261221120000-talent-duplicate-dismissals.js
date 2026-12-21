'use strict';
// Possible duplicate sign-ups (6c): an admin can say two talents in their organization are not the same
// person. Each dismissed pair is kept once, lower talent id first, so the flag never comes back for it.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface);
    const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${quote('talent_duplicate_dismissals')} (
        dismissal_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        talent_id uuid NOT NULL REFERENCES ${quote('talents')} (talent_id) ON DELETE CASCADE,
        other_talent_id uuid NOT NULL REFERENCES ${quote('talents')} (talent_id) ON DELETE CASCADE,
        dismissed_by_user_id uuid REFERENCES ${quote('users')} (user_id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK (talent_id < other_talent_id)
      )`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS talent_duplicate_dismissals_pair ON ${quote('talent_duplicate_dismissals')} (organization_id, talent_id, other_talent_id)`);
      await run(`CREATE INDEX IF NOT EXISTS talent_duplicate_dismissals_other ON ${quote('talent_duplicate_dismissals')} (other_talent_id)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'talent_duplicate_dismissals', schema: schemaOf(queryInterface) });
  },
};
