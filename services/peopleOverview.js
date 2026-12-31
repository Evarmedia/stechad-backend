const { Op } = require("sequelize");
const { User, Department, Attendance, Holiday } = require("./hrModels");
const { HRProfile } = require("../models"); // hrModels has no HRProfile; its one query here names the organization
const { peekTenantContext } = require("./tenantContext");
const { ROLE_INCLUDE, directoryWhere } = require("../utils/roleUtils");
const { getWorkforceMoment } = require("../utils/attendanceScheduler");
const { EVERYONE_OFF } = require("../utils/punctuality");

// Everyone who clocked in on the current attendance day, the Lagos day clock-ins are saved under.
const presentToday = async () => new Set((await Attendance.findAll({
  where: { work_date: getWorkforceMoment().format("YYYY-MM-DD"), status: { [Op.notIn]: ["absent", "cancelled"] } },
  attributes: ["user_id"],
})).map((entry) => entry.user_id));

// How many of these people clocked in on each of the last ten working days: weekdays that weren't a holiday for everyone.
async function lastWorkingDays(ids) {
  const now = getWorkforceMoment(), days = Array.from({ length: 35 }, (_, back) => now.clone().subtract(back, "day")).filter((day) => day.isoWeekday() < 6).map((day) => day.format("YYYY-MM-DD"));
  const since = { [Op.between]: [days.at(-1), days[0]] };
  const [holidays, entries] = await Promise.all([
    Holiday.findAll({ where: { ...EVERYONE_OFF, date: since }, attributes: ["date"] }),
    Attendance.findAll({ where: { work_date: since, status: { [Op.notIn]: ["absent", "cancelled"] } }, attributes: ["user_id", "work_date"], raw: true }),
  ]);
  const off = new Set(holidays.map((row) => row.date));
  return days.filter((date) => !off.has(date)).slice(0, 10).reverse().map((date) => ({ date, present: entries.filter((entry) => entry.work_date === date && ids.has(entry.user_id)).length }));
}

// The People page's directory in figures: no super admins or talents. Only active people are expected to clock in.
async function peopleOverview() {
  const organizationId = peekTenantContext()?.organizationId;
  const [people, present, profiles] = await Promise.all([
    User.findAll({
      where: directoryWhere(true),
      attributes: ["user_id", "first_name", "last_name", "email", "employee_id", "job_title", "department_id", "is_active", "created_at"],
      include: [ROLE_INCLUDE, { model: Department, as: "department", attributes: ["department_id", "name"] }],
    }),
    presentToday(),
    organizationId ? HRProfile.findAll({ where: { organization_id: organizationId }, attributes: ["user_id", "created_at"], raw: true }) : [],
  ]);
  // An account can be older than its place in this organization, so the HR profile says when someone joined.
  const joined = new Map(profiles.map((profile) => [profile.user_id, profile.created_at]));
  const joinedAt = (person) => joined.get(person.user_id) || person.created_at;
  people.sort((x, y) => joinedAt(y) - joinedAt(x));
  const active = people.filter((person) => person.is_active);
  const departments = new Map();
  for (const person of active) {
    const name = person.department?.name || "Unassigned";
    const row = departments.get(name) || { name, total: 0, present: 0 };
    row.total += 1;
    if (present.has(person.user_id)) row.present += 1;
    departments.set(name, row);
  }
  const rows = [...departments.values()].sort((x, y) => y.total - x.total || x.name.localeCompare(y.name));
  return {
    total: people.length,
    inactive: people.length - active.length,
    active: active.length,
    present: rows.reduce((sum, row) => sum + row.present, 0),
    departments: rows,
    working_days: await lastWorkingDays(new Set(people.map((person) => person.user_id))),
    newest: active.slice(0, 4).map((person) => ({
      id: person.user_id,
      name: `${person.first_name || ""} ${person.last_name || ""}`.trim() || person.email,
      employee_id: person.employee_id,
      job_title: person.job_title,
      department: person.department?.name || "Unassigned",
      present: present.has(person.user_id),
      joined_at: joinedAt(person),
    })),
  };
}

module.exports = { presentToday, peopleOverview };
