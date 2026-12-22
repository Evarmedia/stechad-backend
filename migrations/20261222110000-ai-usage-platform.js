'use strict';
// Platform staff AI tasks (demo request triage) belong to no organization: they are logged in ai_usage
// with organization_id NULL and count only towards the platform spend cap. Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const table = (queryInterface) => queryInterface.queryGenerator.quoteTable({ tableName: 'ai_usage', schema: schemaOf(queryInterface) });
module.exports = {
  up: (queryInterface) => queryInterface.sequelize.query(`ALTER TABLE ${table(queryInterface)} ALTER COLUMN organization_id DROP NOT NULL`),
  // Fails while platform rows exist: delete rows with organization_id NULL first (they are only usage logs).
  down: (queryInterface) => queryInterface.sequelize.query(`ALTER TABLE ${table(queryInterface)} ALTER COLUMN organization_id SET NOT NULL`),
};
