const moment = require("moment");
const { Op } = require("sequelize");
const { Attendance, User, Organization, OrganizationMembership, HRProfile, Role } = require("../models");
const { peekTenantContext, revalidateTenantContext } = require("../services/tenantContext");
const sequelize = require("../config/database");
const { recordAudit } = require("./audit");
const getUtcOffsetMinutes = () => {
  const configured = process.env.ATTENDANCE_UTC_OFFSET_MINUTES === undefined ? NaN : Number(process.env.ATTENDANCE_UTC_OFFSET_MINUTES);
  return Number.isFinite(configured) ? configured : 60;
};
const getWorkforceMoment = (value) => moment(value).utcOffset(getUtcOffsetMinutes());
const autoClockOutDeadline = (value) => getWorkforceMoment(value).startOf("day").hour(17).toDate();
const isAfterAutoClockOut = (value) => getWorkforceMoment(value).valueOf() >= autoClockOutDeadline(value).valueOf();
const isAttendanceDayClosed = (value) => {
  const now = getWorkforceMoment(value);
  return now.hour() === 23 && now.minute() >= 59;
};
// Request ticks use the validated selected organization. Timer ticks enumerate
// active organizations explicitly; they never borrow an employee's authority.
async function jobOrganizations() {
  const context = peekTenantContext();
  if (context) await revalidateTenantContext(context);
  const activeProducts = process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? await require('../models').OrganizationProduct.findAll({ where: { product_key: 'hr', status: 'active' }, attributes: ['organization_id'] }) : null;
  return Organization.findAll({ where: { status: "active", ...(activeProducts ? { organization_id: { [Op.in]: activeProducts.map((p) => p.organization_id) } } : {}), ...(context ? { organization_id: context.organizationId } : {}) } });
}
async function lockJobMember(organizationId, userId, transaction) {
  const organization = await Organization.findOne({ where: { organization_id: organizationId, status: "active" }, transaction, lock: transaction.LOCK.SHARE });
  if (!organization) return null;
  const membership = await OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: userId, status: "active" }, transaction, lock: transaction.LOCK.UPDATE });
  if (!membership) return null;
  if (process.env.PRODUCT_ACCESS_ENFORCED === 'true') {
    try { const access = await require('../services/productAccess').requireHRAccess({ userId, organizationId, membershipId: membership.membership_id, transaction }); return { user_id: userId, role: access.role }; }
    catch (error) { if (error.status === 403 && ['MEMBERSHIP_UNAVAILABLE','PRODUCT_ACTIVATION_REQUIRED','PRODUCT_ASSIGNMENT_REQUIRED','PRODUCT_ROLE_UNAVAILABLE','PRODUCT_PROFILE_UNAVAILABLE','SUBSCRIPTION_REQUIRED','SUBSCRIPTION_UNAVAILABLE'].includes(error.code)) return null; throw error; }
  }
  const profile = await HRProfile.findOne({ where: { organization_id: organizationId, user_id: userId, membership_id: membership.membership_id, archived_at: null }, transaction, lock: transaction.LOCK.UPDATE });
  if (!profile) return null;
  const user = await User.unscoped().findOne({ where: { user_id: userId, is_active: true }, transaction, lock: transaction.LOCK.SHARE });
  if (!user) return null;
  const role = await Role.findOne({ where: { organization_id: organizationId, role_id: profile.role_id }, transaction });
  return role ? { user_id: userId, role } : null;
}
async function reconcileTenantAttendance(value) {
  const { closeSession, purge, tellClosed } = require("../services/intervalAttendance"), { personalFeaturePath } = require("./roleUtils"), { tracksAttendance } = require("./personalWorkforce");
  let absent = 0;
  await purge().catch((error) => console.error("Deleting old attendance locations failed:", error.message));
  for (const organization of await jobOrganizations()) {
    const organizationId = organization.organization_id;
    const now = getWorkforceMoment(value);
    const closedThrough = now.clone().subtract(isAttendanceDayClosed(now) ? 0 : 1, "day").format("YYYY-MM-DD");
    const eligible = { organization_id: organizationId, clock_out: null, status: { [Op.notIn]: ["absent", "cancelled"] }, [Op.or]: [{ auto_clock_out_at: { [Op.lte]: now.toDate() } }, { work_date: { [Op.lte]: closedThrough } }] };
    const candidates = await Attendance.findAll({ where: eligible, attributes: ["user_id"], group: ["user_id"], raw: true });
    for (const { user_id } of candidates) {
      absent += await sequelize.transaction(async (transaction) => {
        const member = await lockJobMember(organizationId, user_id, transaction);
        if (!member) return 0;
        const excluded = member.role.role_key === "super_admin";
        const entries = await Attendance.findAll({ where: excluded ? { organization_id: organizationId, user_id, clock_out: null } : { ...eligible, user_id }, transaction, lock: transaction.LOCK.UPDATE });
        let count = 0;
        for (const entry of entries) {
          let values, action;
          if (excluded) {
            values = { auto_clock_out_at: null, ...(!["absent", "cancelled"].includes(entry.status) ? { status: "cancelled", punctuality: null, clock_out_source: null } : {}) };
            action = "attendance.cancelled";
          } else if (entry.auto_clock_out_at && new Date(entry.auto_clock_out_at) <= now.toDate() && new Date(entry.clock_in) <= new Date(entry.auto_clock_out_at)) {
            values = entry.sessions ? closeSession(entry) : { clock_out: entry.auto_clock_out_at, clock_out_source: "automatic", status: "completed" };
            action = "attendance.automatic_clock_out";
          } else if (entry.work_date <= closedThrough) {
            values = { status: "absent" }; action = "attendance.absent"; count++;
          } else continue;
          await entry.update(values, { transaction, audit: false });
          const { sessions, ...changes } = values;
          await recordAudit({ organizationId, action, target_type: "Attendance", target_id: entry.attendance_id, changes: { user_id, ...changes } }, transaction);
          if (tracksAttendance(member) && sessions?.at(-1).by === "interval" && entry.work_date === now.format("YYYY-MM-DD")) await tellClosed(entry, personalFeaturePath(member, "attendance"), transaction);
        }
        return count;
      });
    }
  }
  return absent;
}
async function reconcileUnclosedAttendance(value) {
  if (peekTenantContext() || (process.env.TENANCY_ENFORCED === "true" || process.env.PRODUCT_ACCESS_ENFORCED === "true")) return reconcileTenantAttendance(value);
  const now = getWorkforceMoment(value);
  const closedThrough = now.clone().subtract(isAttendanceDayClosed(now) ? 0 : 1, "day").format("YYYY-MM-DD");
  const eligible = { clock_out: null, status: { [Op.notIn]: ["absent", "cancelled"] }, [Op.or]: [{ auto_clock_out_at: { [Op.lte]: now.toDate() } }, { work_date: { [Op.lte]: closedThrough } }] };
  const candidates = await Attendance.findAll({ where: eligible, attributes: ["user_id"], group: ["user_id"], raw: true });
  let absentCount = 0;
  for (const { user_id } of candidates) {
    absentCount += await sequelize.transaction(async (transaction) => {
      // All attendance writers lock the user before the session. Role changes
      // therefore either precede reconciliation or cancel the remaining session.
      const user = await User.findByPk(user_id, { paranoid: false, transaction, lock: { level: transaction.LOCK.UPDATE, of: User }, skipLocked: true });
      if (!user) return 0;
      if (require("./personalWorkforce").isSuperAdmin(user)) {
        await require("./personalWorkforce").cancelSuperAdminAttendance(user_id, transaction);
        return 0;
      }
      const entries = await Attendance.findAll({ where: { ...eligible, user_id }, transaction, lock: transaction.LOCK.UPDATE, skipLocked: true });
      let absent = 0;
      for (const entry of entries) {
        if (entry.auto_clock_out_at && new Date(entry.auto_clock_out_at) <= now.toDate() && new Date(entry.clock_in) <= new Date(entry.auto_clock_out_at)) {
          await entry.update({ clock_out: entry.auto_clock_out_at, clock_out_source: "automatic", status: "completed" }, { transaction });
          await recordAudit({ action: "attendance.automatic_clock_out", target_type: "Attendance", target_id: entry.attendance_id, changes: { user_id, clock_out: entry.auto_clock_out_at } }, transaction);
        } else if (entry.work_date <= closedThrough) {
          await entry.update({ status: "absent" }, { transaction });
          absent++;
        }
      }
      return absent;
    });
  }
  return absentCount;
}
async function startAttendanceCloseScheduler() {
  const reconcile = async () => { try { await reconcileUnclosedAttendance(); } catch (error) { console.error("Attendance reconciliation failed:", error.message); } };
  await reconcile();
  const timer = setInterval(reconcile, 60_000);
  timer.unref?.();
  return timer;
}
module.exports = { jobOrganizations, lockJobMember, getWorkforceMoment, autoClockOutDeadline, isAfterAutoClockOut, isAttendanceDayClosed, reconcileUnclosedAttendance, startAttendanceCloseScheduler };
