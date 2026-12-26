'use strict';
// HR Payroll, slice 3 (docs/payroll.md): each organization's wallet application with its documents, and the
// wallet STECHAD opens for it at Fairsure. One application and one wallet per organization, whatever the
// code does. The person who submitted is a member of the organization (constraint name as in
// services/tenancyMigration.js); the people who decide and freeze are platform operators.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
      const timestamps = 'created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()';
      const operator = `uuid NULL REFERENCES ${q('users')} (user_id) ON DELETE SET NULL`;
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_applications')} (
        application_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL UNIQUE REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT,
        status varchar(20) NOT NULL DEFAULT 'draft' CONSTRAINT payroll_applications_status_valid CHECK (status IN ('draft', 'submitted', 'approved', 'rejected')),
        legal_name varchar(200) NULL,
        rc_number varchar(20) NULL,
        tin varchar(20) NULL,
        address varchar(500) NULL,
        expected_payroll_minor bigint NULL CONSTRAINT payroll_applications_expected_valid CHECK (expected_payroll_minor > 0),
        director_first_name varchar(100) NULL,
        director_last_name varchar(100) NULL,
        director_phone varchar(11) NULL,
        director_email varchar(254) NULL,
        director_date_of_birth date NULL,
        director_bvn_encrypted text NULL,
        director_bvn_last4 varchar(4) NULL,
        director_nin_encrypted text NULL,
        director_nin_last4 varchar(4) NULL,
        director_consented_at timestamptz NULL,
        withdrawal_bank_code varchar(20) NULL,
        withdrawal_bank_name varchar(160) NULL,
        withdrawal_account_number varchar(10) NULL,
        withdrawal_account_name varchar(200) NULL,
        submitted_by_user_id uuid NULL,
        submitted_at timestamptz NULL,
        terms_version integer NULL,
        decided_by_user_id ${operator},
        decided_at timestamptz NULL,
        rejection_reason varchar(1000) NULL,
        provider_problem varchar(500) NULL,
        revision integer NOT NULL DEFAULT 0,
        ${timestamps},
        CONSTRAINT payroll_applications_terms_accepted CHECK (status = 'draft' OR (submitted_by_user_id IS NOT NULL AND submitted_at IS NOT NULL AND terms_version IS NOT NULL)),
        CONSTRAINT payroll_applications_identity_erased CHECK (status <> 'approved' OR (director_bvn_encrypted IS NULL AND director_nin_encrypted IS NULL))
      )`);
      await run(`CREATE INDEX IF NOT EXISTS payroll_applications_queue ON ${q('payroll_applications')} (status, submitted_at)`);
      const key = constraintName('payroll_applications:submitted_by_user_id:users', 'same_org');
      await run(`CREATE INDEX IF NOT EXISTS ${constraintName('payroll_applications', 'submitted_by_user_id', 'fk_index')} ON ${q('payroll_applications')} (organization_id, submitted_by_user_id)`);
      const found = await run('SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3', [schema, 'payroll_applications', key]);
      if (!found.length) await run(`ALTER TABLE ${q('payroll_applications')} ADD CONSTRAINT ${key} FOREIGN KEY (organization_id, submitted_by_user_id) REFERENCES ${q('organization_memberships')} (organization_id, user_id)`);

      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_application_documents')} (
        document_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('payroll_applications')} (organization_id) ON DELETE CASCADE,
        kind varchar(30) NOT NULL CONSTRAINT payroll_application_documents_kind_valid CHECK (kind IN ('cac_certificate', 'proof_of_address', 'director_id')),
        object_name text NOT NULL UNIQUE,
        type varchar(40) NOT NULL,
        size_bytes integer NOT NULL,
        ${timestamps},
        CONSTRAINT payroll_application_documents_one_per_kind UNIQUE (organization_id, kind)
      )`);

      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_wallets')} (
        organization_id uuid PRIMARY KEY REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT,
        external_ref varchar(80) NOT NULL UNIQUE,
        status varchar(20) NOT NULL DEFAULT 'creating' CONSTRAINT payroll_wallets_status_valid CHECK (status IN ('creating', 'active', 'frozen', 'closed')),
        provider_wallet_id varchar(100) NULL UNIQUE,
        account_number varchar(20) NULL,
        bank_name varchar(160) NULL,
        tier varchar(30) NULL,
        spend_restricted boolean NOT NULL DEFAULT false,
        opened_at timestamptz NULL,
        approving_until timestamptz NULL,
        frozen_at timestamptz NULL,
        frozen_by_user_id ${operator},
        freeze_reason varchar(1000) NULL,
        provider_frozen boolean NOT NULL DEFAULT false,
        revision integer NOT NULL DEFAULT 0,
        ${timestamps},
        CONSTRAINT payroll_wallets_open_complete CHECK (status = 'creating' OR (provider_wallet_id IS NOT NULL AND account_number IS NOT NULL AND opened_at IS NOT NULL))
      )`);
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const tableName of ['payroll_wallets', 'payroll_application_documents', 'payroll_applications']) await queryInterface.dropTable({ tableName, schema }, { transaction });
    });
  },
};
