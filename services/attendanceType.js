// How an organization records attendance: Standard (one clock-in and one clock-out a day) or Interval check-in
// (docs/attendance.md). Kept in the ATTENDANCE_PLAN setting with the change that is still to come: a change always
// starts the next day, so nobody's day is recorded in two ways.
const moment = require('moment');
const { Setting, User } = require('./hrModels');
const models = require('../models');
const sequelize = require('../config/database');
const { peekTenantContext } = require('./tenantContext');
const { getWorkforceMoment } = require('../utils/attendanceScheduler');
const { workday } = require('../utils/punctuality');
const { recordAudit } = require('../utils/audit');
const { ROLE_INCLUDE, personalFeaturePath } = require('../utils/roleUtils');
const { isSuperAdmin } = require('../utils/personalWorkforce');

const KEY = 'ATTENDANCE_PLAN';
const STANDARD = Object.freeze({ type: 'standard', interval_minutes: 180, work_end: '17:00' });
const NAMES = { standard: 'Standard', interval: 'Interval check-in' };
const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
const today = (offset = 0) => getWorkforceMoment().add(offset, 'days').format('YYYY-MM-DD');

const planOf = ({ type, interval_minutes, work_end } = STANDARD) => ({ type, interval_minutes, work_end });
// The plan on a date, from what is saved. Pure.
const planOn = (saved, date) => planOf(saved?.next && date >= saved.next.from ? saved.next : saved || STANDARD);
const same = (a, b) => a.type === b.type && (a.type === 'standard' || (a.interval_minutes === b.interval_minutes && a.work_end === b.work_end));
const intervalText = (minutes) => minutes === 60 ? '1 hour' : `${minutes / 60} hours`;

// Organizations only: the single-organization test mode stays Standard.
async function saved(options = {}) {
  if (!peekTenantContext()) return null;
  const row = await Setting.findOne({ where: { key: KEY }, ...options });
  return row ? JSON.parse(row.value) : null;
}
const planFor = async (date = today(), transaction) => planOn(await saved({ transaction }), date);

function problem({ type, interval_minutes, work_end }) {
  if (!NAMES[type]) return 'Choose Standard or Interval check-in';
  if (type === 'standard') return null;
  if (!Number.isInteger(interval_minutes) || interval_minutes < 60 || interval_minutes > 480 || interval_minutes % 30) return 'Choose an interval from 1 to 8 hours, in half-hour steps';
  return typeof work_end !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(work_end) ? 'Enter when work ends as HH:MM, for example 17:00' : null;
}
// Why the working day can't start at this time, or null: Interval check-in, now or tomorrow, would end before it starts.
async function startProblem(start) {
  const now = await saved();
  return [now, now?.next].some((plan) => plan?.type === 'interval' && plan.work_end <= start) ? 'Work must start before the time it ends under Interval check-in' : null;
}

const view = (now) => ({ today: today(), current: planOn(now, today()), next: now?.next && now.next.from > today() ? { ...planOf(now.next), from: now.next.from } : null });
const read = async () => view(await saved());

// Everyone who clocks in hears about a change, or that it was called off.
async function tellEveryone(title, message, transaction) {
  const { organizationId } = peekTenantContext();
  const people = (await User.findAll({ where: { is_active: true }, attributes: ['user_id', 'role_id'], include: [ROLE_INCLUDE], transaction })).filter((user) => !isSuperAdmin(user) && user.role?.role_key !== 'talent');
  await models.Notification.bulkCreate(people.map((user) => ({ organization_id: organizationId, user_id: user.user_id, title, message, type: 'info', action_url: personalFeaturePath(user, 'attendance'), metadata: { type: 'attendance_type' } })), { transaction });
}

async function change(actor, wanted) {
  return sequelize.transaction(async (transaction) => {
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `${KEY}:${peekTenantContext().organizationId}` }, transaction });
    const before = await saved({ transaction }), current = planOn(before, today()), upcoming = planOn(before, today(1));
    const plan = wanted ? { ...current, ...planOf(wanted) } : current;
    if (plan.type === 'standard') Object.assign(plan, { interval_minutes: current.interval_minutes, work_end: current.work_end }); // kept for the next time it is chosen
    if (same(plan, upcoming)) return view(before);
    if (plan.type === 'interval' && plan.work_end <= (await workday(transaction)).start) throw fail('Work must end after it starts');
    const from = today(1), calledOff = same(plan, current), next = calledOff ? null : { ...plan, from };
    const after = { ...current, next };
    await Setting.upsert({ key: KEY, value: JSON.stringify(after), type: 'json' }, { transaction });
    await recordAudit({ actor, action: calledOff ? 'attendance.type_change_cancelled' : 'attendance.type_changed', target_type: 'Setting', target_id: KEY, changes: { from: upcoming, to: { ...plan, from } } }, transaction);
    if (calledOff) await tellEveryone('Attendance stays as it is', `The change planned for tomorrow was called off. ${NAMES[current.type]} still applies.`, transaction);
    else await tellEveryone(`${NAMES[plan.type]} starts tomorrow`, plan.type === 'interval'
      ? `From tomorrow you check in every ${intervalText(plan.interval_minutes)} until work ends at ${moment(plan.work_end, 'HH:mm').format('h:mm A')}, and your location is recorded while you are clocked in and the app is open. You'll see the details, and agree, when you first clock in.`
      : 'From tomorrow you clock in once and clock out once a day. Location trails are no longer recorded.', transaction);
    return view(after);
  });
}
const set = async (actor, body = {}) => { const why = problem(body); if (why) throw fail(why); return change(actor, body); };
const cancel = (actor) => change(actor, null);

module.exports = { KEY, STANDARD, planOn, planFor, problem, startProblem, intervalText, read, set, cancel };
