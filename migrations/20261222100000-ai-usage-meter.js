'use strict';
// AI requests are metered as `hr.ai` usage events (Chunk 0), but the usage table's check still allowed only
// the project and job meters, so every AI request failed once billing was enforced. Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const check = (features) => `CHECK (quantity>0 AND feature_key IN (${features.map((key) => `'${key}'`).join(',')}) AND period_end>period_start)`;
const replace = (features) => async (queryInterface) => {
  const table = queryInterface.queryGenerator.quoteTable({ tableName: 'billing_usage_events', schema: schemaOf(queryInterface) });
  await queryInterface.sequelize.transaction(async (transaction) => {
    await queryInterface.sequelize.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS billing_usage_events_valid`, { transaction });
    await queryInterface.sequelize.query(`ALTER TABLE ${table} ADD CONSTRAINT billing_usage_events_valid ${check(features)}`, { transaction });
  });
};
module.exports = {
  up: replace(['hr.projects', 'hr.recruitment', 'hr.ai']),
  // Fails if hr.ai events exist: delete them first (they only count the AI allowance).
  down: replace(['hr.projects', 'hr.recruitment']),
};
