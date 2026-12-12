'use strict';
// Records whether a payment used test or live provider keys. Invoices stay
// immutable snapshots: an invoice's mode is read from the payment that settled
// it. Existing payments stay NULL: their mode was never recorded.
const tableOf = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'billing_payments', schema: queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public' });
module.exports = {
  async up(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS mode varchar(10) NULL`);
      await run(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS billing_payments_mode_valid`);
      await run(`ALTER TABLE ${table} ADD CONSTRAINT billing_payments_mode_valid CHECK (mode IS NULL OR mode IN ('test','live'))`);
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE ${tableOf(queryInterface)} DROP COLUMN IF EXISTS mode`);
  },
};
