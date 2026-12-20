'use strict';
// AI foundation: the platform's AI configuration (one row) and a log of every AI action.
// The log holds who, which provider and model, tokens and estimated cost; never prompts or outputs.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${quote('ai_settings')} (
        settings_key varchar(20) PRIMARY KEY CONSTRAINT ai_settings_single CHECK (settings_key = 'platform'),
        config jsonb NOT NULL,
        alerts jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_by_user_id uuid NULL REFERENCES ${quote('users')} (user_id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE TABLE IF NOT EXISTS ${quote('ai_usage')} (
        usage_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        user_id uuid NULL REFERENCES ${quote('users')} (user_id) ON DELETE SET NULL,
        task_key varchar(60) NOT NULL,
        provider_key varchar(30) NULL,
        model varchar(100) NULL,
        input_tokens integer NOT NULL DEFAULT 0 CONSTRAINT ai_usage_input_valid CHECK (input_tokens >= 0),
        output_tokens integer NOT NULL DEFAULT 0 CONSTRAINT ai_usage_output_valid CHECK (output_tokens >= 0),
        cost_usd numeric(14,6) NOT NULL DEFAULT 0 CONSTRAINT ai_usage_cost_valid CHECK (cost_usd >= 0),
        attempts smallint NOT NULL DEFAULT 1,
        fell_back boolean NOT NULL DEFAULT false,
        error_code varchar(40) NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS ai_usage_created ON ${quote('ai_usage')} (created_at)`);
      await run(`CREATE INDEX IF NOT EXISTS ai_usage_organization_created ON ${quote('ai_usage')} (organization_id, created_at)`);
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.dropTable({ tableName: 'ai_usage', schema });
    await queryInterface.dropTable({ tableName: 'ai_settings', schema });
  },
};
