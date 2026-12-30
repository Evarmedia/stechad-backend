const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.WORKFORCE_TEST_DATABASE_URL;
if (!url) test('public holidays (set WORKFORCE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  let h, m, kora, own, operator, viewer, service, now;
  const day = (offset) => now.clone().add(offset, 'days').format('YYYY-MM-DD');
  const platform = (path = '', options) => h.call(`/platform/holidays${path}`, { as: operator, ...options });
  const holidaysOf = (company, where = {}) => m.Holiday.findAll({ where: { organization_id: company.id, ...where }, order: [['date', 'ASC']] });
  const listed = async (name) => (await h.ok(platform())).holidays.findLast((each) => each.name === name);
  const eventually = async (read, expected) => { for (const start = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, 50))) { const seen = await read(); try { assert.deepEqual(seen, expected); return; } catch (error) { if (Date.now() - start > 5000) throw error; } } };
  before(async () => {
    process.env.PLATFORM_MFA_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('base64');
    h = await require('./support/payrollHarness').start(url, 'holidays'); m = h.m; now = require('../utils/attendanceScheduler').getWorkforceMoment();
    // The migration makes the same storage as the models, and can run again.
    const qi = h.db.getQueryInterface(), migration = require('../migrations/20261230200000-public-holidays');
    await migration.down(qi); await migration.up(qi); await migration.up(qi);
    service = require('../services/publicHolidays');
    kora = await h.company({ staff: 2, managers: false }); own = await h.company({ staff: 1, managers: false });
    operator = await h.identity('Ope', 'Rator'); viewer = await h.identity('Vi', 'Ewer');
    for (const [user, role_key] of [[operator, 'platform_super_admin'], [viewer, 'platform_viewer']]) {
      await m.PlatformRoleGrant.create({ user_id: user.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key } })).role_id });
      await h.refused(platform('', { as: user }), 403, 'MFA_SETUP_REQUIRED');
      const { secret } = await h.ok(h.call('/platform/mfa/enroll', { method: 'POST', body: {}, as: user }));
      await h.ok(h.call('/platform/mfa/confirm', { body: { code: require('./support/platformAuthenticator')(secret) }, as: user }));
    }
  });
  after(async () => { await h?.stop(); });

  test('every organization gets the days from today to the end of next year, once', async () => {
    const { nigerianHolidays } = require('../utils/nigerianHolidays');
    const days = [now.year(), now.year() + 1].flatMap(nigerianHolidays).filter((each) => each.date >= day(0));
    assert.equal((await holidaysOf(kora)).length, 0);
    await m.Holiday.create({ organization_id: own.id, name: 'Our own day', date: days.at(-1).date });
    assert.equal(await service.fill(), days.length); assert.equal(await service.fill(), 0);
    assert.deepEqual((await holidaysOf(kora)).map((row) => [row.date, row.name, row.type, row.expected]), days.map((each) => [each.date, each.name, 'Public holiday', each.expected]));
    assert.deepEqual((await holidaysOf(own, { date: days.at(-1).date })).map((row) => row.name), ['Our own day'], 'a date with a holiday is skipped');
    assert.equal((await holidaysOf(own)).length, days.length);
    const fresh = await h.company({ staff: 0, managers: false }); assert.equal((await holidaysOf(fresh)).length, days.length, 'a new organization has them from the start');
    assert.equal(await m.Notification.count(), 0, 'nobody is told about days filled in by themselves');
    await m.Holiday.destroy({ where: { organization_id: fresh.id, date: days[0].date } }); await service.fill();
    assert.equal((await holidaysOf(fresh)).length, days.length - 1, 'a deleted day does not come back');
  });

  test('only super admins change the calendar', async () => {
    assert.ok((await h.ok(platform('', { as: viewer }))).holidays.length);
    await h.refused(platform('', { as: viewer, body: { name: 'Day', date: day(30) } }), 403, 'PLATFORM_ACCESS_DENIED');
    await h.refused(platform('', { as: kora.owner }), 403, 'PLATFORM_ACCESS_DENIED');
    for (const body of [{ name: ' ', date: day(30) }, { name: 'Day', date: '2027-02-30' }, { name: 'Day', date: '0027-03-10' }, { name: 'Day' }, { name: 'x'.repeat(121), date: day(30) }, { name: 'Day', date: day(30), expected: 'no' }]) await h.refused(platform('', { body }), 400, 'HOLIDAY_INVALID');
    await h.refused(platform('/nothing', { method: 'DELETE' }), 404, 'HOLIDAY_NOT_FOUND');
  });

  test('an optional or regional holiday does not keep the public holiday out', async () => {
    let offset = 25; while ((await holidaysOf(own, { date: day(offset) })).length) offset += 1;
    const date = day(offset), at = (type, region = null) => ({ organization_id: own.id, name: `Own ${type}`, date, type, region });
    const copies = async (name) => { await platform('', { body: { name, date } }); const found = (await holidaysOf(own, { name })).length; await h.ok(platform(`/${(await listed(name)).holiday_id}`, { method: 'DELETE' })); return found; };
    await m.Holiday.bulkCreate([at('Optional'), at('Regional'), at('Company holiday', 'Lagos')]);
    assert.equal(await copies('Beside them'), 1); assert.equal((await holidaysOf(own, { date })).length, 3, 'their own days stay');
    await m.Holiday.create(at('Public holiday')); assert.equal(await copies('Instead of it'), 0, 'a day off for everyone still does');
    await m.Holiday.destroy({ where: { organization_id: own.id, date } });
  });

  test('confirming or moving a day reaches everyone who left it alone', async () => {
    const eid = await listed('Eid-el-Fitr'), moved = require('moment')(eid.date).subtract(1, 'day').format('YYYY-MM-DD'), name = 'Eid-el-Fitr';
    const everyone = eid.organizations; assert.equal(everyone, await m.Organization.count()); assert.equal(eid.expected, true);
    await m.Holiday.update({ public_holiday_id: null, expected: false }, { where: { organization_id: own.id, public_holiday_id: eid.holiday_id } }); // as when an admin edits it
    const { holidays } = await h.ok(platform(`/${eid.holiday_id}`, { method: 'PATCH', body: { date: moved, expected: false } }));
    assert.deepEqual(holidays.find((each) => each.holiday_id === eid.holiday_id), { holiday_id: eid.holiday_id, name, date: moved, expected: false, organizations: everyone - 1 });
    assert.deepEqual((await holidaysOf(kora, { public_holiday_id: eid.holiday_id })).map((row) => [row.date, row.expected]), [[moved, false]]);
    assert.deepEqual((await holidaysOf(own, { name })).at(-1).date, eid.date);
    await h.refused(platform('', { body: { name, date: moved } }), 409, 'HOLIDAY_EXISTS');
    assert.equal(await service.fill(), 0, 'the calculated date is not added again');
    const entry = await m.IdentityAuditLog.findOne({ where: { action: 'platform.holidays.updated' } });
    assert.deepEqual([entry.actor_user_id, entry.changes.from.date, entry.changes.to.date, entry.changes.organizations], [operator.user_id, eid.date, moved, everyone - 1]);
  });

  test('a declared day clears that day\'s arrival marks everywhere, and removing it works them out again', async () => {
    const worked = now.clone().subtract(1, 'day'); while (worked.isoWeekday() > 5) worked.subtract(1, 'day');
    const date = worked.format('YYYY-MM-DD'), at = (hour, minute) => worked.clone().startOf('day').hour(hour).minute(minute).toDate();
    const row = (company, user, clock_in, punctuality, status = 'completed') => m.Attendance.create({ organization_id: company.id, user_id: user.user_id, work_date: date, clock_in, clock_out: at(17, 0), status, punctuality });
    await m.Setting.create({ organization_id: own.id, key: 'WORK_START_TIME', value: '11:00' });
    const rows = [await row(kora, kora.staff[0], at(10, 0), 'late'), await row(kora, kora.staff[1], at(8, 0), null, 'cancelled'), await row(own, own.staff[0], at(10, 0), 'early')];
    const marks = async () => { for (const each of rows) await each.reload(); return rows.map((each) => each.punctuality); };
    const { holidays } = await h.ok({ then: (done) => platform('', { body: { name: 'Declared day', date } }).then((response) => done({ ...response, status: response.status === 201 ? 200 : response.status })) });
    const { holiday_id } = holidays.find((each) => each.name === 'Declared day');
    assert.deepEqual(await marks(), [null, null, null]);
    const trail = await m.AuditLog.findOne({ where: { organization_id: kora.id, action: 'attendance.arrivals_refreshed' } });
    assert.deepEqual([trail.actor_user_id, trail.changes], [null, { dates: [date], entries: 1, actor_identity_id: operator.user_id }]);
    await h.ok(platform(`/${holiday_id}`, { method: 'DELETE' }));
    assert.deepEqual(await marks(), ['late', null, 'early'], 'each against its own start time; a cancelled day has none');
    assert.equal((await holidaysOf(kora, { name: 'Declared day' })).length, 0); assert.equal(await listed('Declared day'), undefined);
  });

  test('a clock-in being saved while a holiday is added gets no mark', async () => {
    const { runWithTenant, resolveTenantContext } = require('../services/tenantContext'), { punctualityFor } = require('../utils/punctuality');
    const at = now.clone().add(20, 'days').hour(11); while (at.isoWeekday() > 5) at.add(1, 'day');
    const date = at.format('YYYY-MM-DD'), user_id = kora.staff[0].user_id; await m.Holiday.destroy({ where: { organization_id: kora.id, date } });
    let adding; const entry = await runWithTenant(await resolveTenantContext({ userId: user_id, organizationId: kora.id }), () => h.db.transaction(async (transaction) => {
      const punctuality = await punctualityFor(at, transaction); assert.equal(punctuality, 'late');
      adding = platform('', { body: { name: 'Sudden day', date } }); await new Promise((resolve) => setTimeout(resolve, 400)); // it waits for this clock-in
      return m.Attendance.create({ organization_id: kora.id, user_id, work_date: date, clock_in: at.toDate(), status: 'present', punctuality }, { transaction });
    }));
    assert.equal((await adding).status, 201); assert.equal((await entry.reload()).punctuality, null);
  });

  test('a change within the next week tells everyone in the organization once', async () => {
    const said = async () => (await m.Notification.findAll({ where: { organization_id: kora.id }, raw: true })).map((row) => row.message).sort();
    await m.Holiday.destroy({ where: { organization_id: kora.id, date: Array.from({ length: 50 }, (_, index) => day(index)) } }); // a real holiday in these weeks would be skipped
    await platform('', { body: { name: 'Near day', date: day(5) } }); await platform('', { body: { name: 'Far day', date: day(40) } });
    const near = await listed('Near day'), far = await listed('Far day');
    await h.ok(platform(`/${far.holiday_id}`, { method: 'PATCH', body: { date: day(41) } })); await h.ok(platform(`/${near.holiday_id}`, { method: 'PATCH', body: { name: 'Near day off' } }));
    await h.ok(platform(`/${near.holiday_id}`, { method: 'PATCH', body: { date: day(6) } }));
    await eventually(said, Array(3).fill(`Near day off is now on ${day(6)}, not ${day(5)}.`)); // the owner and two staff
    for (const to of [5, 6, 5]) await h.ok(platform(`/${near.holiday_id}`, { method: 'PATCH', body: { date: day(to) } }));
    await eventually(async () => (await said()).length, 12); // four moves, though two of the messages are the same
    await h.ok(platform(`/${near.holiday_id}`, { method: 'DELETE' }));
    // Everywhere, so that nothing is still being sent when the storage is taken down.
    await eventually(() => m.Notification.count({ where: { title: 'Holiday removed' } }), await m.OrganizationMembership.count({ where: { status: 'active' } }));
  });
}
