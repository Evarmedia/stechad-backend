const { test } = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment');
const { deadline, openSession, renewSession, closeSession, trailOf } = require('../services/intervalAttendance');
const { planOn, problem } = require('../services/attendanceType');
const { monthStats } = require('../services/attendanceMonth');

const plan = { type: 'interval', interval_minutes: 180, work_end: '17:00' };
const at = (time, day = '2026-11-02') => moment.parseZone(`${day}T${time}:00+01:00`), iso = (time) => at(time).toISOString();

test('a session ends with its interval, or with the day when that comes first', () => {
  assert.deepEqual(deadline(at('09:00'), plan), { at: at('12:00').toDate(), ends: 'interval' });
  assert.deepEqual(deadline(at('14:00'), plan), { at: at('17:00').toDate(), ends: 'day' });
  assert.deepEqual(deadline(at('14:01'), plan), { at: at('17:00').toDate(), ends: 'day' });
});
test('time adds up over sessions and leaves out the gaps', () => {
  let row = openSession(null, at('09:00'), plan);
  row = { ...row, ...renewSession(row, at('11:55'), plan) };
  assert.equal(+row.auto_clock_out_at, +at('14:55'));
  row = { ...row, ...closeSession(row) }; // nobody answered
  assert.deepEqual([row.worked_seconds, row.clock_out_source, row.status, +row.clock_out], [5 * 3600 + 55 * 60, 'automatic', 'completed', +at('14:55')]);
  row = { ...row, ...openSession(row, at('15:30'), plan) }; assert.deepEqual([row.clock_out, row.status], [null, 'present']);
  row = { ...row, ...closeSession(row, at('16:00').toDate()) };
  assert.equal(row.worked_seconds, 6 * 3600 + 25 * 60);
  assert.deepEqual(row.sessions, [{ from: iso('09:00'), to: iso('14:55'), by: 'interval' }, { from: iso('15:30'), to: iso('16:00'), by: 'person' }]);
});
test('a change of type applies from its day on', () => {
  const saved = { type: 'standard', interval_minutes: 180, work_end: '17:00', next: { ...plan, interval_minutes: 90, from: '2026-11-03' } };
  assert.equal(planOn(null, '2026-11-02').type, 'standard'); assert.equal(planOn(saved, '2026-11-02').type, 'standard');
  assert.deepEqual(planOn(saved, '2026-11-03'), { ...plan, interval_minutes: 90 });
  for (const wrong of [{}, { type: 'shift' }, { ...plan, interval_minutes: 45 }, { ...plan, interval_minutes: 100 }, { ...plan, interval_minutes: 510 }, { ...plan, interval_minutes: '180' }, { ...plan, work_end: '5pm' }, { ...plan, work_end: undefined }]) assert.ok(problem(wrong), JSON.stringify(wrong));
  assert.equal(problem(plan), null); assert.equal(problem({ type: 'standard' }), null);
});
test('the trail joins points in one place, numbers places once and says when nothing was recorded', () => {
  const office = { latitude: 6.6018, longitude: 3.3515, accuracy: 15 }, near = { latitude: 6.6021, longitude: 3.3517, accuracy: 30 }, site = { latitude: 6.4474, longitude: 3.4723, accuracy: 20 }, none = { latitude: null, longitude: null, accuracy: null };
  const point = (time, where, kind = 'check') => ({ location_id: time, kind, recorded_at: at(time).toDate(), ...where });
  const { places, stops } = trailOf([point('09:00', none, 'clock_in'), point('09:10', office), point('09:20', near), point('10:20', office), point('10:30', site), point('10:40', office), point('13:00', site, 'clock_in')],
    [{ from: iso('09:00'), to: iso('12:00') }, { from: iso('13:00'), to: null }], at('13:10').toDate());
  assert.deepEqual(places.map((place) => [place.number, place.latitude]), [[1, 6.6018], [2, 6.4474]]);
  assert.deepEqual(stops.map((stop) => [stop.kind, stop.place || stop.during || null, moment(stop.from).utcOffset(60).format('HH:mm'), moment(stop.to).utcOffset(60).format('HH:mm'), stop.points || 0]), [
    ['unavailable', 'clock_in', '09:00', '09:00', 0], ['place', 1, '09:10', '09:20', 2], ['gap', null, '09:20', '10:20', 0], ['place', 1, '10:20', '10:20', 1],
    ['place', 2, '10:30', '10:30', 1], ['place', 1, '10:40', '10:40', 1], ['gap', null, '10:40', '12:00', 0], ['place', 2, '13:00', '13:00', 1]]);
  assert.equal(stops[1].accuracy, 30, 'the least exact point speaks for the stay');
});
test('a point known only to within kilometres does not swallow the places after it', () => {
  const point = (time, latitude, longitude, accuracy) => ({ location_id: time, kind: 'check', recorded_at: at(time).toDate(), latitude, longitude, accuracy });
  const { places, stops } = trailOf([point('09:00', 6.5244, 3.3792, 20000), point('09:10', 6.6018, 3.3515, 400), point('09:20', 6.6030, 3.3515, 12), point('09:30', 6.4474, 3.4723, 20)], [{ from: iso('09:00'), to: iso('09:40') }]);
  assert.deepEqual(places.map((place) => [place.latitude, place.accuracy]), [[6.5244, 20000], [6.6030, 12], [6.4474, 20]], 'and a better point corrects its place');
  assert.deepEqual(stops.map((stop) => [stop.place, stop.points]), [[1, 1], [2, 2], [3, 1]]);
});
test('the month counts working days, and leave or a holiday is nobody\'s missed day', () => {
  // November 2026 starts on a Sunday. Today is Tuesday the 10th, 10:00.
  const row = (day, from, to, values = {}) => ({ work_date: `2026-11-${day}`, clock_in: at(from, `2026-11-${day}`).toDate(), clock_out: to && at(to, `2026-11-${day}`).toDate(), status: to ? 'completed' : 'present', punctuality: null, ...values });
  const base = { from: '2026-11-01', to: '2026-11-30', today: '2026-11-10', holidays: new Set(['2026-11-04']), leave: new Set(['2026-11-05', '2026-11-06']), now: at('10:00', '2026-11-10').toDate() };
  const rows = [row('02', '09:00', '17:00', { punctuality: 'on_time' }), row('03', '09:30', '17:30', { punctuality: 'late' }), row('04', '10:00', '12:00'), row('06', '09:00', '11:00', { punctuality: 'early' }), row('09', '09:00', null, { status: 'absent' })];
  const stats = monthStats({ ...base, rows });
  assert.deepEqual([stats.expected_days, stats.logged_days, stats.missed_days, stats.percent], [4, 3, 1, 75], '2, 3, 6 (worked on leave) and 9; not the holiday, the other leave day or today');
  assert.deepEqual([stats.worked_seconds, stats.average_seconds, stats.days_worked], [20 * 3600, 5 * 3600, 4]);
  assert.deepEqual([stats.early, stats.on_time, stats.late, stats.automatic_clock_outs], [1, 1, 1, 0]);
  const open = row('10', '08:00', null, { sessions: [{ from: at('08:00', '2026-11-10').toISOString(), to: at('09:00', '2026-11-10').toISOString(), by: 'interval' }, { from: at('09:30', '2026-11-10').toISOString(), to: null, ends: 'interval' }], worked_seconds: 3600 });
  const running = monthStats({ ...base, rows: [...rows, open] });
  assert.deepEqual([running.expected_days, running.logged_days, running.worked_seconds, running.average_seconds, running.automatic_clock_outs], [5, 4, 21.5 * 3600, 5 * 3600, 1], 'the running session counts in the total, not in the average');
  assert.equal(monthStats({ ...base, from: '2026-11-10', rows: [] }).percent, null, 'nothing to measure yet');
});
