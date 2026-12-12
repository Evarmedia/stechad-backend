'use strict';
// Adds the 'expired' payment status: a payment with no final answer from its
// provider after 24 hours stops holding seats and stops being polled.
const tableOf = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'billing_payments', schema: queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public' });
const check = (statuses) => `CHECK (consent_revision>=0 AND status IN (${statuses.map(status => `'${status}'`).join(',')}))`;
const before = ['initializing', 'pending', 'unknown', 'failed', 'succeeded'];
module.exports = {
  async up(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS billing_payments_valid`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD CONSTRAINT billing_payments_valid ${check([...before, 'expired'])}`, { transaction });
    });
  },
  async down(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      // Expired payments never received money; they are failed attempts under the old rule.
      await queryInterface.sequelize.query(`UPDATE ${table} SET status='failed' WHERE status='expired'`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS billing_payments_valid`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD CONSTRAINT billing_payments_valid ${check(before)}`, { transaction });
    });
  },
};
