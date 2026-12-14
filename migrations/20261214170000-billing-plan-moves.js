'use strict';
// A platform plan move (issue #74) schedules a subscription's next plan through the existing
// pending plan, with the earliest date it may apply: the first renewal at least 30 days after notice.
// A customer's own scheduled change leaves this empty and applies at the next renewal as before.
const tableOf = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'billing_subscriptions', schema: queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public' });
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE ${tableOf(queryInterface)} ADD COLUMN IF NOT EXISTS pending_not_before TIMESTAMPTZ`);
  },
  async down(queryInterface) {
    const table = tableOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      // Without the date, the old rules would apply a move at the next renewal, before its notice ends.
      await queryInterface.sequelize.query(`UPDATE ${table} SET pending_plan_id=NULL, pending_seat_quantity=NULL WHERE pending_not_before IS NOT NULL`, { transaction });
      await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS pending_not_before`, { transaction });
    });
  },
};
