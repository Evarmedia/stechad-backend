'use strict';
// HR Payroll, slice 2 (docs/payroll.md): an organization's payroll for a month and one payslip per person in it.
// A payslip copies everything it was worked out from, so later changes to salaries or bank details never
// reach it. The later statuses are here already; slice 4 moves payrolls into them.
// Every key to a person or a payroll also names the organization, as in slice 1.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;
const MEMBER_KEYS = Object.freeze([
  ['payroll_runs', 'created_by_user_id'], ['payroll_runs', 'preparer_user_id'], ['payroll_runs', 'returned_by_user_id'],
  ['payroll_runs', 'approver_user_id'], ['payroll_payslips', 'user_id'],
]);

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface);
      const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
      const organization = `uuid NOT NULL REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT`;
      const timestamps = 'created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()';
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_runs')} (
        run_id uuid PRIMARY KEY,
        organization_id ${organization},
        period char(7) NOT NULL CONSTRAINT payroll_runs_period_valid CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
        status varchar(20) NOT NULL DEFAULT 'draft' CONSTRAINT payroll_runs_status_valid CHECK (status IN ('draft', 'submitted', 'paying', 'paid', 'part_paid', 'cancelled')),
        totals jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by_user_id uuid NOT NULL,
        preparer_user_id uuid NULL,
        submitted_at timestamptz NULL,
        returned_by_user_id uuid NULL,
        returned_at timestamptz NULL,
        return_reason varchar(500) NULL,
        approver_user_id uuid NULL,
        hold_reason varchar(500) NULL,
        revision integer NOT NULL DEFAULT 0 CONSTRAINT payroll_runs_revision_valid CHECK (revision >= 0),
        ${timestamps},
        CONSTRAINT payroll_runs_preparer_known CHECK (status IN ('draft', 'cancelled') OR preparer_user_id IS NOT NULL),
        CONSTRAINT payroll_runs_org_pk UNIQUE (organization_id, run_id)
      )`);
      // One payroll a month, whatever the code does.
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_one_per_period ON ${q('payroll_runs')} (organization_id, period) WHERE status <> 'cancelled'`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_payslips')} (
        payslip_id uuid PRIMARY KEY,
        organization_id ${organization},
        run_id uuid NOT NULL,
        user_id uuid NOT NULL,
        person jsonb NOT NULL,
        settings jsonb NOT NULL,
        bank jsonb NULL,
        one_off_items jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT payroll_payslips_items_valid CHECK (jsonb_typeof(one_off_items) = 'array'),
        days_override smallint NULL CONSTRAINT payroll_payslips_days_valid CHECK (days_override BETWEEN 0 AND 31),
        paid_outside boolean NOT NULL DEFAULT false,
        calculation jsonb NOT NULL,
        gross_minor bigint NOT NULL,
        paye_minor bigint NOT NULL,
        pension_employee_minor bigint NOT NULL,
        pension_employer_minor bigint NOT NULL,
        nhf_minor bigint NOT NULL,
        net_minor bigint NOT NULL,
        paid_at timestamptz NULL,
        revision integer NOT NULL DEFAULT 0 CONSTRAINT payroll_payslips_revision_valid CHECK (revision >= 0),
        ${timestamps},
        CONSTRAINT payroll_payslips_amounts_valid CHECK (LEAST(gross_minor, paye_minor, pension_employee_minor, pension_employer_minor, nhf_minor) >= 0),
        CONSTRAINT payroll_payslips_org_pk UNIQUE (organization_id, payslip_id),
        CONSTRAINT payroll_payslips_one_per_person UNIQUE (run_id, user_id),
        CONSTRAINT payroll_payslips_run_same_org FOREIGN KEY (organization_id, run_id) REFERENCES ${q('payroll_runs')} (organization_id, run_id)
      )`);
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
      for (const tableName of ['payroll_payslips', 'payroll_runs']) await queryInterface.dropTable({ tableName, schema }, { transaction });
    });
  },
};
