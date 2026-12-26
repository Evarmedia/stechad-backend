'use strict';
// HR Payroll, slice 5 (docs/payroll.md): the payroll fee as `hr.payroll` usage, and what the wallet remembers about
// payday reminders and money left after an erased organization. Usage is append-only, so when a bank returns a
// payment its unit is given back by an entry of -1; no other meter can go down. Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const FEATURES = ['hr.projects', 'hr.recruitment', 'hr.ai'];
const check = (features, quantity) => `CHECK ((${quantity}) AND feature_key IN (${features.map((key) => `'${key}'`).join(',')}) AND period_end>period_start)`;
const COLUMNS = [['payroll_payslips', 'fee_due_at', 'timestamptz NULL'], ['payroll_payslips', 'fee_entries', 'smallint NOT NULL DEFAULT 0'], ['payroll_wallets', 'reminded_on', 'date NULL'], ['payroll_wallets', 'leftover_told_at', 'timestamptz NULL']];

const change = (fn) => async (queryInterface) => {
  const q = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema: schemaOf(queryInterface) });
  await queryInterface.sequelize.transaction((transaction) => fn(q, (sql) => queryInterface.sequelize.query(sql, { transaction })));
};
async function usageCheck(q, run, clause) {
  await run(`ALTER TABLE ${q('billing_usage_events')} DROP CONSTRAINT IF EXISTS billing_usage_events_valid`);
  await run(`ALTER TABLE ${q('billing_usage_events')} ADD CONSTRAINT billing_usage_events_valid ${clause}`);
}
module.exports = {
  up: change(async (q, run) => {
    await usageCheck(q, run, check([...FEATURES, 'hr.payroll'], "quantity>0 OR (quantity=-1 AND feature_key='hr.payroll')"));
    for (const [table, column, type] of COLUMNS) await run(`ALTER TABLE ${q(table)} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
    await run(`CREATE INDEX IF NOT EXISTS payroll_payslips_fee_due ON ${q('payroll_payslips')} (fee_due_at) WHERE fee_due_at IS NOT NULL`);
  }),
  // Fails if hr.payroll usage was recorded, or still has to be: that is billing history.
  down: change(async (q, run) => {
    const [[{ count }]] = await run(`SELECT count(*)::int AS count FROM ${q('payroll_payslips')} WHERE fee_due_at IS NOT NULL`);
    if (count) throw new Error(`${count} payroll fees are not recorded yet; this migration can't be reverted`);
    await usageCheck(q, run, check(FEATURES, 'quantity>0'));
    for (const [table, column] of COLUMNS) await run(`ALTER TABLE ${q(table)} DROP COLUMN IF EXISTS ${column}`);
  }),
};
