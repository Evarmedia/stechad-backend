// Attendance checks (#21) and work summaries (#22) for the Stechad Assistant (8d).
// Fixed rules find anomalies and the AI only puts them into words (Q2); location is never read (Q4).
// People: yourself, your direct reports (reports_to), or anyone in the organization for HR admins (Q3).
const moment = require('moment');
const { Op } = require('sequelize');
const { getWorkforceMoment } = require('../../utils/attendanceScheduler');
const { hasHRCapability } = require('../../utils/permissions');
const { ROLE_INCLUDE } = require('../../utils/roleUtils');
const { workedSeconds } = require('../intervalAttendance');
const { tracksAttendance } = require('../../utils/personalWorkforce');

const RULES = { late: 3, forgotten: 2, shortHours: 4, longHours: 12 };
const ORGANIZATION_TOP = 10, TEAM_MAX = 50, SUMMARY_BUDGET = 6000; // the AI reads at most 8000 characters per result
const fail = (message) => Object.assign(new Error(message), { status: 409 }); // the AI reads the message and tells the person
const DATE = 'YYYY-MM-DD';

// A month the person can ask about: this month back to 11 months ago. The current month runs to today ("so far").
function period(month, fallback = 'current') {
  const now = getWorkforceMoment();
  const value = month || (fallback === 'last' ? now.clone().subtract(1, 'month') : now).format('YYYY-MM');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw fail('Give the month as YYYY-MM, for example 2026-11.');
  const start = now.clone().year(Number(value.slice(0, 4))).month(Number(value.slice(5)) - 1).startOf('month');
  const ago = now.diff(start, 'months');
  if (start.isAfter(now)) throw fail('That month hasn\'t started yet.');
  if (ago > 11) throw fail('Only the last 12 months can be checked.');
  const end = start.clone().endOf('month'), soFar = end.isAfter(now);
  return { month: value, label: start.format('MMMM YYYY'), from: start.format(DATE), to: (soFar ? now : end).format(DATE), today: now.format(DATE), soFar };
}

// One person's flags for a period. Pure, so the rules are tested without a database.
// rows: their attendance rows; holidays: Set of dates; leave: Set of dates on approved leave.
function review({ rows, from, to, today, holidays = new Set(), leave = new Set() }) {
  const late = [], forgotten = [], short = [], long = [], offDays = [], recorded = new Set();
  for (const row of rows) {
    if (row.status === 'cancelled') continue;
    const date = row.work_date; recorded.add(date);
    if (row.punctuality === 'late') late.push(date); // marked at clock-in, or corrected by an admin
    if (moment(date).isoWeekday() > 5 || holidays.has(date)) offDays.push(date);
    // A day closed without a clock-out is marked absent by the nightly job; today may still be open.
    // An interval that ends by itself is how Interval check-in works, not a clock-out someone forgot.
    if ((row.clock_out_source === 'automatic' && !row.sessions) || (!row.clock_out && date !== today)) { forgotten.push(date); continue; }
    if (!row.clock_out || (row.sessions && date === today)) continue; // today can still go on after a session
    const hours = workedSeconds(row) / 3600;
    if (hours < RULES.shortHours) short.push(date); else if (hours > RULES.longHours) long.push(date);
  }
  const absent = [];
  for (let day = moment(from); day.format(DATE) <= to && day.format(DATE) < today; day.add(1, 'day')) {
    const date = day.format(DATE);
    if (day.isoWeekday() <= 5 && !holidays.has(date) && !leave.has(date) && !recorded.has(date)) absent.push(date);
  }
  const checks = {
    late: { days: late, flagged: late.length >= RULES.late },
    forgotten_clock_outs: { days: forgotten, flagged: forgotten.length >= RULES.forgotten },
    absences: { days: absent, flagged: absent.length > 0 },
    short_days: { days: short, flagged: short.length > 0 },
    long_days: { days: long, flagged: long.length > 0 },
  };
  return { days_recorded: recorded.size, flags: Object.values(checks).filter((check) => check.flagged).length, ...checks, weekend_or_holiday_work: { days: offDays, note: true } };
}

const fullName = (user) => `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'Unnamed person';
// HR admins see everyone active in the organization; anyone else sees their direct reports.
async function reachable(actor) {
  const { User } = require('../hrModels');
  const admin = await hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']);
  const users = await User.findAll({ where: admin ? { is_active: true } : { is_active: true, reports_to_user_id: actor.user_id }, attributes: ['user_id', 'first_name', 'last_name', 'role_id'], include: [ROLE_INCLUDE] });
  return { admin, people: users.map((user) => ({ id: user.user_id, name: fullName(user), tracks: tracksAttendance(user) })) };
}
async function pick(actor, person) {
  const wanted = String(person || '').trim().toLowerCase();
  if (!wanted || ['me', 'myself', 'i', 'mine', fullName(actor).toLowerCase()].includes(wanted)) {
    if (!tracksAttendance(actor)) throw fail('You don\'t track attendance in this organization.');
    return { id: actor.user_id, name: fullName(actor), self: true };
  }
  const { people } = await reachable(actor);
  const exact = people.filter((entry) => entry.name.toLowerCase() === wanted);
  const matches = exact.length ? exact : people.filter((entry) => entry.name.toLowerCase().includes(wanted));
  if (matches.length > 1) throw fail(`More than one person matches: ${matches.slice(0, 5).map((entry) => entry.name).join(', ')}. Which one?`);
  if (!matches.length) throw fail(`"${person}" isn't someone whose attendance you can see. You can see your own, your direct reports' and, if you administer HR, anyone's in the organization.`);
  return { ...matches[0], self: matches[0].id === actor.user_id };
}

async function records(ids, { from, to }) {
  const { Attendance, Holiday, LeaveRequest } = require('../hrModels');
  const [rows, holidays, leaves] = await Promise.all([
    Attendance.findAll({ where: { user_id: ids, work_date: { [Op.between]: [from, to] } }, attributes: ['user_id', 'work_date', 'clock_in', 'clock_out', 'clock_out_source', 'status', 'punctuality', 'work_log', 'sessions', 'worked_seconds'], order: [['work_date', 'ASC']] }),
    Holiday.findAll({ where: { date: { [Op.between]: [from, to] } }, attributes: ['date'] }),
    LeaveRequest.findAll({ where: { user_id: ids, status: 'approved', start_date: { [Op.lte]: to }, end_date: { [Op.gte]: from } }, attributes: ['user_id', 'start_date', 'end_date'] }),
  ]);
  const leave = new Map(ids.map((id) => [id, new Set()]));
  for (const request of leaves) for (let day = moment(request.start_date); day.format(DATE) <= request.end_date; day.add(1, 'day')) leave.get(request.user_id)?.add(day.format(DATE));
  return { rows, holidays: new Set(holidays.map((holiday) => holiday.date)), leave };
}
const counts = (result) => Object.fromEntries(Object.entries(result).map(([key, value]) => [key, value?.days ? value.days.length : value]));

// #21. One person (default yourself), or everyone you can see: your reports, or the organization's top 10 for admins.
async function check(actor, { person, everyone, month } = {}) {
  const when = period(month);
  const header = { month: when.label, so_far: when.soFar, rules: 'Late: marked late against the organization\'s start time on 3+ days. Forgotten clock-outs: 2+ automatic or never closed. Absences: weekdays with no record, not a holiday or approved leave. Short under 4 hours, long over 12. Weekend or holiday work is a note.' };
  if (everyone) {
    const { admin, people } = await reachable(actor);
    const others = people.filter((entry) => entry.tracks && entry.id !== actor.user_id);
    if (!others.length) throw fail(admin ? 'Nobody else in this organization clocks in.' : 'Only people who administer HR or have direct reports who clock in can check everyone. You can check your own attendance.');
    const data = await records(others.map((entry) => entry.id), when);
    const reviews = others.map((entry) => {
      const rows = data.rows.filter((row) => row.user_id === entry.id);
      return { name: entry.name, rows: rows.length, ...review({ rows, ...when, holidays: data.holidays, leave: data.leave.get(entry.id) }) };
    }).filter((entry) => !admin || entry.rows > 0) // the organization view skips people with no records
      .sort((a, b) => b.flags - a.flags || a.name.localeCompare(b.name));
    const shown = reviews.slice(0, admin ? ORGANIZATION_TOP : TEAM_MAX).map(({ rows, ...entry }) => counts(entry));
    return { ...header, scope: admin ? 'organization' : 'your direct reports', people_checked: reviews.length, people_with_flags: reviews.filter((entry) => entry.flags).length, people: shown, counts_only: 'Day counts per person; ask about one person for the dates.' };
  }
  const target = await pick(actor, person);
  if (target.tracks === false) throw fail(`${target.name} doesn't clock in, so there is no attendance to check.`);
  const data = await records([target.id], when);
  return { ...header, person: target.self ? 'you' : target.name, ...review({ rows: data.rows, ...when, holidays: data.holidays, leave: data.leave.get(target.id) }) };
}

// #22. A month's work summaries for the AI to recap (default last month). Nothing is saved (Q6).
async function summaries(actor, { person, month } = {}) {
  const when = period(month, 'last');
  const target = await pick(actor, person);
  const { rows } = await records([target.id], when);
  const worked = rows.filter((row) => row.status !== 'cancelled'); // a forgotten clock-out still counts as a day worked
  const hours = worked.reduce((total, row) => total + workedSeconds(row), 0) / 3600;
  const written = worked.filter((row) => row.work_log?.trim());
  const each = Math.max(200, Math.floor(SUMMARY_BUDGET / Math.max(1, written.length))); // keeps the whole month inside one result
  return {
    person: target.self ? 'you' : target.name, month: when.label, so_far: when.soFar, days_worked: worked.length, total_hours: Math.round(hours * 10) / 10,
    days_without_summary: worked.filter((row) => !row.work_log?.trim()).map((row) => row.work_date),
    summaries: written.map((row) => ({ date: row.work_date, text: row.work_log.trim().slice(0, each) })),
  };
}

module.exports = { check, summaries, review, period, RULES };
