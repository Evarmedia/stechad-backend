// The arrival mark beside an attendance status: early, on time or late, against the organization's start of the
// working day. It is set at clock-in, so a later change of the start time never rewrites history. Only a holiday that
// is added, moved or removed afterwards changes it (refreshMarks).
const { Op } = require("sequelize");
const moment = require("moment");
const sequelize = require("../config/database");
const hrModels = require("../services/hrModels");
const { recordAudit } = require("./audit");
const { getWorkforceMoment } = require("./attendanceScheduler");

const PUNCTUALITY = ["early", "on_time", "late"];
const EARLY_MINUTES = 15; // arriving more than this before the start is early
const WORKDAY_DEFAULTS = { WORK_START_TIME: "09:00", LATE_AFTER_MINUTES: 15 };
const START_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Why these settings can't be saved, or null. Settings that are not sent are left alone.
const workdayProblem = ({ WORK_START_TIME: start, LATE_AFTER_MINUTES: grace }) =>
  start !== undefined && (typeof start !== "string" || !START_TIME.test(start)) ? "Enter the work start time as HH:MM, for example 09:00"
    : grace !== undefined && (!Number.isInteger(grace) || grace < 0 || grace > 120) ? "Minutes allowed after the start time must be a whole number from 0 to 120" : null;

// A day off for the whole organization. Optional holidays and ones for a region are not: nobody recorded who has them off.
const EVERYONE_OFF = { region: null, type: { [Op.notIn]: ["Optional", "Regional"] } };
// The years keep out a mistyped one ("0027"), which no calendar page would ever show.
const isDate = (value) => typeof value === "string" && /^20\d\d-/.test(value) && moment(value, "YYYY-MM-DD", true).isValid();
// A clock-in shares the lock of its day; changing that day's holidays takes it alone. So a clock-in either sees the
// change, or is saved before the marks are worked out again. The days are locked in order, against deadlocks.
const lockDays = async (dates, transaction, shared = false) => {
  for (const date of [...new Set(dates)].sort()) await sequelize.query(`SELECT pg_advisory_xact_lock${shared ? "_shared" : ""}(hashtext(:day))`, { replacements: { day: `${sequelize.options.schema || "public"}:holidays:${date}` }, transaction });
};
// A request works in its own organization. Work for all of them (the platform's holidays) names each one.
const within = (organizationId) => organizationId ? { m: require("../models"), scope: { organization_id: organizationId } } : { m: hrModels, scope: {} };

async function workday(transaction, organizationId) {
  const { m, scope } = within(organizationId);
  const saved = Object.fromEntries((await m.Setting.findAll({ where: { ...scope, key: Object.keys(WORKDAY_DEFAULTS) }, transaction })).map((row) => [row.key, row.value]));
  return { start: saved.WORK_START_TIME || WORKDAY_DEFAULTS.WORK_START_TIME, lateAfterMinutes: Number(saved.LATE_AFTER_MINUTES ?? WORKDAY_DEFAULTS.LATE_AFTER_MINUTES) };
}

// `at` is a moment in the attendance time zone. Whole minutes, as the clock-in time is shown.
const punctualityAt = (at, { start, lateAfterMinutes }) => {
  const [hours, minutes] = start.split(":").map(Number), offset = at.hour() * 60 + at.minute() - (hours * 60 + minutes);
  return offset < -EARLY_MINUTES ? "early" : offset > lateAfterMinutes ? "late" : "on_time";
};

// Nobody is due at a set time on a weekend or holiday, so those days get no mark.
async function punctualityFor(at, transaction) {
  if (at.isoWeekday() > 5) return null;
  await lockDays([at.format("YYYY-MM-DD")], transaction, true);
  if (await hrModels.Holiday.findOne({ where: { ...EVERYONE_OFF, date: at.format("YYYY-MM-DD") }, transaction })) return null;
  return punctualityAt(at, await workday(transaction));
}

// Call after the holidays on these dates changed: marks go from days nobody was due, and days that are working days
// again get theirs from the clock-in time and today's start time.
async function refreshMarks(dates, { organizationId, actor, transaction }) {
  const { m, scope } = within(organizationId), work_date = [...new Set(dates)];
  await lockDays(work_date, transaction);
  const entries = await m.Attendance.findAll({ where: { ...scope, work_date, status: { [Op.ne]: "cancelled" } }, transaction, lock: transaction.LOCK.UPDATE });
  if (!entries.length) return;
  const off = new Set((await m.Holiday.findAll({ where: { ...scope, ...EVERYONE_OFF, date: work_date }, attributes: ["date"], transaction })).map((row) => row.date)), hours = await workday(transaction, organizationId);
  let changed = 0;
  for (const entry of entries) {
    const due = moment(entry.work_date).isoWeekday() <= 5 && !off.has(entry.work_date), mark = due ? entry.punctuality || punctualityAt(getWorkforceMoment(entry.clock_in), hours) : null;
    if (mark === entry.punctuality) continue;
    await entry.update({ punctuality: mark }, { transaction, audit: false }); changed++;
  }
  if (changed) await recordAudit({ organizationId, actor, action: "attendance.arrivals_refreshed", target_type: "Attendance", changes: { dates: work_date, entries: changed } }, transaction);
}

module.exports = { PUNCTUALITY, WORKDAY_DEFAULTS, EVERYONE_OFF, isDate, lockDays, workdayProblem, workday, punctualityAt, punctualityFor, refreshMarks };
