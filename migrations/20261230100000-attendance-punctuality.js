'use strict';
// "Late" was an attendance status that clocking out replaced, so it was lost. It becomes a mark beside the status:
// early, on_time or late. Existing days get theirs from the saved clock-in time and the default working day (09:00,
// 15 minutes either side). Weekends, holidays and cancelled days get none. Rerunnable.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
const START = 9 * 60, WINDOW = 15;
module.exports = {
  async up(queryInterface, Sequelize) {
    const db = queryInterface.sequelize, schema = schemaOf(queryInterface);
    const at = (tableName) => ({ tableName, schema }), table = (name) => queryInterface.queryGenerator.quoteTable(at(name));
    const configured = process.env.ATTENDANCE_UTC_OFFSET_MINUTES === undefined ? NaN : Number(process.env.ATTENDANCE_UTC_OFFSET_MINUTES); // as utils/attendanceScheduler.js
    const offset = Number.isFinite(configured) ? configured : 60;
    await db.transaction(async (transaction) => {
      const columns = await queryInterface.describeTable(at('attendance_entries'), { transaction });
      if (!columns.punctuality) await queryInterface.addColumn(at('attendance_entries'), 'punctuality', { type: Sequelize.TEXT, allowNull: true }, { transaction });
      const sameOrganization = columns.organization_id ? 'AND h.organization_id = a.organization_id' : '';
      await db.query(`UPDATE ${table('attendance_entries')} a SET punctuality = CASE WHEN t.minute < :early THEN 'early' WHEN t.minute > :late THEN 'late' ELSE 'on_time' END
        FROM (SELECT attendance_id, EXTRACT(HOUR FROM local) * 60 + EXTRACT(MINUTE FROM local) AS minute
          FROM (SELECT attendance_id, clock_in AT TIME ZONE 'UTC' + :offset * INTERVAL '1 minute' AS local FROM ${table('attendance_entries')}) l) t
        WHERE t.attendance_id = a.attendance_id AND a.punctuality IS NULL AND a.status <> 'cancelled' AND EXTRACT(ISODOW FROM a.work_date) <= 5
          AND NOT EXISTS (SELECT 1 FROM ${table('holidays')} h WHERE h.date = a.work_date ${sameOrganization})`, { replacements: { early: START - WINDOW, late: START + WINDOW, offset }, transaction });
      await db.query(`UPDATE ${table('attendance_entries')} SET status = CASE WHEN clock_out IS NULL THEN 'present' ELSE 'completed' END WHERE status = 'late'`, { transaction });
    });
  },
  async down(queryInterface) {
    const db = queryInterface.sequelize, at = { tableName: 'attendance_entries', schema: schemaOf(queryInterface) };
    await db.transaction(async (transaction) => {
      await db.query(`UPDATE ${queryInterface.queryGenerator.quoteTable(at)} SET status = 'late' WHERE status = 'present' AND punctuality = 'late'`, { transaction });
      await queryInterface.removeColumn(at, 'punctuality', { transaction });
    });
  },
};
