'use strict';
// Platform on/off switch per payment processor. Paystack keeps working as
// before; Flutterwave and FairsurePay start disabled until a platform admin
// enables them after adding their keys.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const table = queryInterface.queryGenerator.quoteTable({ tableName: 'billing_payment_providers', schema: schemaOf(queryInterface) });
      const users = queryInterface.queryGenerator.quoteTable({ tableName: 'users', schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${table} (
        provider_key varchar(40) PRIMARY KEY CONSTRAINT billing_payment_providers_key_valid CHECK (provider_key IN ('paystack','flutterwave','fairsure')),
        enabled boolean NOT NULL DEFAULT false,
        updated_by_user_id uuid NULL REFERENCES ${users}(user_id) ON DELETE RESTRICT,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`INSERT INTO ${table} (provider_key, enabled, created_at, updated_at) VALUES ('paystack', true, now(), now()), ('flutterwave', false, now(), now()), ('fairsure', false, now(), now()) ON CONFLICT (provider_key) DO NOTHING`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'billing_payment_providers', schema: schemaOf(queryInterface) });
  },
};
