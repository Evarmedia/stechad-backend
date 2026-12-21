'use strict';
// Ask your data history: one row per thread, private to the person who asked. Each entry holds the
// question with its plan and summary (or the reason it couldn't be answered); never the numbers.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface);
    const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${quote('ai_ask_threads')} (
        thread_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        user_id uuid NOT NULL REFERENCES ${quote('users')} (user_id) ON DELETE CASCADE,
        title varchar(500) NOT NULL,
        entries jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS ai_ask_threads_owner_updated ON ${quote('ai_ask_threads')} (organization_id, user_id, updated_at DESC)`);
      await run(`CREATE INDEX IF NOT EXISTS ai_ask_threads_user ON ${quote('ai_ask_threads')} (user_id)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'ai_ask_threads', schema: schemaOf(queryInterface) });
  },
};
