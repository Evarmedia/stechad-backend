'use strict';
// HR Payroll, slice 5 (docs/payroll.md): withdrawals, money going back from an organization's wallet to its verified
// company account. The transfer itself is a payroll_payments row, like a salary. Also lets emailed codes confirm one.
// Whatever the code does, only one withdrawal per organization waits for approval, an approved one always has its
// payment and the person who approved it, and one payment belongs to one withdrawal. Rerunnable.
const { createHash } = require('node:crypto');
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const constraintName = (...parts) => `tenant_${createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 24)}`;
const PURPOSES = ['organization_deletion', 'account_deletion', 'payroll_approval'];

const change = (fn) => async (queryInterface) => {
  const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema: schemaOf(queryInterface) });
  await queryInterface.sequelize.transaction((transaction) => fn(q, (sql) => queryInterface.sequelize.query(sql, { transaction })));
};
async function allowPurposes(q, run, purposes) {
  await run(`ALTER TABLE ${q('confirmation_codes')} DROP CONSTRAINT IF EXISTS confirmation_codes_purpose_valid`);
  await run(`ALTER TABLE ${q('confirmation_codes')} ADD CONSTRAINT confirmation_codes_purpose_valid CHECK (purpose IN (${purposes.map((purpose) => `'${purpose}'`).join(', ')}))`);
}
module.exports = {
  up: change(async (q, run) => {
    await allowPurposes(q, run, [...PURPOSES, 'payroll_withdrawal']);
    await run(`CREATE TABLE IF NOT EXISTS ${q('payroll_withdrawals')} (
      withdrawal_id uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES ${q('organizations')} (organization_id) ON DELETE RESTRICT,
      amount_minor bigint NOT NULL CONSTRAINT payroll_withdrawals_amount_valid CHECK (amount_minor BETWEEN 100 AND 100000000),
      status varchar(20) NOT NULL DEFAULT 'waiting' CONSTRAINT payroll_withdrawals_status_valid CHECK (status IN ('waiting', 'cancelled', 'approved')),
      asked_by_user_id uuid NOT NULL,
      asked_at timestamptz NOT NULL,
      approved_by_user_id uuid NULL,
      approved_at timestamptz NULL,
      payment_id uuid NULL UNIQUE REFERENCES ${q('payroll_payments')} (payment_id),
      holds_told jsonb NULL,
      revision integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT payroll_withdrawals_approved_complete CHECK (CASE WHEN status = 'approved' THEN num_nulls(payment_id, approved_by_user_id, approved_at) = 0 ELSE num_nonnulls(payment_id, approved_by_user_id, approved_at) = 0 END)
    )`);
    await run(`CREATE UNIQUE INDEX IF NOT EXISTS payroll_withdrawals_one_waiting ON ${q('payroll_withdrawals')} (organization_id) WHERE status = 'waiting'`);
    await run(`CREATE INDEX IF NOT EXISTS payroll_withdrawals_newest ON ${q('payroll_withdrawals')} (organization_id, asked_at)`);
    for (const column of ['asked_by_user_id', 'approved_by_user_id']) {
      const key = constraintName(`payroll_withdrawals:${column}:users`, 'same_org');
      await run(`CREATE INDEX IF NOT EXISTS ${constraintName('payroll_withdrawals', column, 'fk_index')} ON ${q('payroll_withdrawals')} (organization_id, ${column})`);
      await run(`ALTER TABLE ${q('payroll_withdrawals')} DROP CONSTRAINT IF EXISTS ${key}`);
      await run(`ALTER TABLE ${q('payroll_withdrawals')} ADD CONSTRAINT ${key} FOREIGN KEY (organization_id, ${column}) REFERENCES ${q('organization_memberships')} (organization_id, user_id)`);
    }
  }),
  down: change(async (q, run) => {
    const [[{ count }]] = await run(`SELECT count(*)::int AS count FROM ${q('payroll_withdrawals')}`);
    if (count) throw new Error(`${count} payroll withdrawals are recorded; this migration can't be reverted`);
    await run(`DROP TABLE ${q('payroll_withdrawals')}`);
    await run(`DELETE FROM ${q('confirmation_codes')} WHERE purpose = 'payroll_withdrawal'`);
    await allowPurposes(q, run, PURPOSES);
  }),
};
