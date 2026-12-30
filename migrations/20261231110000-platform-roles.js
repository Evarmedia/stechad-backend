'use strict';
// Platform roles keep their own permissions so super admins can change them, a sales role joins them, and demo request
// emails can be copied to more addresses. Existing roles keep exactly what they allow today. Rerunnable.
const { ROLES } = require('../services/platformCatalog');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface), quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql, replacements) => queryInterface.sequelize.query(sql, { transaction, replacements });
      await run(`ALTER TABLE ${quote('platform_roles')} ADD COLUMN IF NOT EXISTS permission_keys jsonb NULL, ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL`);
      for (const role of ROLES) {
        const values = { id: role.role_id, key: role.role_key, name: role.name, permissions: JSON.stringify(role.permission_keys) };
        await run(`INSERT INTO ${quote('platform_roles')} (role_id, role_key, name, created_at, updated_at) VALUES (:id, :key, :name, now(), now()) ON CONFLICT (role_key) DO NOTHING`, values);
        await run(`UPDATE ${quote('platform_roles')} SET permission_keys = CAST(:permissions AS jsonb) WHERE role_key = :key AND permission_keys IS NULL`, values);
      }
      await run(`CREATE TABLE IF NOT EXISTS ${quote('sales_settings')} (
        settings_key varchar(20) PRIMARY KEY,
        copy_to jsonb NOT NULL DEFAULT '[]',
        updated_by_user_id uuid NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    });
  },
  // The sales role and any role made here stay: code from before this ignores roles it doesn't know.
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const column of ['permission_keys', 'deleted_at']) await queryInterface.removeColumn({ tableName: 'platform_roles', schema }, column, { transaction });
      await queryInterface.dropTable({ tableName: 'sales_settings', schema }, { transaction });
    });
  },
};
