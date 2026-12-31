// Figures the admin, manager and talent dashboards share.
const { Op } = require('sequelize');
const { Application, Interview } = require('./hrModels');
const { getWorkforceMoment } = require('../utils/attendanceScheduler');

// Recruitment and projects can be outside the plan. The rest of the dashboard still loads without them.
const ifInPlan = (query, otherwise = null) => query.catch((error) => {
  if (error.code === 'FEATURE_NOT_ENTITLED') return otherwise;
  throw error;
});

const starts = (at, unit) => getWorkforceMoment(at).startOf(unit === 'week' ? 'isoWeek' : unit);
// How many of `dates` fall in each of the last `length` weeks or months, this one included, in Lagos time.
function perPeriod(dates, unit, length) {
  const periods = Array.from({ length }, (_, index) => ({ from: starts(undefined, unit).subtract(length - 1 - index, unit).format('YYYY-MM-DD'), count: 0 }));
  for (const date of dates) { const start = starts(date, unit).format('YYYY-MM-DD'), row = periods.find(({ from }) => from === start); if (row) row.count += 1; }
  return periods;
}

// Where these applications stand, and how many came in over time.
async function applicationFigures(where, unit, length) {
  const [byStatus, sent] = await Promise.all([
    Application.count({ where, group: ['status'] }),
    Application.findAll({ where: { ...where, created_at: { [Op.gte]: starts(undefined, unit).subtract(length - 1, unit).toDate() } }, attributes: ['created_at'], raw: true }),
  ]);
  const of = (...statuses) => byStatus.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + Number(row.count), 0);
  return { stages: { pending: of('pending'), in_progress: of('reviewed', 'shortlisted'), accepted: of('accepted'), rejected: of('rejected') }, over_time: perPeriod(sent.map((row) => row.created_at), unit, length) };
}

// The soonest first. One that started within the hour stays, so its link is still there for people who join late.
async function upcomingInterviews(who) {
  const where = { ...who, status: ['scheduled', 'rescheduled'], date_time: { [Op.gte]: new Date(Date.now() - 36e5) } };
  const [count, rows] = await Promise.all([Interview.count({ where }), Interview.findAll({ where, order: [['date_time', 'ASC']], limit: 4 })]);
  return { count, next: rows.map((row) => ({ id: row.interviews_id, candidate: row.candidate_name, job_title: row.job_title, at: row.date_time, duration: row.duration, link: row.zoom_link })) };
}

const day = (value) => getWorkforceMoment(value).format('YYYY-MM-DD');
// Projects still running, the nearest deadline first; those without one come last.
function runningProjects(projects) {
  const today = day(), rows = projects.filter((row) => ['planning', 'in_progress', 'on_hold'].includes(row.status))
    .map((row) => ({ id: row.projects_id, title: row.title, status: row.status, progress: row.progress || 0, deadline: row.deadline ? day(row.deadline) : null, overdue: Boolean(row.deadline) && day(row.deadline) < today }))
    .sort((x, y) => (x.deadline || '9').localeCompare(y.deadline || '9'));
  return { active: rows.length, overdue: rows.filter((row) => row.overdue).length, completed: projects.filter((row) => row.status === 'completed').length, list: rows.slice(0, 5) };
}

module.exports = { ifInPlan, perPeriod, applicationFigures, upcomingInterviews, runningProjects };
