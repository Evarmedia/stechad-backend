'use strict';
// The platform's calendar of public holidays, and on each organization's own holidays the one it came from. The days
// themselves are filled in when the server starts (services/publicHolidays.js). Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const schema = schemaOf(queryInterface), quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${quote('public_holidays')} (
        public_holiday_id uuid PRIMARY KEY,
        holiday_key varchar(60) NULL UNIQUE,
        name varchar(120) NOT NULL,
        date date NOT NULL,
        expected boolean NOT NULL DEFAULT false,
        removed_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS public_holidays_date ON ${quote('public_holidays')} (date)`);
      await run(`ALTER TABLE ${quote('holidays')} ADD COLUMN IF NOT EXISTS public_holiday_id uuid NULL, ADD COLUMN IF NOT EXISTS expected boolean NOT NULL DEFAULT false`);
      await run(`CREATE INDEX IF NOT EXISTS holidays_public_holiday ON ${quote('holidays')} (public_holiday_id)`);
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface), holidays = { tableName: 'holidays', schema };
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn(holidays, 'public_holiday_id', { transaction });
      await queryInterface.removeColumn(holidays, 'expected', { transaction });
      await queryInterface.dropTable({ tableName: 'public_holidays', schema }, { transaction });
    });
  },
};
