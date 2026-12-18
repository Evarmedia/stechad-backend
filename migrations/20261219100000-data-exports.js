'use strict';
// Data exports: an owner's copy of everything an organization holds, or a person's copy of their own
// data. Built in the background into a ZIP in file storage; the download link lasts 7 days.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const table = quote('data_exports');
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${table} (
        export_id uuid PRIMARY KEY,
        kind varchar(20) NOT NULL CONSTRAINT data_exports_kind_valid CHECK (kind IN ('organization','personal')),
        organization_id uuid NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        requested_by_user_id uuid NOT NULL REFERENCES ${quote('users')} (user_id) ON DELETE CASCADE,
        status varchar(20) NOT NULL DEFAULT 'pending' CONSTRAINT data_exports_status_valid CHECK (status IN ('pending','running','ready','failed','expired')),
        object_name varchar(512) NULL,
        size_bytes bigint NULL CONSTRAINT data_exports_size_valid CHECK (size_bytes IS NULL OR size_bytes >= 0),
        failure_code varchar(60) NULL,
        started_at timestamptz NULL,
        completed_at timestamptz NULL,
        expires_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT data_exports_scope_valid CHECK ((kind = 'organization') = (organization_id IS NOT NULL)),
        CONSTRAINT data_exports_ready_valid CHECK (status <> 'ready' OR (object_name IS NOT NULL AND expires_at IS NOT NULL))
      )`);
      await run(`CREATE INDEX IF NOT EXISTS data_exports_organization_created ON ${table} (organization_id, created_at)`);
      await run(`CREATE INDEX IF NOT EXISTS data_exports_requester_created ON ${table} (requested_by_user_id, created_at)`);
      await run(`CREATE INDEX IF NOT EXISTS data_exports_status_expires ON ${table} (status, expires_at)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'data_exports', schema: schemaOf(queryInterface) });
  },
};
