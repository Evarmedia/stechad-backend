const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.WORKFORCE_TEST_DATABASE_URL;
if (!url) test('attendance punctuality migration (set WORKFORCE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize, QueryTypes } = require('sequelize');
  const schema = `punctuality_migration_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }), qi = db.getQueryInterface(), table = (name) => `"${schema}"."${name}"`;
  const migration = require('../migrations/20261230100000-attendance-punctuality');
  const home = randomUUID(), away = randomUUID();
  // [organization, Lagos clock-in, clocked out, status, expected mark, expected status]; 2 November 2026 is a Monday.
  const days = [
    [home, '2026-11-02 08:44:59', true, 'completed', 'early', 'completed'], [home, '2026-11-03 08:45:00', true, 'completed', 'on_time', 'completed'],
    [home, '2026-11-04 09:15:59', false, 'late', 'on_time', 'present'], [home, '2026-11-05 09:16:00', false, 'late', 'late', 'present'],
    [home, '2026-11-06 10:00:00', false, 'absent', 'late', 'absent'], [home, '2026-11-07 10:00:00', true, 'completed', null, 'completed'],
    [home, '2026-11-09 10:00:00', false, 'cancelled', null, 'cancelled'], [home, '2026-11-10 10:00:00', true, 'completed', null, 'completed'],
    [away, '2026-11-10 10:00:00', true, 'completed', 'late', 'completed'],
  ];
  const read = () => db.query(`SELECT * FROM ${table('attendance_entries')} ORDER BY position`, { type: QueryTypes.SELECT });
  before(async () => {
    await db.createSchema(schema);
    await db.query(`CREATE TABLE ${table('attendance_entries')} (attendance_id UUID PRIMARY KEY, position INT, organization_id UUID, work_date DATE, clock_in TIMESTAMPTZ, clock_out TIMESTAMPTZ, status TEXT);
      CREATE TABLE ${table('holidays')} (holiday_id UUID PRIMARY KEY, organization_id UUID, date DATE)`);
    await db.query(`INSERT INTO ${table('holidays')} VALUES (:id, :home, '2026-11-10')`, { replacements: { id: randomUUID(), home } });
    for (const [position, [organization, at, closed, status]] of days.entries()) await db.query(`INSERT INTO ${table('attendance_entries')} VALUES (:id, :position, :organization, :date, :at, :out, :status)`, { replacements: { id: randomUUID(), position, organization, date: at.slice(0, 10), at: `${at}+01`, out: closed ? `${at.slice(0, 10)} 17:00:00+01` : null, status } });
  });
  after(async () => { await db.dropSchema(schema, { cascade: true }); await db.close(); });
  test('past days get their mark from the clock-in time, "late" leaves the status, and running again keeps corrections', async () => {
    await migration.up(qi, Sequelize);
    const rows = await read();
    assert.deepEqual(rows.map((row) => [row.punctuality, row.status]), days.map(([, , , , mark, status]) => [mark, status]));
    await db.query(`UPDATE ${table('attendance_entries')} SET punctuality = 'on_time' WHERE position = 3`);
    await migration.up(qi, Sequelize);
    assert.equal((await read())[3].punctuality, 'on_time');
  });
  test('rolling back returns an open late day to its old status', async () => {
    await db.query(`UPDATE ${table('attendance_entries')} SET punctuality = 'late' WHERE position = 3`);
    await migration.down(qi);
    const rows = await read(); assert.equal(rows[3].status, 'late'); assert.equal(rows[0].punctuality, undefined);
  });
}
