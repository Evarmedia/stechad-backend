process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment');
const { review, period } = require('../services/assistant/attendance');
const { getWorkforceMoment } = require('../utils/attendanceScheduler');

// A row on `date` from `start` to `end` hours, in the attendance time zone.
const at = (date, hour) => moment.utc(date).utcOffset(getWorkforceMoment().utcOffset(), true).add(hour, 'hours').toDate();
const row = (date, start, end, extra = {}) => ({ work_date: date, clock_in: at(date, start), clock_out: end === null ? null : at(date, end), status: 'completed', ...extra });
// November 2026: the 2nd is a Monday.
const november = { from: '2026-11-01', to: '2026-11-30', today: '2026-12-22' };

test('anomaly rules: late on 3+ days, 2+ forgotten clock-outs, absences, short and long days, weekend work as a note', () => {
  const rows = [
    ...['2026-11-02', '2026-11-03', '2026-11-04'].map((date) => row(date, 10, 17, { punctuality: 'late' })),
    row('2026-11-05', 8, 11), // short: 3 hours
    row('2026-11-06', 7, 20), // long: 13 hours
    row('2026-11-09', 8, 17, { clock_out_source: 'automatic' }), row('2026-11-10', 8, null, { status: 'absent' }), // forgotten twice
    row('2026-11-07', 10, 12), // a Saturday: no arrival mark however late, short, and a weekend note
    row('2026-11-11', 8, 17, { status: 'cancelled' }), // cancelled days are ignored
  ];
  const holidays = new Set(['2026-11-12']), leave = new Set(['2026-11-13', '2026-11-16']);
  const result = review({ rows, ...november, holidays, leave });
  assert.deepEqual(result.late.days, ['2026-11-02', '2026-11-03', '2026-11-04']); assert.equal(result.late.flagged, true);
  assert.deepEqual(result.forgotten_clock_outs, { days: ['2026-11-09', '2026-11-10'], flagged: true });
  assert.deepEqual(result.short_days.days, ['2026-11-05', '2026-11-07']); assert.deepEqual(result.long_days.days, ['2026-11-06']);
  assert.deepEqual(result.weekend_or_holiday_work, { days: ['2026-11-07'], note: true });
  assert.ok(!result.absences.days.includes('2026-11-12'), 'a holiday is not an absence');
  assert.ok(!result.absences.days.some((day) => leave.has(day)), 'approved leave is not an absence');
  assert.ok(result.absences.days.includes('2026-11-11'), 'a cancelled day counts as no record');
  assert.ok(!result.absences.days.includes('2026-11-14') && !result.absences.days.includes('2026-11-15'), 'weekends are not absences');
  assert.equal(result.absences.days[0], '2026-11-11'); assert.equal(result.absences.days.at(-1), '2026-11-30');
  assert.equal(result.flags, 5); assert.equal(result.days_recorded, 8);
});

test('anomaly rules: below the lines nothing is flagged, and today\'s open day is not a forgotten clock-out', () => {
  const today = '2026-11-04';
  const rows = [row('2026-11-02', 9.5, 17, { punctuality: 'late' }), row('2026-11-03', 9.5, 17, { punctuality: 'late' }), row(today, 8, null, { status: 'present' })];
  const result = review({ rows, from: '2026-11-01', to: today, today });
  assert.equal(result.late.flagged, false, 'two late days are under the line of three');
  assert.deepEqual(result.forgotten_clock_outs, { days: [], flagged: false });
  assert.deepEqual(result.absences.days, [], 'today is not over, so it is never an absence');
  assert.equal(result.flags, 0);
  assert.equal(review({ rows: [row('2026-11-02', 8, 17, { clock_out_source: 'automatic' })], from: '2026-11-01', to: today, today }).forgotten_clock_outs.flagged, false, 'one forgotten clock-out is under the line of two');
});

test('periods: this month so far by default, last month for summaries, only the last 12 months', () => {
  const now = getWorkforceMoment();
  const current = period();
  assert.deepEqual([current.month, current.soFar, current.to], [now.format('YYYY-MM'), true, now.format('YYYY-MM-DD')]);
  const last = period(undefined, 'last');
  assert.equal(last.month, now.clone().subtract(1, 'month').format('YYYY-MM')); assert.equal(last.soFar, false);
  assert.equal(last.to, now.clone().subtract(1, 'month').endOf('month').format('YYYY-MM-DD'));
  assert.equal(period(now.clone().subtract(11, 'months').format('YYYY-MM')).soFar, false);
  assert.throws(() => period(now.clone().subtract(12, 'months').format('YYYY-MM')), /last 12 months/);
  assert.throws(() => period(now.clone().add(1, 'month').format('YYYY-MM')), /hasn't started/);
  assert.throws(() => period('November'), /YYYY-MM/);
  assert.throws(() => period('2026-13'), /YYYY-MM/);
});
