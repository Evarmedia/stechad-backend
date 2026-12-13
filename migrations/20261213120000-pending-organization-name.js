'use strict';
// The company name given at business sign-up, kept until the organization is created after email verification.
// It reserves nothing: the organization and its web address are only created then.
const tableOf = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'users', schema: queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public' });
module.exports = {
  async up(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS pending_organization_name VARCHAR(200)`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD CONSTRAINT users_pending_organization_name_valid CHECK (pending_organization_name IS NULL OR char_length(btrim(pending_organization_name)) BETWEEN 2 AND 200)`, { transaction });
    });
  },
  async down(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS users_pending_organization_name_valid`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS pending_organization_name`, { transaction });
    });
  },
};
