'use strict';
// Talent page slice 4a: talent can leave a pool. The Talent row stays (applications point at it) and is marked "left".
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`ALTER TABLE ${q('talents')} DROP CONSTRAINT IF EXISTS talents_pool_status_valid`);
      await run(`ALTER TABLE ${q('talents')} ADD CONSTRAINT talents_pool_status_valid CHECK (pool_status IN ('pending', 'approved', 'declined', 'left'))`);
      await run(`ALTER TABLE ${q('talents')} ADD COLUMN IF NOT EXISTS pool_left_at timestamptz NULL`);
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      // People who left no longer have an active membership, so "declined" keeps them out as before.
      await run(`UPDATE ${q('talents')} SET pool_status = 'declined' WHERE pool_status = 'left'`);
      await run(`ALTER TABLE ${q('talents')} DROP COLUMN IF EXISTS pool_left_at`);
      await run(`ALTER TABLE ${q('talents')} DROP CONSTRAINT IF EXISTS talents_pool_status_valid`);
      await run(`ALTER TABLE ${q('talents')} ADD CONSTRAINT talents_pool_status_valid CHECK (pool_status IN ('pending', 'approved', 'declined'))`);
    });
  },
};
