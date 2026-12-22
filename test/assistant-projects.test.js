const test = require('node:test');
const assert = require('node:assert/strict');
const { flags, summary } = require('../services/assistant/projects');

const now = new Date('2027-02-01T00:00:00Z');
const project = (fields) => ({ title: 'P', status: 'in_progress', priority: 'medium', progress: 50, start_date: '2027-01-02', deadline: '2027-03-03', updated_at: '2027-01-30', tasks: [], ...fields });

test('rules: overdue after the deadline, behind when progress trails time used by more than 25 points, stalled after 14 days', () => {
  assert.deepEqual(flags(project({}), now), { overdue: false, behind: false, stalled: false, time_used_percent: 50 });
  assert.equal(flags(project({ progress: 24 }), now).behind, true, '50% of time used, 24% done');
  assert.equal(flags(project({ progress: 25 }), now).behind, false, 'exactly 25 points under is not behind');
  assert.equal(flags(project({ deadline: '2027-01-31' }), now).overdue, true);
  assert.equal(flags(project({ deadline: '2027-01-31', progress: 0 }), now).behind, false, 'overdue, not also behind');
  assert.equal(flags(project({ updated_at: '2027-01-17' }), now).stalled, true);
  assert.equal(flags(project({ updated_at: '2027-01-19' }), now).stalled, false);
  assert.equal(flags(project({ start_date: null, progress: 0 }), now).behind, false, 'no start date: no time share');
  assert.deepEqual(flags(project({ status: 'on_hold', deadline: '2027-01-01' }), now), { overdue: false, behind: false, stalled: false, time_used_percent: null }, 'on hold is listed apart, never flagged');
});

test('summary groups the projects, counts the rest as on track, and counts open tasks', () => {
  const result = summary([
    project({ title: 'Late', deadline: '2027-01-20', tasks: [{ status: 'pending' }, { status: 'completed' }, { status: 'in_progress' }] }),
    project({ title: 'Slow', progress: 10 }),
    project({ title: 'Paused', status: 'on_hold' }),
    project({ title: 'Fine' }),
  ], now);
  assert.equal(result.open_projects, 4); assert.equal(result.on_track, 1);
  assert.deepEqual(result.overdue.map((item) => [item.title, item.open_tasks, item.deadline]), [['Late', 2, '2027-01-20']]);
  assert.deepEqual(result.behind.map((item) => [item.title, item.time_used_percent]), [['Slow', 50]]);
  assert.deepEqual(result.on_hold.map((item) => item.title), ['Paused']);
  assert.deepEqual(result.stalled, []);
  assert.match(result.rules, /25 points/);
});
