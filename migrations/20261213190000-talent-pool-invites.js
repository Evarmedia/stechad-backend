'use strict';
// Email invites to an organization's talent pool. The personal code is stored only as a hash;
// an invite past expires_at is expired without changing its row.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${q('talent_pool_invites')} (
        invite_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('organizations')}(organization_id) ON DELETE RESTRICT,
        email text NOT NULL CONSTRAINT talent_pool_invites_email_normalized CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 320),
        code_hash text NULL,
        status text NOT NULL DEFAULT 'pending' CONSTRAINT talent_pool_invites_status_valid CHECK (status IN ('pending', 'accepted', 'revoked')),
        expires_at timestamptz NOT NULL,
        send_count integer NOT NULL DEFAULT 1 CONSTRAINT talent_pool_invites_send_count_valid CHECK (send_count >= 1),
        last_sent_at timestamptz NOT NULL,
        invited_by_user_id uuid NOT NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        accepted_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        responded_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT talent_pool_invites_code_valid CHECK ((status = 'pending') = (code_hash IS NOT NULL))
      )`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS talent_pool_invites_one_pending ON ${q('talent_pool_invites')} (organization_id, email) WHERE status = 'pending'`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS talent_pool_invites_code ON ${q('talent_pool_invites')} (code_hash) WHERE code_hash IS NOT NULL`);
      await run(`CREATE INDEX IF NOT EXISTS talent_pool_invites_organization_created ON ${q('talent_pool_invites')} (organization_id, created_at DESC)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'talent_pool_invites', schema: schemaOf(queryInterface) });
  },
};
