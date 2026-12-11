'use strict';
// Organization join codes and approval-gated join requests. Additive only:
// codes start disabled, and a request never grants membership by itself.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema });
      const organizations = { tableName: 'organizations', schema };
      const columns = await queryInterface.describeTable(organizations, { transaction });
      if (!columns.join_code) await queryInterface.addColumn(organizations, 'join_code', { type: Sequelize.STRING(16), allowNull: true }, { transaction });
      if (!columns.join_code_enabled) await queryInterface.addColumn(organizations, 'join_code_enabled', { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false }, { transaction });
      if (!columns.join_code_rotated_at) await queryInterface.addColumn(organizations, 'join_code_rotated_at', { type: Sequelize.DATE, allowNull: true }, { transaction });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS organizations_join_code_unique ON ${q('organizations')} (join_code) WHERE join_code IS NOT NULL`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('organization_join_requests')} (
        request_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('organizations')}(organization_id) ON DELETE RESTRICT,
        user_id uuid NOT NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        status varchar(20) NOT NULL DEFAULT 'pending' CONSTRAINT organization_join_requests_status_valid CHECK (status IN ('pending','approved','rejected','cancelled')),
        membership_id uuid NULL,
        decided_by_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        decided_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT organization_join_requests_membership_fk FOREIGN KEY (organization_id, membership_id, user_id)
          REFERENCES ${q('organization_memberships')}(organization_id, membership_id, user_id) ON DELETE RESTRICT,
        CONSTRAINT organization_join_requests_decision_valid CHECK ((status = 'pending') = (decided_at IS NULL)),
        CONSTRAINT organization_join_requests_approval_membership CHECK (status <> 'approved' OR membership_id IS NOT NULL)
      )`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS organization_join_requests_one_pending ON ${q('organization_join_requests')} (organization_id, user_id) WHERE status = 'pending'`);
      await run(`CREATE INDEX IF NOT EXISTS organization_join_requests_organization_id_status ON ${q('organization_join_requests')} (organization_id, status)`);
      await run(`CREATE INDEX IF NOT EXISTS organization_join_requests_user_id_status ON ${q('organization_join_requests')} (user_id, status)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      await queryInterface.dropTable({ tableName: 'organization_join_requests', schema }, { transaction });
      const organizations = { tableName: 'organizations', schema };
      for (const column of ['join_code_rotated_at', 'join_code_enabled', 'join_code']) await queryInterface.removeColumn(organizations, column, { transaction });
    });
  },
};
