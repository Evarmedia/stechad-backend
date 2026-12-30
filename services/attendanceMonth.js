// One person's month of attendance, worked out the same way wherever it is shown: their own Attendance page and
// dashboard, the record an admin opens, and the Stechad Assistant.
const moment = require('moment');
const { Op } = require('sequelize');
const { Attendance, Holiday, LeaveRequest } = require('./hrModels');
const { HRProfile } = require('../models');
const { peekTenantContext } = require('./tenantContext');
const { getWorkforceMoment } = require('../utils/attendanceScheduler');
const { EVERYONE_OFF } = require('../utils/punctuality');
const { workedSeconds } = require('./intervalAttendance');

const DATE = 'YYYY-MM-DD';
const isMonth = (month) => typeof month === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(month);
const attended = (row) => !['absent', 'cancelled'].includes(row.status);

// The month's figures. Working days are weekdays from `from` to `to` that are not a holiday; today, and a day of
// approved leave, join them once the person has clocked in. A worked weekend or holiday adds time, not attendance. Pure.
function monthStats({ rows, from, to, today, holidays, leave = new Set(), now = new Date() }) {
  const days = rows.filter(attended), logged = new Set(days.map((row) => row.work_date));
  let expected = 0, present = 0;
  for (let day = moment(from); day.format(DATE) <= to; day.add(1, 'day')) {
    const date = day.format(DATE);
    if (day.isoWeekday() > 5 || holidays.has(date) || date > today || ((date === today || leave.has(date)) && !logged.has(date))) continue;
    expected += 1; if (logged.has(date)) present += 1;
  }
  // Between two sessions today is not finished, and would pull the average down.
  const finished = days.filter((row) => row.clock_out && !(row.sessions && row.work_date === today)), sum = (list) => list.reduce((total, row) => total + workedSeconds(row), 0);
  const open = days.find((row) => !row.clock_out && row.work_date === today), since = open && (open.sessions ? open.sessions.at(-1).from : open.clock_in);
  const marked = (mark) => days.filter((row) => row.punctuality === mark).length;
  return {
    expected_days: expected, logged_days: present, missed_days: expected - present, percent: expected ? Math.round(present / expected * 100) : null,
    worked_seconds: sum(days) + (since ? Math.max(0, Math.floor((now - new Date(since)) / 1000)) : 0), // with the session that is running
    average_seconds: finished.length ? Math.round(sum(finished) / finished.length) : null, days_worked: days.length,
    early: marked('early'), on_time: marked('on_time'), late: marked('late'),
    automatic_clock_outs: days.reduce((total, row) => total + (row.sessions || []).filter((each) => each.to && each.by === 'interval').length, 0),
  };
}

// `first` is the first day ever recorded, so a page knows how far back it can go.
async function monthRecord(userId, month) {
  const now = getWorkforceMoment(), today = now.format(DATE), start = `${month}-01`, end = moment(start).endOf('month').format(DATE);
  const organization_id = peekTenantContext()?.organizationId;
  const [rows, first, profile, holidays, requests, plan] = await Promise.all([
    Attendance.findAll({ where: { user_id: userId, work_date: { [Op.between]: [start, end] } }, order: [['work_date', 'DESC']] }),
    Attendance.findOne({ where: { user_id: userId }, attributes: ['work_date'], order: [['work_date', 'ASC']] }),
    organization_id ? HRProfile.findOne({ where: { organization_id, user_id: userId }, attributes: ['created_at', 'archived_at'] }) : null,
    Holiday.findAll({ where: { ...EVERYONE_OFF, date: { [Op.between]: [start, end] } }, attributes: ['date'] }),
    LeaveRequest.findAll({ where: { user_id: userId, status: 'approved', start_date: { [Op.lte]: end }, end_date: { [Op.gte]: start } }, attributes: ['start_date', 'end_date'] }),
    require('./attendanceType').planFor(today),
  ]);
  const leave = new Set();
  for (const row of requests) for (let day = moment(moment.max(moment(row.start_date), moment(start))); day.format(DATE) <= row.end_date && day.format(DATE) <= end; day.add(1, 'day')) leave.add(day.format(DATE));
  // Nobody missed a day before they joined or after they left.
  const joined = [first?.work_date, profile && getWorkforceMoment(profile.created_at).format(DATE)].filter(Boolean).sort()[0] || start;
  const left = profile?.archived_at ? getWorkforceMoment(profile.archived_at).format(DATE) : end;
  const interval = rows.some((row) => row.sessions) || (month === today.slice(0, 7) && plan.type === 'interval');
  return { month, today, first: first?.work_date || null, type: interval ? 'interval' : 'standard', rows, stats: monthStats({ rows, from: joined > start ? joined : start, to: left < end ? left : end, today, holidays: new Set(holidays.map((row) => row.date)), leave, now: now.toDate() }) };
}
module.exports = { isMonth, monthStats, monthRecord };
