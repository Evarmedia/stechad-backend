// The arrival mark beside an attendance status: early, on time or late, against the organization's start of the
// working day. It is set once, at clock-in, so a later change of the start time never rewrites history.
const { Setting, Holiday } = require("../services/hrModels");

const PUNCTUALITY = ["early", "on_time", "late"];
const EARLY_MINUTES = 15; // arriving more than this before the start is early
const WORKDAY_DEFAULTS = { WORK_START_TIME: "09:00", LATE_AFTER_MINUTES: 15 };
const START_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Why these settings can't be saved, or null. Settings that are not sent are left alone.
const workdayProblem = ({ WORK_START_TIME: start, LATE_AFTER_MINUTES: grace }) =>
  start !== undefined && (typeof start !== "string" || !START_TIME.test(start)) ? "Enter the work start time as HH:MM, for example 09:00"
    : grace !== undefined && (!Number.isInteger(grace) || grace < 0 || grace > 120) ? "Minutes allowed after the start time must be a whole number from 0 to 120" : null;

async function workday(transaction) {
  const saved = Object.fromEntries((await Setting.findAll({ where: { key: Object.keys(WORKDAY_DEFAULTS) }, transaction })).map((row) => [row.key, row.value]));
  return { start: saved.WORK_START_TIME || WORKDAY_DEFAULTS.WORK_START_TIME, lateAfterMinutes: Number(saved.LATE_AFTER_MINUTES ?? WORKDAY_DEFAULTS.LATE_AFTER_MINUTES) };
}

// `at` is a moment in the attendance time zone. Whole minutes, as the clock-in time is shown.
const punctualityAt = (at, { start, lateAfterMinutes }) => {
  const [hours, minutes] = start.split(":").map(Number), offset = at.hour() * 60 + at.minute() - (hours * 60 + minutes);
  return offset < -EARLY_MINUTES ? "early" : offset > lateAfterMinutes ? "late" : "on_time";
};

// Nobody is due at a set time on a weekend or holiday, so those days get no mark.
async function punctualityFor(at, transaction) {
  if (at.isoWeekday() > 5 || await Holiday.findOne({ where: { date: at.format("YYYY-MM-DD") }, transaction })) return null;
  return punctualityAt(at, await workday(transaction));
}

module.exports = { PUNCTUALITY, WORKDAY_DEFAULTS, workdayProblem, workday, punctualityAt, punctualityFor };
