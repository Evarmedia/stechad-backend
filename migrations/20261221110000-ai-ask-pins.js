'use strict';
// Ask your data pins: up to 8 answers on a person's admin dashboard, private to them. A pin keeps
// the plan (with its title and chart type) and the history entry it came from; never the numbers.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface);
    const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${quote('ai_ask_pins')} (
        pin_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        user_id uuid NOT NULL REFERENCES ${quote('users')} (user_id) ON DELETE CASCADE,
        thread_id uuid,
        entry_index smallint,
        plan jsonb NOT NULL,
        rolling boolean NOT NULL DEFAULT false,
        position smallint NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS ai_ask_pins_owner ON ${quote('ai_ask_pins')} (organization_id, user_id, position)`);
      await run(`CREATE INDEX IF NOT EXISTS ai_ask_pins_user ON ${quote('ai_ask_pins')} (user_id)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'ai_ask_pins', schema: schemaOf(queryInterface) });
  },
};
