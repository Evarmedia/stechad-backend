'use strict';
// Interval check-in, the second attendance type (docs/attendance.md). A day can hold several sessions, each person
// agrees to it once, and a day's locations are kept for 90 days. Standard days leave the new columns empty. Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface), quote = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`ALTER TABLE ${quote('attendance_entries')} ADD COLUMN IF NOT EXISTS sessions jsonb NULL, ADD COLUMN IF NOT EXISTS worked_seconds integer NULL`);
      await run(`ALTER TABLE ${quote('hr_profiles')} ADD COLUMN IF NOT EXISTS interval_agreed_at timestamptz NULL`);
      await run(`CREATE TABLE IF NOT EXISTS ${quote('attendance_locations')} (
        location_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${quote('organizations')} (organization_id) ON DELETE RESTRICT,
        attendance_id uuid NOT NULL REFERENCES ${quote('attendance_entries')} (attendance_id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES ${quote('users')} (user_id) ON DELETE CASCADE,
        kind varchar(20) NOT NULL CHECK (kind IN ('clock_in', 'clock_out', 'still', 'check')),
        recorded_at timestamptz NOT NULL,
        latitude numeric(10, 7) NULL,
        longitude numeric(10, 7) NULL,
        accuracy numeric(10, 2) NULL,
        address text NULL
      )`);
      await run(`CREATE INDEX IF NOT EXISTS attendance_locations_day ON ${quote('attendance_locations')} (attendance_id, recorded_at)`);
      await run(`CREATE INDEX IF NOT EXISTS attendance_locations_age ON ${quote('attendance_locations')} (recorded_at)`);
      await run(`CREATE INDEX IF NOT EXISTS attendance_locations_organization ON ${quote('attendance_locations')} (organization_id)`);
      await run(`CREATE INDEX IF NOT EXISTS attendance_locations_person ON ${quote('attendance_locations')} (user_id)`);
    });
  },
  async down(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.dropTable({ tableName: 'attendance_locations', schema }, { transaction });
      await queryInterface.removeColumn({ tableName: 'hr_profiles', schema }, 'interval_agreed_at', { transaction });
      for (const column of ['sessions', 'worked_seconds']) await queryInterface.removeColumn({ tableName: 'attendance_entries', schema }, column, { transaction });
    });
  },
};
