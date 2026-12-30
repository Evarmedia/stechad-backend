// Workforce actions a person takes for themselves, and approvals (Chunk 8a).
// Plain functions of (actor, input) so the HR routes and the Stechad Assistant run the same code.
// Callers check permissions first (route middleware, or the assistant's action list).
// Errors carry `status` (and `detail` when the route also sends `error`); anything else is unexpected.
const moment = require("moment");
const { Op } = require("sequelize");
const sequelize = require("../config/database");
const { User, Attendance, LeaveRequest, ExpenseClaim, Holiday, Kpi, KpiAppraisal, Invoice, Notification } = require("./hrModels");
const { getV4ReadSignedUrl } = require("../config/gcpStorage");
const { hasPermission } = require("../middleware/auth");
const { notOwnedBy } = require("../utils/approvalQueue");
const { notifyPermissionHolders } = require("../utils/workforceNotification");
const { getWorkforceMoment, isAttendanceDayClosed, reconcileUnclosedAttendance, isAfterAutoClockOut, autoClockOutDeadline } = require("../utils/attendanceScheduler");
const { workday, punctualityFor } = require("../utils/punctuality");
const { HRProfile } = require("../models");
const { isUUID, peekTenantContext } = require("./tenantContext");
const { recordAudit } = require("../utils/audit");
const { planFor } = require("./attendanceType");
const { isMonth, monthRecord } = require("./attendanceMonth");
const { WARN_MINUTES, workEnd, openSession, renewSession, closeSession, workedSeconds, addPoint, trail, map } = require("./intervalAttendance");
const { requirePersonalWorkforce } = require("../utils/personalWorkforce");
const { getKpiCriteria, getKpiPeriod, formatKpiAppraisal } = require("../utils/kpiUtil");
const { distanceInKilometers, reverseGeocode } = require("../utils/geoapify");

// What an expense claim must be before each decision, so a decided claim can't be decided again.
// How a status reads in a sentence. A claim sent without a receipt had no receipt to verify.
const statusText = (record, status) => status === "receipt_verified" && !record.receipt_object_name ? "verified" : status.replace("_", " ");
const EXPENSE_FROM = { approved: ["pending"], rejected: ["pending"], receipt_verified: ["approved"], paid: ["approved", "receipt_verified"] };
// The same for an invoice. An approved one can still be disputed, and a disputed one approved once it is settled.
// "accounts_approved" is a second approval that no longer exists; invoices that had it can still be marked paid.
const INVOICE_FROM = { approved: ["pending", "disputed"], disputed: ["pending", "approved"], paid: ["approved", "accounts_approved"] };

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const titleCase = (value = "") =>
  value
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

const formatTime = (value) =>
  value ? getWorkforceMoment(value).format("hh:mm A") : null;

const normalizeBrowserLocation = ({ latitude, longitude, accuracy }) => {
  if (latitude === undefined && longitude === undefined) return { value: null };
  if (latitude === undefined || longitude === undefined)
    return { error: "Latitude and longitude must be provided together" };
  const parsedLatitude = Number(latitude);
  const parsedLongitude = Number(longitude);
  const parsedAccuracy =
    accuracy === undefined || accuracy === null ? null : Number(accuracy);
  if (
    !Number.isFinite(parsedLatitude) ||
    parsedLatitude < -90 ||
    parsedLatitude > 90
  )
    return { error: "Latitude must be between -90 and 90" };
  if (
    !Number.isFinite(parsedLongitude) ||
    parsedLongitude < -180 ||
    parsedLongitude > 180
  )
    return { error: "Longitude must be between -180 and 180" };
  if (
    parsedAccuracy !== null &&
    (!Number.isFinite(parsedAccuracy) || parsedAccuracy < 0)
  )
    return { error: "Location accuracy must be a positive number" };
  return {
    value: {
      browser_latitude: parsedLatitude,
      browser_longitude: parsedLongitude,
      browser_location_accuracy: parsedAccuracy,
      browser_location_updated_at: new Date(),
    },
  };
};

const enrichBrowserLocation = async (user, normalizedLocation) => {
  if (!normalizedLocation) return null;
  const movedKilometers = distanceInKilometers(
    user.browser_latitude,
    user.browser_longitude,
    normalizedLocation.browser_latitude,
    normalizedLocation.browser_longitude,
  );
  const needsAddress = !user.browser_location_country || movedKilometers >= 1;
  if (!needsAddress) return normalizedLocation;

  Object.assign(normalizedLocation, {
    browser_location_address: null,
    browser_location_city: null,
    browser_location_state: null,
    browser_location_country: null,
    browser_location_country_code: null,
  });
  try {
    const address = await reverseGeocode(
      normalizedLocation.browser_latitude,
      normalizedLocation.browser_longitude,
    );
    if (address) Object.assign(normalizedLocation, address);
  } catch (error) {
    console.warn("Geoapify reverse geocoding failed:", error.message);
  }
  return normalizedLocation;
};

const formatWorkedDuration = (seconds) => {
  const workedMinutes = Math.floor(seconds / 60), hours = Math.floor(workedMinutes / 60), minutes = workedMinutes % 60;
  return { workedMinutes, workedDuration: hours ? `${hours}h ${minutes}m` : workedMinutes ? `${workedMinutes}m` : "Less than 1m" };
};

const formatAttendance = (entry) => {
  const isOpen = !entry.clock_out && !["absent", "cancelled"].includes(entry.status);
  return {
    clockOutSource: entry.clock_out_source,
    autoClockOutAt: entry.auto_clock_out_at,
    id: entry.attendance_id,
    date: entry.work_date,
    clockIn: formatTime(entry.clock_in),
    clockInAt: entry.clock_in ? new Date(entry.clock_in).toISOString() : null,
    clockOut: formatTime(entry.clock_out),
    clockOutAt: entry.clock_out ? new Date(entry.clock_out).toISOString() : null,
    workLog: entry.work_log || "",
    status: titleCase(entry.status),
    punctuality: entry.punctuality || null,
    isOpen,
    // Interval check-in days: the sessions, and what ends the open one if the person does nothing ("interval" or "day").
    sessions: entry.sessions ? entry.sessions.map(({ from, to, by }) => ({ from, to, by: to ? by : null })) : null,
    endsWith: isOpen && entry.sessions ? entry.sessions.at(-1).ends : null,
    workedSeconds: workedSeconds(entry), // finished sessions only
    location:
      entry.latitude && entry.longitude
        ? {
            latitude: Number(entry.latitude),
            longitude: Number(entry.longitude),
            accuracy: Number(entry.location_accuracy || 0),
          }
        : null,
    ...(entry.clock_in && entry.clock_out ? formatWorkedDuration(workedSeconds(entry)) : { workedMinutes: null, workedDuration: null }),
  };
};

const formatLeave = (request) => ({
  id: request.leave_request_id,
  type: request.leave_type,
  startDate: request.start_date,
  endDate: request.end_date,
  dates:
    request.start_date === request.end_date
      ? request.start_date
      : `${request.start_date} – ${request.end_date}`,
  reason: request.reason || "",
  status: titleCase(request.status),
  feedback: request.review_notes || "",
  createdAt: request.created_at,
});

const formatKpi = (kpi) => {
  const appraisals = (kpi.appraisals || []).map(formatKpiAppraisal);
  const currentPeriod = getKpiPeriod(kpi.review_cycle);
  return {
    id: kpi.kpi_id,
    title: kpi.title,
    description: kpi.description,
    review: kpi.review_cycle,
    criteria: getKpiCriteria(kpi),
    currentPeriod,
    currentAppraisal:
      appraisals.find(
        (appraisal) => appraisal.periodKey === currentPeriod.key,
      ) || null,
    appraisals,
    latestScore: appraisals[0]?.overallScore ?? null,
    status: titleCase(kpi.status),
  };
};

const notifyAdmins = async ({ title, message, action_url, metadata }) => {
  const permissionKey =
    metadata?.type === "leave"
      ? "approve_leave"
      : metadata?.type === "expense"
        ? "approve_expenses"
        : "approve_invoices";
  await notifyPermissionHolders({
    permissionKey,
    title,
    message,
    actionUrl: action_url,
    metadata,
  });
};

// What the clock on every page follows. `now` lets it count by the server's time.
const clockFor = async (userId) => {
  const plan = await planFor(), organization_id = peekTenantContext()?.organizationId, interval = plan.type === "interval";
  const profile = interval && await HRProfile.findOne({ where: { organization_id, user_id: userId }, attributes: ["interval_agreed_at"] });
  return { type: plan.type, intervalMinutes: plan.interval_minutes, workEnd: plan.work_end, warnMinutes: WARN_MINUTES, agreed: Boolean(profile?.interval_agreed_at), dayEnded: interval && !getWorkforceMoment().isBefore(workEnd(getWorkforceMoment(), plan)), now: new Date().toISOString() };
};

const getAttendanceData = async (userId) => {
  await reconcileUnclosedAttendance();
  const [entries, { today: date, rows, stats }, clock] = await Promise.all([
    Attendance.findAll({ where: { user_id: userId }, order: [["work_date", "DESC"]], limit: 60 }),
    monthRecord(userId, getWorkforceMoment().format("YYYY-MM")),
    clockFor(userId),
  ]);
  const today = entries.find((entry) => entry.work_date === date) || null;
  return {
    entries: entries.map(formatAttendance),
    summary: {
      currentStatus: today
        ? today.status === "cancelled" ? "Tracking cancelled" : today.status === "absent"
          ? "Absent"
          : today.clock_out
            ? "Clocked out"
            : "Clocked in"
        : "Not clocked in",
      attendanceRate: stats.percent ?? 0,
      daysLogged: stats.logged_days,
      completedDays: rows.filter((entry) => entry.clock_out).length,
      absentDays: rows.filter((entry) => entry.status === "absent").length,
      expectedDays: stats.expected_days,
      today: today ? formatAttendance(today) : null,
      clock,
    },
  };
};

const getLeaveBalance = async (user) => {
  const yearStart = moment().startOf("year").format("YYYY-MM-DD");
  const yearEnd = moment().endOf("year").format("YYYY-MM-DD");
  const approved = await LeaveRequest.findAll({
    where: {
      user_id: user.user_id,
      status: "approved",
      start_date: { [Op.between]: [yearStart, yearEnd] },
    },
  });
  const used = approved.reduce(
    (total, request) =>
      total +
      moment(request.end_date).diff(moment(request.start_date), "days") +
      1,
    0,
  );
  const allowance = Number(user.leave_allowance_days || 20);
  return { allowance, used, remaining: Math.max(0, allowance - used) };
};

const attendance = (actor) => getAttendanceData(actor.user_id);

// One calendar month for the Attendance page: its records, holidays and leave, with what is still to come, and
// `first`, the first day ever recorded, so the page knows how far back it can go.
async function attendanceMonth(actor, month) {
  if (!isMonth(month)) throw fail(400, "Give the month as YYYY-MM");
  const { summary } = await getAttendanceData(actor.user_id);
  const start = `${month}-01`, end = moment(start).endOf("month").format("YYYY-MM-DD"), today = getWorkforceMoment().format("YYYY-MM-DD");
  const mine = { user_id: actor.user_id };
  const [{ rows, first, type, stats }, holidays, leave, hours] = await Promise.all([
    monthRecord(actor.user_id, month),
    Holiday.findAll({ where: { [Op.or]: [{ date: { [Op.between]: [start, end] } }, { date: { [Op.gte]: today } }] }, order: [["date", "ASC"]] }),
    LeaveRequest.findAll({ where: { ...mine, status: { [Op.in]: ["pending", "approved"] }, [Op.or]: [{ start_date: { [Op.lte]: end }, end_date: { [Op.gte]: start } }, { end_date: { [Op.gte]: today } }] }, order: [["start_date", "ASC"]] }),
    workday(),
  ]);
  return { month, today, first, type, stats, summary, entries: rows.map(formatAttendance), holidays, leave: leave.map(formatLeave), workday: hours };
}

// Browser location is used only when the person shares it (same rules as before); `input` may carry latitude, longitude, accuracy.
const locationFor = async (actor, input) => {
  const snapshot = await User.findByPk(actor.user_id);
  const normalized = snapshot.location_sharing_enabled && snapshot.location_permission_status === "granted" ? normalizeBrowserLocation(input) : { value: null };
  if (normalized.error) throw fail(400, normalized.error);
  return { snapshot, normalized, enriched: normalized.value ? await enrichBrowserLocation(snapshot, normalized.value) : null };
};
const lockedUser = (actor, transaction) => User.findByPk(actor.user_id, { transaction, lock: { level: transaction.LOCK.UPDATE, of: User } });
const shares = (user) => user.location_sharing_enabled && user.location_permission_status === "granted";
const consents = (user, snapshot) => shares(user) && user.location_consent_version === snapshot.location_consent_version;

const dayOf = (user, now, transaction) => Attendance.findOne({ where: { user_id: user.user_id, work_date: now.format("YYYY-MM-DD") }, transaction, lock: transaction.LOCK.UPDATE });

// ---- Interval check-in (docs/attendance.md) ----
// Under it nobody clocks in without a location. A device that is allowed to look but finds nothing is fine; a refused
// one (`location_denied`, which only the browser knows) is not.
const requireLocation = (user, input, why = "clock in") => { if (!shares(user) || input.location_denied === true) throw fail(409, `Turn on location to ${why}`, { code: "LOCATION_REQUIRED" }); };

// Clocks in, or back in: another session of the same day, whose time continues.
async function startSession(actor, input, plan) {
  const { snapshot, normalized, enriched } = await locationFor(actor, input);
  const entry = await sequelize.transaction(async (transaction) => {
    const user = await lockedUser(actor, transaction), now = getWorkforceMoment();
    requirePersonalWorkforce(user);
    const ends = workEnd(now, plan);
    if (!now.isBefore(ends)) throw fail(409, `Work ended at ${ends.format("h:mm A")}. You can clock in again tomorrow.`, { code: "DAY_ENDED" });
    const row = await dayOf(user, now, transaction);
    if (row && !row.clock_out) throw fail(409, row.status === "cancelled" ? "Today's attendance was cancelled" : "You're already clocked in", { code: "ALREADY_CLOCKED_IN" });
    if (row && !row.sessions) throw fail(409, "Attendance has already been started for today");
    requireLocation(user, input);
    const profile = await HRProfile.findOne({ where: { organization_id: peekTenantContext().organizationId, user_id: user.user_id }, transaction });
    if (!profile.interval_agreed_at) {
      if (input.agreed !== true) throw fail(409, "Read how Interval check-in works and agree to it before you clock in", { code: "AGREEMENT_REQUIRED" });
      await profile.update({ interval_agreed_at: now.toDate() }, { transaction, audit: false });
      await recordAudit({ actor, action: "attendance.interval_agreed", target_type: "HRProfile", target_id: profile.hr_profile_id }, transaction);
    }
    const values = openSession(row, now, plan), position = consents(user, snapshot) ? normalized.value : null;
    const saved = row ? await row.update(values, { transaction }) : await Attendance.create({ user_id: user.user_id, work_date: now.format("YYYY-MM-DD"), clock_in: now.toDate(), punctuality: await punctualityFor(now, transaction), ...values }, { transaction });
    await addPoint(saved, "clock_in", now.toDate(), position, transaction);
    if (position && enriched) await user.update(enriched, { transaction });
    return saved;
  });
  return formatAttendance(entry);
}

// "I'm still working": a new interval from now, offered in the last minutes of the running one.
async function stillWorking(actor, input = {}) {
  await reconcileUnclosedAttendance();
  const plan = await planFor(), { snapshot, normalized, enriched } = await locationFor(actor, input);
  const entry = await sequelize.transaction(async (transaction) => {
    const user = await lockedUser(actor, transaction), now = getWorkforceMoment();
    requirePersonalWorkforce(user);
    const row = await dayOf(user, now, transaction), left = row?.auto_clock_out_at && (new Date(row.auto_clock_out_at) - now) / 60_000;
    if (!row?.sessions || row.clock_out || row.status === "cancelled" || left <= 0) throw fail(409, "You're no longer clocked in. Clock back in to continue.", { code: "CLOCKED_OUT" });
    if (row.sessions.at(-1).ends === "day" || left > WARN_MINUTES + 0.5) throw fail(409, `You can do this in the last ${WARN_MINUTES} minutes of your interval`, { code: "TOO_EARLY" }); // half a minute for clocks that differ
    requireLocation(user, input, "stay clocked in");
    const position = consents(user, snapshot) ? normalized.value : null;
    await row.update(renewSession(row, now, plan), { transaction, audit: false });
    await addPoint(row, "still", now.toDate(), position, transaction);
    if (position && enriched) await user.update(enriched, { transaction });
    return row;
  });
  return formatAttendance(entry);
}

// Clocks the person out, with the day's summary. When the interval has just ended by itself, only the summary is kept.
async function endSession(row, work_log, user, position, transaction) {
  const now = new Date();
  if (row.clock_out) return row.update({ work_log }, { transaction });
  const late = new Date(row.auto_clock_out_at) <= now;
  await row.update({ ...closeSession(row, late ? null : now), work_log }, { transaction });
  if (!late && shares(user)) await addPoint(row, "clock_out", now, position, transaction);
  return row;
}

// The trail and map of one of a person's days: their own, or as an admin sees it. Callers check who may ask.
const dayRow = async (userId, attendanceId) => {
  const row = isUUID(attendanceId) && await Attendance.findOne({ where: { attendance_id: attendanceId, user_id: userId } });
  if (!row) throw fail(404, "Attendance record not found");
  return row;
};
const attendanceTrail = async (userId, attendanceId) => trail(await dayRow(userId, attendanceId));
async function attendanceMap(userId, attendanceId) {
  const row = await dayRow(userId, attendanceId);
  const image = await map(row).catch((error) => { console.warn("Drawing an attendance map failed:", error.message); throw fail(502, "The map couldn't be loaded. Try again."); });
  if (!image) throw fail(404, "There is no map for this day");
  return image;
}

async function clockIn(actor, input = {}) {
  await reconcileUnclosedAttendance();
  const plan = await planFor();
  if (plan.type === "interval") return startSession(actor, input, plan);
  const { snapshot, normalized, enriched } = await locationFor(actor, input);
  try {
    const entry = await sequelize.transaction(async (transaction) => {
      const user = await lockedUser(actor, transaction);
      requirePersonalWorkforce(user);
      const now = getWorkforceMoment();
      if (isAttendanceDayClosed(now)) throw fail(409, "The attendance day has closed");
      if (user.auto_clock_out_enabled && isAfterAutoClockOut(now)) throw fail(409, "Disable automatic clock-out in Settings before clocking in after 5 PM");
      if (await Attendance.findOne({ where: { user_id: user.user_id, work_date: now.format("YYYY-MM-DD") }, transaction })) throw fail(409, "Attendance has already been started for today");
      const consent = consents(user, snapshot);
      const row = await Attendance.create({ user_id: user.user_id, work_date: now.format("YYYY-MM-DD"), clock_in: now.toDate(), status: "present", punctuality: await punctualityFor(now, transaction), auto_clock_out_at: user.auto_clock_out_enabled ? autoClockOutDeadline(now) : null,
        latitude: consent ? normalized.value?.browser_latitude ?? null : null, longitude: consent ? normalized.value?.browser_longitude ?? null : null, location_accuracy: consent ? normalized.value?.browser_location_accuracy ?? null : null }, { transaction });
      if (consent && enriched) await user.update(enriched, { transaction });
      return row;
    });
    return formatAttendance(entry);
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError") throw fail(409, error.message);
    throw error;
  }
}

async function clockOut(actor, input = {}) {
  await reconcileUnclosedAttendance();
  if (typeof input.work_log !== "string" || !input.work_log.trim()) throw fail(400, "A daily work summary is required before clocking out");
  const { snapshot, normalized, enriched } = await locationFor(actor, input);
  const entry = await sequelize.transaction(async (transaction) => {
    const user = await lockedUser(actor, transaction);
    requirePersonalWorkforce(user);
    const row = await dayOf(user, getWorkforceMoment(), transaction);
    if (!row) throw fail(404, "Clock in before attempting to clock out");
    const consent = consents(user, snapshot);
    if (row.sessions && !["absent", "cancelled"].includes(row.status)) {
      await endSession(row, input.work_log.trim(), user, consent ? normalized.value : null, transaction);
      if (consent && enriched) await user.update(enriched, { transaction });
      return row;
    }
    if (row.clock_out || ["absent", "cancelled"].includes(row.status)) throw fail(409, "This attendance session has already closed");
    const deadlinePassed = row.auto_clock_out_at && new Date(row.auto_clock_out_at) <= new Date();
    await row.update({ clock_out: deadlinePassed ? row.auto_clock_out_at : new Date(), clock_out_source: deadlinePassed ? "automatic" : "manual", status: "completed", work_log: input.work_log.trim(),
      latitude: consent ? normalized.value?.browser_latitude ?? row.latitude : null, longitude: consent ? normalized.value?.browser_longitude ?? row.longitude : null, location_accuracy: consent ? normalized.value?.browser_location_accuracy ?? row.location_accuracy : null }, { transaction });
    if (consent && enriched) await user.update(enriched, { transaction });
    return row;
  });
  return formatAttendance(entry);
}

async function leave(actor) {
  const requests = await LeaveRequest.findAll({ where: { user_id: actor.user_id }, order: [["created_at", "DESC"]] });
  return { requests: requests.map(formatLeave), balance: await getLeaveBalance(actor) };
}

async function requestLeave(actor, input = {}) {
  const { type, leave_type, start_date, end_date, dates, reason } = input;
  const startDate = start_date || dates;
  const endDate = end_date || startDate;
  const leaveType = leave_type || type;
  if (!leaveType || !startDate || !endDate) throw fail(400, "Leave type, start date, and end date are required");
  if (!moment(startDate, "YYYY-MM-DD", true).isValid() || !moment(endDate, "YYYY-MM-DD", true).isValid()) throw fail(400, "Leave dates must use YYYY-MM-DD format");
  if (moment(endDate).isBefore(moment(startDate))) throw fail(400, "End date cannot be before start date");
  const request = await LeaveRequest.create({ user_id: actor.user_id, leave_type: leaveType, start_date: startDate, end_date: endDate, reason: reason || null });
  const requesterName = `${actor.first_name || ""} ${actor.last_name || ""}`.trim() || actor.email;
  await notifyAdmins({ title: "New leave request", message: `${requesterName} submitted a ${leaveType} request.`, action_url: "/approvals", metadata: { type: "leave", id: request.leave_request_id } });
  return formatLeave(request);
}

async function kpis(actor) {
  const rows = await Kpi.findAll({ where: { assigned_to_user_id: actor.user_id }, include: [{ model: KpiAppraisal, as: "appraisals", separate: true, order: [["created_at", "DESC"]] }], order: [["created_at", "DESC"]] });
  return rows.map(formatKpi);
}

const holidays = ({ all = false } = {}) => Holiday.findAll({ where: all ? {} : { date: { [Op.gte]: moment().format("YYYY-MM-DD") } }, order: [["date", "ASC"]] });

const ownerName = (person) => `${person?.first_name || ""} ${person?.last_name || ""}`.trim() || person?.email;

const invoiceItem = (row, actions) => ({ id: row.invoice_id, type: "invoice", owner: ownerName(row.submitter), item: `${row.invoice_number}: ${row.currency} ${Number(row.amount).toFixed(2)}`, title: row.invoice_number, amount: Number(row.amount), currency: row.currency, status: titleCase(row.status), actions, description: row.notes || null });

// Requests waiting for this person's decision, by the approval permissions they hold; never their own.
// `item` is the request in one line; title with its dates or amount is the same in parts, for pages that format them.
async function approvalQueue(actor) {
  const [canLeave, canExpenses, canVerifyReceipts, canInvoices] = await Promise.all(["approve_leave", "approve_expenses", "verify_receipts", "approve_invoices"].map((key) => hasPermission(actor, key)));
  const person = { model: User, paranoid: false, attributes: ["first_name", "last_name", "email"] };
  const queries = [];
  if (canLeave) queries.push(LeaveRequest.findAll({ where: { status: "pending", ...notOwnedBy("user_id", actor.user_id) }, include: [{ ...person, as: "requester" }], order: [["created_at", "ASC"]] })
    .then((rows) => rows.map((row) => ({ id: row.leave_request_id, type: "leave", owner: ownerName(row.requester), item: `${row.leave_type}: ${row.start_date} – ${row.end_date}`, title: row.leave_type, start_date: row.start_date, end_date: row.end_date, status: titleCase(row.status), actions: ["approved", "rejected"], description: row.reason || null }))));
  if (canExpenses || canVerifyReceipts) queries.push(ExpenseClaim.findAll({ where: { status: { [Op.in]: canExpenses && canVerifyReceipts ? ["pending", "approved"] : canExpenses ? ["pending"] : ["approved"] }, ...notOwnedBy("user_id", actor.user_id) }, include: [{ ...person, as: "claimant" }], order: [["created_at", "ASC"]] })
    .then((rows) => Promise.all(rows.map(async (row) => {
      let receiptUrl = null;
      if (row.receipt_object_name) {
        try { receiptUrl = await getV4ReadSignedUrl(row.receipt_object_name, 3600); } catch (error) { console.error("Failed to sign expense receipt URL:", error.message); }
      }
      return { id: row.expense_claim_id, type: "expense", owner: ownerName(row.claimant), item: `${row.category}: ${row.currency} ${Number(row.amount).toFixed(2)}`, title: row.category, amount: Number(row.amount), currency: row.currency, status: titleCase(row.status), actions: row.status === "approved" ? ["receipt_verified"] : ["approved", "rejected"], receipt_url: receiptUrl, description: row.description || null, receipt_name: row.receipt_original_name || null };
    }))));
  if (canInvoices) queries.push(Invoice.findAll({ where: { status: { [Op.in]: ["pending", "approved"] }, ...notOwnedBy("submitted_by", actor.user_id) }, include: [{ ...person, as: "submitter" }], order: [["created_at", "ASC"]] })
    .then((rows) => rows.map((row) => invoiceItem(row, row.status === "approved" ? ["paid", "disputed"] : ["approved", "disputed"]))));
  return (await Promise.all(queries)).flat();
}

// Disputed invoices, newest dispute first, to approve once they are settled. Apart from the queue: many never need another decision.
async function disputedInvoices(actor) {
  const person = { model: User, paranoid: false, attributes: ["first_name", "last_name", "email"] };
  const rows = await Invoice.findAll({ where: { status: "disputed", ...notOwnedBy("submitted_by", actor.user_id) }, include: [{ ...person, as: "submitter" }, { ...person, as: "reviewer" }], order: [["reviewed_at", "DESC NULLS LAST"]] });
  return rows.map((row) => ({ ...invoiceItem(row, ["approved"]), feedback: row.review_notes || null, reviewed_by: ownerName(row.reviewer) || null, reviewed_at: row.reviewed_at }));
}

async function reviewApproval(actor, type, requestId, { action, notes = "" } = {}) {
  const models = { leave: LeaveRequest, expense: ExpenseClaim, invoice: Invoice };
  const idFields = { leave: "leave_request_id", expense: "expense_claim_id", invoice: "invoice_id" };
  const allowedActions = { leave: ["approved", "rejected"], expense: ["approved", "rejected", "receipt_verified", "paid"], invoice: ["approved", "disputed", "paid"] };
  if (!models[type] || !allowedActions[type].includes(action)) throw fail(400, "Invalid approval type or action");
  const record = await models[type].findOne({ where: { [idFields[type]]: requestId } });
  if (!record) throw fail(404, "Approval request not found");
  if ((type === "invoice" ? record.submitted_by : record.user_id) === actor.user_id) throw fail(403, "Someone else must review your own request");
  if (type === "leave" && record.status !== "pending") throw fail(409, `This leave request has already been ${record.status}`); // e.g. an old assistant card after someone else decided
  if (type === "expense" && !EXPENSE_FROM[action].includes(record.status)) throw fail(409, record.status === "pending" ? "An expense claim must be approved first" : `This expense claim is already ${statusText(record, record.status)}`);
  if (type === "invoice" && !INVOICE_FROM[action].includes(record.status)) throw fail(409, record.status === "pending" ? "An invoice must be approved first" : `This invoice is already ${record.status.replace("_", " ")}`);
  const updates = { status: action };
  if (["approved", "rejected", "disputed"].includes(action)) Object.assign(updates, { reviewed_by: actor.user_id, reviewed_at: new Date(), review_notes: notes || null });
  if (type === "expense" && action === "receipt_verified") Object.assign(updates, { accounts_verified_by: actor.user_id, accounts_verified_at: new Date() });
  await sequelize.transaction(async (transaction) => {
    // Someone else may have decided since the read above: the row lock lets one decision through.
    const current = await models[type].findOne({ where: { [idFields[type]]: requestId }, transaction, lock: transaction.LOCK.UPDATE });
    if (current?.status !== record.status) throw fail(409, "Someone else has just updated this request. Reload to see the latest.");
    await record.update(updates, { transaction });
  });
  if (type === "expense" && action === "approved") {
    await notifyPermissionHolders({ permissionKey: "verify_receipts", title: `Expense approved for ${record.receipt_object_name ? "receipt" : "claim"} verification`, message: `Expense claim ${record.expense_claim_id} is ready for accounts verification.`, actionUrl: "/approvals", metadata: { type, id: requestId, action } });
  }
  await Notification.create({
    user_id: type === "invoice" ? record.submitted_by : record.user_id,
    title: `${type.charAt(0).toUpperCase() + type.slice(1)} update`,
    message: `Your ${type} request is now ${statusText(record, action)}.${notes ? ` ${notes}` : ""}`,
    type: ["approved", "receipt_verified", "paid"].includes(action) ? "success" : "warning",
    action_url: type === "leave" ? "/dashboard/staff/leave" : type === "expense" ? "/dashboard/staff/expenses" : "/dashboard/staff/invoices",
    metadata: { type, id: requestId, action },
  });
  return record;
}

module.exports = {
  attendance, attendanceMonth, attendanceTrail, attendanceMap, clockIn, stillWorking, clockOut, leave, requestLeave, kpis, holidays, approvalQueue, disputedInvoices, reviewApproval,
  // helpers the staff controller still uses
  titleCase, formatAttendance, normalizeBrowserLocation, enrichBrowserLocation, formatLeave, formatKpi, notifyAdmins, getAttendanceData, getLeaveBalance,
};
