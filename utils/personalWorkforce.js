const roleKeyOf = (user) => typeof user === "string" ? user : user?.role?.role_key;
const isAdmin = (user) => ["admin", "super_admin"].includes(roleKeyOf(user));
// Admins clock in and claim expenses like any employee; only the Super Admin account is left out.
const isSuperAdmin = (user) => roleKeyOf(user) === "super_admin";

function requirePersonalWorkforce(user) {
  if (isSuperAdmin(user)) throw Object.assign(new Error("Personal attendance and expenses are unavailable for your role"), { status: 403 });
}

// Talents claim expenses but don't clock in. To bring that back, take "talent" out here and in the frontend's `tracksAttendance`.
const tracksAttendance = (user) => !isSuperAdmin(user) && roleKeyOf(user) !== "talent";
function requireAttendance(user) {
  if (!tracksAttendance(user)) throw Object.assign(new Error("Attendance isn't tracked for your role"), { status: 403 });
}

const guard = (check) => (req, res, next) => {
  try { check(req.user); next(); }
  catch (error) { res.status(error.status).json({ success: false, message: error.message }); }
};
const denySuperAdminPersonalWorkforce = guard(requirePersonalWorkforce), denyWithoutAttendance = guard(requireAttendance);

// Call with the user row locked before acquiring attendance locks.
async function cancelSuperAdminAttendance(userId, transaction) {
  const Attendance = require("../services/hrModels").Attendance;
  const entries = await Attendance.findAll({ where: { user_id: userId, clock_out: null }, transaction, lock: transaction.LOCK.UPDATE });
  for (const entry of entries) {
    await entry.update({ auto_clock_out_at: null, ...(!["absent", "cancelled"].includes(entry.status) ? { status: "cancelled", punctuality: null, clock_out_source: null } : {}) }, { transaction });
  }
}

module.exports = { isAdmin, isSuperAdmin, tracksAttendance, requirePersonalWorkforce, requireAttendance, denySuperAdminPersonalWorkforce, denyWithoutAttendance, cancelSuperAdminAttendance };
