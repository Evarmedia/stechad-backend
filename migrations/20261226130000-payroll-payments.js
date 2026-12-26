'use strict';
// HR Payroll, slice 4 (docs/payroll.md): one row per transfer from an organization's wallet, what a payroll needs
// to be approved, held and paid again, and emailed codes that belong to one version of one thing.
// Whatever the code does, a payslip has one live payment at most, an unfinished payment always has a time it is
// looked at next, and nobody changes the amount, account or reference of a payment, or deletes one.
// Payments outlive the payroll, the payslip and the people when an organization is purged.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;
const PURPOSES = ['organization_deletion', 'account_deletion'];

async function inSchema(queryInterface, fn) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    const schema = schemaOf(queryInterface);
    const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
    await fn({ schema, q, run, quoted: queryInterface.queryGenerator.quoteIdentifier(schema) });
  });
}
async function allowPurposes({ q, run }, purposes) {
  await run(`ALTER TABLE ${q('confirmation_codes')} DROP CONSTRAINT IF EXISTS confirmation_codes_purpose_valid`);
  await run(`ALTER TABLE ${q('confirmation_codes')} ADD CONSTRAINT confirmation_codes_purpose_valid CHECK (purpose IN (${purposes.map((purpose) => `'${purpose}'`).join(', ')}))`);
}

module.exports = {
  async up(queryInterface) {
    await inSchema(queryInterface, async (at) => {
      const { schema, q, run, quoted } = at;
      const person = `uuid NULL REFERENCES ${q('users')} (user_id) ON DELETE SET NULL`;
      await run(`ALTER TABLE ${q('confirmation_codes')} ADD COLUMN IF NOT EXISTS subject varchar(120) NULL`);
      await allowPurposes(at, [...PURPOSES, 'payroll_approval']);

      for (const column of ['approved_at timestamptz NULL', 'hold_code varchar(40) NULL', 'held_at timestamptz NULL', 'holds_told jsonb NULL', 'pay_again_by_user_id uuid NULL', 'pay_again_at timestamptz NULL', 'pay_again_payslips jsonb NULL']) await run(`ALTER TABLE ${q('payroll_runs')} ADD COLUMN IF NOT EXISTS ${column}`);
      await run(`ALTER TABLE ${q('payroll_payslips')} ADD COLUMN IF NOT EXISTS told_at timestamptz NULL`);
      const key = constraintName('payroll_runs:pay_again_by_user_id:users', 'same_org');
      await run(`CREATE INDEX IF NOT EXISTS ${constraintName('payroll_runs', 'pay_again_by_user_id', 'fk_index')} ON ${q('payroll_runs')} (organization_id, pay_again_by_user_id)`);
      await run(`ALTER TABLE ${q('payroll_runs')} DROP CONSTRAINT IF EXISTS ${key}`);
      await run(`ALTER TABLE ${q('payroll_runs')} ADD CONSTRAINT ${key} FOREIGN KEY (organization_id, pay_again_by_user_id) REFERENCES ${q('organization_memberships')} (organization_id, user_id)`);

      await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_payments')} (
        payment_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT,
        kind varchar(20) NOT NULL CONSTRAINT payroll_payments_kind_valid CHECK (kind IN ('salary', 'withdrawal')),
        run_id uuid NULL,
        payslip_id uuid NULL,
        user_id ${person},
        attempt integer NOT NULL DEFAULT 1 CONSTRAINT payroll_payments_attempt_valid CHECK (attempt >= 1),
        reference varchar(60) NOT NULL UNIQUE,
        amount_minor bigint NOT NULL CONSTRAINT payroll_payments_amount_valid CHECK (amount_minor > 0),
        fee_minor bigint NULL CONSTRAINT payroll_payments_fee_valid CHECK (fee_minor >= 0),
        bank jsonb NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'queued' CONSTRAINT payroll_payments_status_valid CHECK (status IN ('queued', 'sending', 'pending', 'succeeded', 'failed')),
        provider_transaction_id varchar(100) NULL,
        failure_reason varchar(500) NULL,
        problem varchar(40) NULL,
        approved_by_user_id ${person},
        approved_at timestamptz NOT NULL,
        sent_at timestamptz NULL,
        settled_at timestamptz NULL,
        checks integer NOT NULL DEFAULT 0,
        next_check_at timestamptz NULL,
        claimed_until timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT payroll_payments_one_per_attempt UNIQUE (payslip_id, attempt),
        CONSTRAINT payroll_payments_settled_known CHECK ((status IN ('succeeded', 'failed')) = (settled_at IS NOT NULL)),
        CONSTRAINT payroll_payments_failure_known CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
        CONSTRAINT payroll_payments_always_checked CHECK (status IN ('succeeded', 'failed') OR next_check_at IS NOT NULL),
        CONSTRAINT payroll_payments_run_same_org FOREIGN KEY (organization_id, run_id) REFERENCES ${q('payroll_runs')} (organization_id, run_id) ON DELETE SET NULL (run_id),
        CONSTRAINT payroll_payments_payslip_same_org FOREIGN KEY (organization_id, payslip_id) REFERENCES ${q('payroll_payslips')} (organization_id, payslip_id) ON DELETE SET NULL (payslip_id)
      )`);
      await run(`CREATE UNIQUE INDEX IF NOT EXISTS payroll_payments_one_live ON ${q('payroll_payments')} (payslip_id) WHERE status <> 'failed'`);
      await run(`CREATE INDEX IF NOT EXISTS payroll_payments_due ON ${q('payroll_payments')} (next_check_at) WHERE next_check_at IS NOT NULL`);
      await run(`CREATE INDEX IF NOT EXISTS payroll_payments_by_run ON ${q('payroll_payments')} (organization_id, run_id)`);
      await run(`CREATE OR REPLACE FUNCTION ${quoted}.payroll_payment_fixed() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
        IF TG_OP = 'DELETE' OR (NEW.payment_id, NEW.organization_id, NEW.kind, NEW.attempt, NEW.reference, NEW.amount_minor, NEW.bank) IS DISTINCT FROM (OLD.payment_id, OLD.organization_id, OLD.kind, OLD.attempt, OLD.reference, OLD.amount_minor, OLD.bank)
          OR (NEW.run_id IS NOT NULL AND NEW.run_id IS DISTINCT FROM OLD.run_id) OR (NEW.payslip_id IS NOT NULL AND NEW.payslip_id IS DISTINCT FROM OLD.payslip_id) OR (NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id)
        THEN RAISE EXCEPTION 'A payroll payment keeps its amount, account and reference'; END IF;
        RETURN NEW; END $fn$`);
      await run(`DROP TRIGGER IF EXISTS payroll_payment_fixed ON ${q('payroll_payments')}`);
      await run(`CREATE TRIGGER payroll_payment_fixed BEFORE UPDATE OR DELETE ON ${q('payroll_payments')} FOR EACH ROW EXECUTE FUNCTION ${quoted}.payroll_payment_fixed()`);
    });
  },
  async down(queryInterface) {
    await inSchema(queryInterface, async (at) => {
      const { q, run, quoted } = at;
      const [{ count }] = await run(`SELECT count(*)::int AS count FROM ${q('payroll_payments')}`);
      if (count) throw new Error(`${count} payroll payments are recorded; this migration can't be reverted`);
      await run(`DROP TABLE ${q('payroll_payments')}`);
      await run(`DROP FUNCTION IF EXISTS ${quoted}.payroll_payment_fixed()`);
      for (const column of ['approved_at', 'hold_code', 'held_at', 'holds_told', 'pay_again_by_user_id', 'pay_again_at', 'pay_again_payslips']) await run(`ALTER TABLE ${q('payroll_runs')} DROP COLUMN IF EXISTS ${column}`);
      await run(`ALTER TABLE ${q('payroll_payslips')} DROP COLUMN IF EXISTS told_at`);
      await run(`DELETE FROM ${q('confirmation_codes')} WHERE purpose = 'payroll_approval'`);
      await allowPurposes(at, PURPOSES);
      await run(`ALTER TABLE ${q('confirmation_codes')} DROP COLUMN IF EXISTS subject`);
    });
  },
};
