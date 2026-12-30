const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.WORKFORCE_TEST_DATABASE_URL;
if (!url) test('interval attendance (set WORKFORCE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  let h, m, kora, other, admin, ada, ben, asked, down = false;
  const realFetch = global.fetch;
  const LAGOS = { latitude: 6.6018, longitude: 3.3515, accuracy: 15 }, LEKKI = { latitude: 6.4474, longitude: 3.4723, accuracy: 20 };
  const hr = (path, as, body, method, company = kora) => h.call(path, { as, body, method, organization: company.organization });
  const clock = async (as) => (await h.ok(hr('/staff/attendance', as))).summary;
  const inside = (path, as, body = LAGOS) => hr(`/staff/attendance/${path}`, as, body);
  const share = (as, enabled = true) => h.ok(hr('/staff/location-sharing', as, { enabled, permission_status: 'granted' }, 'PUT'));
  const type = (body, as = kora.owner, method = 'PUT') => hr('/admin/attendance-type', as, body, method);
  const notices = async (as, title) => m.Notification.count({ where: { user_id: as.user_id, title } });
  const points = (as) => m.AttendanceLocation.findAll({ where: { user_id: as.user_id }, order: [['recorded_at', 'ASC']] });
  before(async () => {
    process.env.GEOAPIFY_API_KEY = 'test-map-key'; asked = [];
    global.fetch = async (input, options) => {
      const address = new URL(input.url || input); if (!address.hostname.endsWith('geoapify.com')) return realFetch(input, options);
      asked.push(address); if (down) throw new Error('fetch failed');
      return address.hostname.startsWith('maps') ? new Response(Buffer.from('a picture'), { headers: { 'content-type': 'image/png' } })
        : Response.json({ features: [{ properties: { formatted: `Near ${address.searchParams.get('lat')}`, city: 'Lagos', country: 'Nigeria' } }] });
    };
    h = await require('./support/payrollHarness').start(url, 'interval'); m = h.m;
    require('../modules/hr').mountRoutes(h.app);
    const qi = h.db.getQueryInterface(), migration = require('../migrations/20261231100000-interval-attendance');
    await migration.down(qi); await migration.up(qi); await migration.up(qi);
    kora = await h.company({ staff: 2, managers: false }); other = await h.company({ staff: 1, managers: false }); [ada, ben] = kora.staff;
    admin = await h.identity('Ade', 'Min'); await h.hire(kora, admin, kora.roles.admin);
    await m.HRProfile.update({ reports_to_user_id: ben.user_id }, { where: { user_id: ada.user_id } });
  });
  after(async () => { global.fetch = realFetch; delete process.env.GEOAPIFY_API_KEY; await h?.stop(); });

  test('a week under Interval check-in', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-02T10:00:00+01:00') });
    const at = (time) => t.mock.timers.setTime(new Date(`${time}+01:00`).getTime());

    // ---- Choosing it: owners and admins, from tomorrow ----
    assert.deepEqual(await h.ok(type(undefined, admin, 'GET')), { today: '2026-11-02', current: { type: 'standard', interval_minutes: 180, work_end: '17:00' }, next: null });
    for (const who of [ada, ben]) assert.equal((await type({ type: 'standard' }, who)).status, 403);
    for (const body of [{ type: 'interval', interval_minutes: 200, work_end: '17:00' }, { type: 'interval', interval_minutes: 180, work_end: '09:00' }, { type: 'other' }]) assert.equal((await type(body)).status, 400);
    assert.equal((await inside('clock-in', ada, {})).data.sessions, null, 'Monday is still Standard');
    const wanted = { type: 'interval', interval_minutes: 120, work_end: '17:30' };
    assert.deepEqual((await h.ok(type(wanted))).next, { ...wanted, from: '2026-11-03' });
    assert.deepEqual((await h.ok(type(wanted))).next, { ...wanted, from: '2026-11-03' });
    assert.deepEqual([await notices(ada, 'Interval check-in starts tomorrow'), await notices(kora.owner, 'Interval check-in starts tomorrow')], [1, 0], 'told once; the owner does not clock in');
    assert.equal((await clock(ada)).clock.type, 'standard');
    assert.equal((await h.ok(type(undefined, kora.owner, 'DELETE'))).next, null); assert.equal(await notices(ada, 'Attendance stays as it is'), 1);
    await h.ok(type({ ...wanted, interval_minutes: 180, work_end: '17:00' }));
    assert.equal((await hr('/admin/settings', kora.owner, { settings: { ATTENDANCE_PLAN: '{}' } }, 'PUT')).status, 400);
    assert.equal((await hr('/admin/settings', kora.owner, { settings: { WORK_START_TIME: '17:00' } }, 'PUT')).status, 400, 'work can\'t start when it ends');
    await h.ok(hr('/staff/attendance/clock-out', ada, { work_log: 'Monday' }));

    // ---- Clocking in ----
    at('2026-11-03T08:58:00');
    let state = await clock(ada); assert.deepEqual([state.clock.type, state.clock.intervalMinutes, state.clock.workEnd, state.clock.agreed, state.clock.dayEnded, state.today], ['interval', 180, '17:00', false, false, null]);
    assert.equal((await h.ok(hr('/staff/attendance', other.staff[0], undefined, 'GET', other))).summary.clock.type, 'standard', 'only this organization changed');
    await h.refused(inside('clock-in', ada, { ...LAGOS, agreed: true }), 409, 'LOCATION_REQUIRED');
    await share(ada);
    await h.refused(inside('clock-in', ada), 409, 'AGREEMENT_REQUIRED'); assert.equal(await m.Attendance.count({ where: { user_id: ada.user_id, work_date: '2026-11-03' } }), 0);
    await h.refused(inside('clock-in', ada, { agreed: true, location_denied: true }), 409, 'LOCATION_REQUIRED');
    const first = await inside('clock-in', ada, { ...LAGOS, agreed: true }); assert.equal(first.status, 201, JSON.stringify(first));
    assert.deepEqual([first.data.sessions.length, first.data.isOpen, first.data.endsWith, first.data.punctuality, first.data.location], [1, true, 'interval', 'on_time', null]);
    assert.equal(first.data.autoClockOutAt, '2026-11-03T10:58:00.000Z');
    await h.refused(inside('clock-in', ada), 409, 'ALREADY_CLOCKED_IN');
    assert.equal(await m.AuditLog.count({ where: { action: 'attendance.interval_agreed' } }), 1);

    // ---- One point in ten minutes, and nothing after the end ----
    for (const minute of ['09:03', '09:08', '09:12', '09:18']) { at(`2026-11-03T${minute}:00`); await h.ok(hr('/staff/location', ada, LAGOS)); }
    assert.deepEqual((await points(ada)).map((point) => point.kind), ['clock_in', 'check', 'check']);
    assert.equal((await m.Attendance.findByPk(first.data.id)).latitude, null, 'the place is kept in the trail only');

    // ---- "I'm still working", then no answer ----
    at('2026-11-03T11:40:00'); await h.refused(inside('still-working', ada), 409, 'TOO_EARLY');
    at('2026-11-03T11:50:00'); assert.equal((await h.ok(inside('still-working', ada))).autoClockOutAt, '2026-11-03T13:50:00.000Z');
    at('2026-11-03T14:52:00');
    assert.equal((await hr('/staff/location', ada, LAGOS)).status, 409, 'nothing is recorded once the interval is over, even before anyone noticed');
    await h.refused(inside('still-working', ada), 409, 'CLOCKED_OUT');
    state = await clock(ada); assert.deepEqual([state.today.isOpen, state.today.clockOut, state.today.workedSeconds, state.today.sessions[0].by], [false, '02:50 PM', (5 * 60 + 52) * 60, 'interval']);
    assert.equal(await notices(ada, 'You were clocked out at 2:50 PM'), 1);

    // ---- Back in: the time continues; clocking out needs a summary; the day ends for everyone ----
    at('2026-11-03T15:00:00'); const back = (await inside('clock-in', ada, LEKKI)).data; assert.deepEqual([back.id, back.sessions.length, back.endsWith, back.workedSeconds, back.punctuality, back.clockIn], [first.data.id, 2, 'day', (5 * 60 + 52) * 60, 'on_time', '08:58 AM']);
    at('2026-11-03T15:10:00'); assert.equal((await hr('/staff/attendance/clock-out', ada, LEKKI)).status, 400);
    const out = await h.ok(hr('/staff/attendance/clock-out', ada, { ...LEKKI, work_log: 'Site visit' })); assert.deepEqual([out.sessions[1].by, out.workLog, out.workedSeconds, out.workedDuration], ['person', 'Site visit', (6 * 60 + 2) * 60, '6h 2m']);
    at('2026-11-03T16:00:00'); await inside('clock-in', ada, {});
    at('2026-11-03T16:55:00'); await h.refused(inside('still-working', ada), 409, 'TOO_EARLY');
    at('2026-11-03T17:01:00'); state = await clock(ada); assert.deepEqual([state.today.sessions[2].by, state.today.clockOut, state.today.workLog, state.clock.dayEnded], ['day', '05:00 PM', 'Site visit', true]);
    assert.equal(await m.Notification.count({ where: { user_id: ada.user_id, title: 'You were clocked out at 5:00 PM' } }), 0, 'the end of the day needs no notice');
    await h.refused(inside('clock-in', ada), 409, 'DAY_ENDED');

    // ---- Where they were ----
    const own = `/staff/attendance/${first.data.id}`, record = `/admin/users/${ada.user_id}/attendance`; asked.length = 0;
    const trail = await h.ok(hr(`${own}/trail`, ada));
    assert.deepEqual(trail.places.map((place) => [place.number, place.address]), [[1, 'Near 6.6018'], [2, 'Near 6.4474']]);
    assert.deepEqual(trail.stops.map((stop) => stop.kind), ['place', 'gap', 'place', 'gap', 'place', 'unavailable', 'gap']); assert.equal(trail.expired, false);
    assert.equal(asked.length, 2); assert.deepEqual(await h.ok(hr(`${record}/${first.data.id}/trail`, admin)), trail, 'an admin sees the same'); assert.equal(asked.length, 2, 'addresses are looked up once');
    const map = await h.raw(`${record}/${first.data.id}/map`, { as: kora.owner, organization: kora.organization });
    assert.deepEqual([map.status, map.headers.get('content-type'), map.headers.get('cache-control'), await map.text()], [200, 'image/png', 'private, no-store', 'a picture']);
    assert.match(asked.at(-1).searchParams.get('marker'), /lonlat:3.3515,6.6018;.*text:1;.*\|lonlat:3.4723,6.4474;.*text:2;/); assert.match(asked.at(-1).searchParams.get('geometry'), /^polyline:3.3515,6.6018,/);
    down = true; const failed = await hr(`${own}/map`, ada); assert.equal(failed.status, 502); assert.doesNotMatch(JSON.stringify(failed), /test-map-key/); down = false;
    for (const [path, who, status] of [[`${record}/${first.data.id}/trail`, ben, 403], [`${own}/trail`, ben, 404], [`${record}/${first.data.id}/map`, ben, 403], [`/admin/users/${ben.user_id}/attendance/${first.data.id}/trail`, admin, 404]]) assert.equal((await hr(path, who)).status, status, `${path} ${who.first_name}`);
    assert.equal((await hr(`${record}/${first.data.id}/trail`, other.owner, undefined, 'GET', other)).status, 404, 'nor another organization');
    await share(ada, false); assert.equal((await points(ada)).length, 7, 'turning location off keeps what was recorded');

    // ---- The same month for the person and the admin ----
    at('2026-11-04T10:00:00');
    const mine = await h.ok(hr('/staff/attendance?month=2026-11', ada)), theirs = await h.ok(hr(`${record}?month=2026-11`, admin));
    assert.deepEqual(theirs.stats, mine.stats); assert.deepEqual(theirs.entries, mine.entries); assert.equal(theirs.type, 'interval');
    assert.deepEqual([mine.stats.expected_days, mine.stats.logged_days, mine.stats.percent, mine.stats.automatic_clock_outs, mine.summary.attendanceRate], [2, 2, 100, 1, 100]);
    assert.equal((await hr(`${record}?month=2026-1`, admin)).status, 400);
    const older = await h.ok(hr(`${record}?start_date=2026-11-03&end_date=2026-11-03`, admin)); assert.equal(Math.round(older.summary.workedHours * 60), 7 * 60 + 2, 'the gaps are left out of the hours');

    // ---- Location off after agreeing; the Stechad Assistant ----
    await h.refused(inside('clock-in', ada), 409, 'LOCATION_REQUIRED');
    const context = { organizationId: kora.id, userId: ada.user_id, membershipId: (await m.OrganizationMembership.findOne({ where: { organization_id: kora.id, user_id: ada.user_id } })).membership_id };
    const { runWithTenant, resolveTenantContext, getHRIdentity } = require('../services/tenantContext');
    const { actions } = require('../services/assistant/hr'), action = actions.find((each) => each.name === 'clock_in');
    const as = (run) => runWithTenant(context, async () => run(getHRIdentity(await m.User.findByPk(ada.user_id), await resolveTenantContext(context)))), propose = () => as((actor) => action.propose(actor, {}));
    await assert.rejects(propose, /Location is off/); await share(ada); assert.equal((await propose()).title, 'Clock in');
    const twice = await Promise.all([inside('clock-in', ada, LAGOS), inside('clock-in', ada, LAGOS)]); assert.deepEqual(twice.map((answer) => answer.status).sort(), [201, 409], 'pressed twice at once');
    await assert.rejects(propose, /already clocked in/);
    at('2026-11-04T10:30:00'); await h.ok(hr('/staff/attendance/clock-out', ada, { work_log: 'Site visit' })); await inside('clock-in', ada, LAGOS);
    const leave = await as(async (actor) => actions.find((each) => each.name === 'clock_out').propose(actor, { work_summary: 'Stock count' })); assert.equal(leave.request.body.work_log, 'Site visit\nStock count', 'added to what was written before');
    at('2026-11-04T13:35:00'); assert.equal((await propose()).title, 'Clock back in');

    // ---- Back to Standard from the next day ----
    await h.ok(type({ type: 'standard' })); at('2026-11-05T09:00:00');
    assert.equal((await inside('clock-in', ada, LAGOS)).data.sessions, null); assert.equal((await clock(ada)).clock.type, 'standard');
    assert.deepEqual((await h.ok(type(undefined, admin, 'GET'))).current, { type: 'standard', interval_minutes: 180, work_end: '17:00' });

    // ---- Kept for 90 days ----
    at('2027-01-31T08:00:00'); // tokens and plans are not what is tested here: only the points' age
    const { purge, trail: read } = require('../services/intervalAttendance'), day = await m.Attendance.findByPk(first.data.id);
    assert.ok((await read(day)).stops.length); at('2027-02-02T09:00:00');
    const later = await read(day); assert.deepEqual([later.stops.length, later.expired], [0, true], 'gone at 90 days, before anything is deleted');
    await purge(); assert.deepEqual([...new Set((await points(ada)).map((point) => point.recorded_at.toISOString().slice(0, 10)))], ['2026-11-04'], 'deleted day by day');
    assert.equal((await m.Attendance.findByPk(first.data.id)).worked_seconds, (7 * 60 + 2) * 60, 'the hours stay');
  });
}
