'use strict';
// Records which version of the Terms and Privacy Policy a person accepted, and when.
// Accounts created before this have neither; both are set together or not at all.
const tableOf = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'users', schema: queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public' });
module.exports = {
  async up(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS terms_version INTEGER, ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD CONSTRAINT users_terms_valid CHECK ((terms_version IS NULL AND terms_accepted_at IS NULL) OR (terms_version >= 1 AND terms_accepted_at IS NOT NULL))`, { transaction });
    });
  },
  async down(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS users_terms_valid`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS terms_accepted_at, DROP COLUMN IF EXISTS terms_version`, { transaction });
    });
  },
};
