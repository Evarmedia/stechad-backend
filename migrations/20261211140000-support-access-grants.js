'use strict';
// Customer-approved, read-only, time-boxed support access (at most 60 minutes).
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${q('support_access_grants')} (
        grant_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('organizations')}(organization_id) ON DELETE RESTRICT,
        requested_by_user_id uuid NOT NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        reason text NOT NULL CONSTRAINT support_access_grants_reason_valid CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
        duration_minutes integer NOT NULL CONSTRAINT support_access_grants_duration_valid CHECK (duration_minutes BETWEEN 15 AND 60),
        status varchar(20) NOT NULL DEFAULT 'pending' CONSTRAINT support_access_grants_status_valid CHECK (status IN ('pending','approved','rejected','cancelled','revoked')),
        decided_by_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        decided_at timestamptz NULL,
        expires_at timestamptz NULL,
        ended_by_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        ended_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT support_access_grants_decision_valid CHECK ((status = 'pending') = (decided_at IS NULL)),
        CONSTRAINT support_access_grants_window_valid CHECK (expires_at IS NULL OR (decided_at IS NOT NULL AND expires_at <= decided_at + interval '60 minutes'))
      )`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS support_access_grants_one_pending ON ${q('support_access_grants')} (organization_id, requested_by_user_id) WHERE status = 'pending'`);
      await run(`CREATE INDEX IF NOT EXISTS support_access_grants_organization_id_status ON ${q('support_access_grants')} (organization_id, status)`);
      await run(`CREATE INDEX IF NOT EXISTS support_access_grants_requested_by_user_id_status ON ${q('support_access_grants')} (requested_by_user_id, status)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'support_access_grants', schema: schemaOf(queryInterface) });
  },
};
