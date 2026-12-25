'use strict';
// HR Payroll, slice 1 (docs/payroll.md): the platform's master switch (one row, off until someone turns it
// on), each organization's pay settings, each person's pay details and their bank accounts.
// Every key to a person also names the organization, so a row can only point at one of its own members;
// the constraint names follow services/tenancyMigration.js.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;
const MEMBER_KEYS = Object.freeze([
  ['payroll_people', 'user_id'], ['payroll_bank_accounts', 'user_id'],
  ['payroll_bank_accounts', 'requested_by_user_id'], ['payroll_bank_accounts', 'decided_by_user_id'],
]);

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
      const organization = `uuid NOT NULL REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT`;
      const timestamps = 'created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()';
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_settings')} (
        settings_key varchar(20) PRIMARY KEY CONSTRAINT payroll_settings_single CHECK (settings_key = 'platform'),
        enabled boolean NOT NULL DEFAULT false,
        updated_by_user_id uuid NULL REFERENCES ${q('users')} (user_id) ON DELETE SET NULL,
        ${timestamps}
      )`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_organization_settings')} (
        organization_id ${organization} PRIMARY KEY,
        basic_bp integer NOT NULL DEFAULT 5000,
        housing_bp integer NOT NULL DEFAULT 2000,
        transport_bp integer NOT NULL DEFAULT 2000,
        other_bp integer NOT NULL DEFAULT 1000,
        pension_enabled boolean NOT NULL DEFAULT true,
        payday smallint NOT NULL DEFAULT 28 CONSTRAINT payroll_organization_settings_payday_valid CHECK (payday BETWEEN 1 AND 31),
        revision integer NOT NULL DEFAULT 0 CONSTRAINT payroll_organization_settings_revision_valid CHECK (revision >= 0),
        ${timestamps},
        CONSTRAINT payroll_organization_settings_split_valid CHECK (LEAST(basic_bp, housing_bp, transport_bp, other_bp) >= 0 AND basic_bp + housing_bp + transport_bp + other_bp = 10000)
      )`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_people')} (
        organization_id ${organization},
        user_id uuid NOT NULL,
        gross_minor bigint NOT NULL DEFAULT 0 CONSTRAINT payroll_people_gross_valid CHECK (gross_minor >= 0),
        included boolean NOT NULL DEFAULT true,
        paid_outside boolean NOT NULL DEFAULT false,
        annual_rent_minor bigint NOT NULL DEFAULT 0 CONSTRAINT payroll_people_rent_valid CHECK (annual_rent_minor >= 0),
        nhf_enabled boolean NOT NULL DEFAULT false,
        tax_state varchar(60) NULL,
        tax_id varchar(40) NULL,
        pension_provider varchar(120) NULL,
        pension_pin varchar(40) NULL,
        recurring_items jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT payroll_people_items_valid CHECK (jsonb_typeof(recurring_items) = 'array'),
        pay_from date NULL,
        pay_until date NULL,
        revision integer NOT NULL DEFAULT 0 CONSTRAINT payroll_people_revision_valid CHECK (revision >= 0),
        ${timestamps},
        PRIMARY KEY (organization_id, user_id),
        CONSTRAINT payroll_people_dates_valid CHECK (pay_until >= pay_from)
      )`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_bank_accounts')} (
        account_id uuid PRIMARY KEY,
        organization_id ${organization},
        user_id uuid NOT NULL,
        bank_code varchar(20) NOT NULL,
        bank_name varchar(160) NOT NULL,
        account_number varchar(10) NOT NULL CONSTRAINT payroll_bank_accounts_number_valid CHECK (account_number ~ '^[0-9]{10}$'),
        account_name varchar(200) NOT NULL,
        status varchar(20) NOT NULL CONSTRAINT payroll_bank_accounts_status_valid CHECK (status IN ('pending', 'active', 'replaced', 'rejected')),
        requested_by_user_id uuid NOT NULL,
        decided_by_user_id uuid NULL,
        decided_at timestamptz NULL,
        decision_reason varchar(500) NULL,
        ${timestamps}
      )`);
      // One account paid and one change waiting per person, whatever the code does.
      for (const status of ['active', 'pending']) await run(`CREATE UNIQUE INDEX IF NOT EXISTS payroll_bank_accounts_one_${status} ON ${q('payroll_bank_accounts')} (organization_id, user_id) WHERE status = '${status}'`);
      for (const [name, column] of MEMBER_KEYS) {
        const key = constraintName(`${name}:${column}:users`, 'same_org');
        await run(`CREATE INDEX IF NOT EXISTS ${constraintName(name, column, 'fk_index')} ON ${q(name)} (organization_id, ${column})`);
        const found = await run('SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3', [schema, name, key]);
        if (!found.length) await run(`ALTER TABLE ${q(name)} ADD CONSTRAINT ${key} FOREIGN KEY (organization_id, ${column}) REFERENCES ${q('organization_memberships')} (organization_id, user_id)`);
      }
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const tableName of ['payroll_bank_accounts', 'payroll_people', 'payroll_organization_settings', 'payroll_settings']) await queryInterface.dropTable({ tableName, schema }, { transaction });
    });
  },
};
