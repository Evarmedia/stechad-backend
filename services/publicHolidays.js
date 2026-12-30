// Nigerian public holidays, kept once by STECHAD and copied into each organization's own holidays.
// A copy follows its public holiday (public_holiday_id) until the organization changes it, which cuts the link, or
// deletes it. Each day is copied when it is first added here and when an organization is created, never again, so
// deleted copies stay deleted.
const { Op, QueryTypes } = require('sequelize');
const db = require('../config/database');
const { PublicHoliday, Attendance } = require('../models');
const { getWorkforceMoment, jobOrganizations } = require('../utils/attendanceScheduler');
const { nigerianHolidays } = require('../utils/nigerianHolidays');
const { refreshMarks, isDate, lockDays } = require('../utils/punctuality');
const authorization = require('./platformAuthorization');

const fail = authorization.fail;
const today = () => getWorkforceMoment().format('YYYY-MM-DD');
const table = (name) => db.getQueryInterface().queryGenerator.quoteTable({ tableName: name, schema: db.options.schema || 'public' });
// Changes here and new organizations take turns, so a new one never misses a day that is being added.
const lock = (transaction, shared = false) => db.query(`SELECT pg_advisory_xact_lock${shared ? '_shared' : ''}(hashtext(:scope))`, { replacements: { scope: `${db.options.schema || 'public'}:public-holidays` }, transaction });

// Copies days into organizations, skipping a date an organization already has a holiday for everyone on (EVERYONE_OFF in
// utils/punctuality.js). An optional or regional one doesn't count.
async function copy({ ids, organizationId, from }, transaction) {
  const rows = await db.query(`INSERT INTO ${table('holidays')} (holiday_id, organization_id, name, date, type, expected, public_holiday_id, created_at, updated_at)
    SELECT gen_random_uuid(), o.organization_id, p.name, p.date, 'Public holiday', p.expected, p.public_holiday_id, now(), now()
    FROM ${table('public_holidays')} p JOIN ${table('organizations')} o ON o.purged_at IS NULL
    WHERE p.removed_at IS NULL ${ids ? 'AND p.public_holiday_id IN (:ids)' : ''} ${organizationId ? 'AND o.organization_id = :organizationId' : ''} ${from ? 'AND p.date >= :from' : ''}
      AND NOT EXISTS (SELECT 1 FROM ${table('holidays')} h WHERE h.organization_id = o.organization_id AND h.date = p.date AND h.region IS NULL AND h.type NOT IN ('Optional', 'Regional'))
    RETURNING organization_id`, { replacements: { ids, organizationId, from }, transaction, type: QueryTypes.SELECT });
  return [...new Set(rows.map((row) => row.organization_id))];
}
// Works out the arrival marks again in the organizations whose holidays changed on these dates.
async function settle(organizations, dates, { actor, transaction }) {
  if (!organizations.length) return;
  await lockDays(dates, transaction); // before looking for attendance, so a clock-in being saved now counts
  const worked = await Attendance.findAll({ where: { organization_id: organizations, work_date: dates }, attributes: ['organization_id'], group: ['organization_id'], raw: true, transaction });
  for (const { organization_id: organizationId } of worked) await refreshMarks(dates, { organizationId, actor, transaction });
}

// This year and the next are always filled, from today on. Runs at start-up and every day; adds only what is missing.
async function fill() {
  return db.transaction(async (transaction) => {
    await lock(transaction);
    const year = Number(today().slice(0, 4)), days = [year, year + 1].flatMap(nigerianHolidays).filter((day) => day.date >= today());
    const known = new Set((await PublicHoliday.findAll({ where: { holiday_key: days.map((day) => day.holiday_key) }, attributes: ['holiday_key'], raw: true, transaction })).map((row) => row.holiday_key));
    const added = await PublicHoliday.bulkCreate(days.filter((day) => !known.has(day.holiday_key)), { transaction });
    if (added.length) await settle(await copy({ ids: added.map((row) => row.public_holiday_id) }, transaction), added.map((row) => row.date), { transaction });
    return added.length;
  });
}
async function fillOrganization(organizationId, transaction) {
  await lock(transaction, true);
  await copy({ organizationId, from: today() }, transaction);
}
function startScheduler() {
  const run = () => fill().catch((error) => console.error('Filling public holidays failed:', error.message));
  void run(); setInterval(run, 24 * 60 * 60 * 1000).unref();
}

// People were reminded of the old date, or are about to be: they get one message. Sent after the change is saved.
const soon = (date) => date >= today() && date <= getWorkforceMoment().add(7, 'days').format('YYYY-MM-DD');
async function announce(organizations, title, message) {
  const { notifyMembers } = require('../utils/holidayNotifications');
  for (const { organization_id: organizationId } of await jobOrganizations()) if (organizations.includes(organizationId)) await notifyMembers(organizationId, [{ title, message, metadata: { organization_id: organizationId }, again: true }]);
}
const tell = (...args) => { announce(...args).catch((error) => console.error('Holiday change notification failed:', error.message)); };

// ---- The platform page ----
async function list() {
  const [holidays, copies] = await Promise.all([
    PublicHoliday.findAll({ where: { removed_at: null }, order: [['date', 'ASC'], ['name', 'ASC']] }),
    db.query(`SELECT public_holiday_id, COUNT(*)::int AS organizations FROM ${table('holidays')} WHERE public_holiday_id IS NOT NULL GROUP BY 1`, { type: QueryTypes.SELECT }),
  ]);
  const count = new Map(copies.map((row) => [row.public_holiday_id, row.organizations]));
  return { today: today(), holidays: holidays.map((row) => ({ holiday_id: row.public_holiday_id, name: row.name, date: row.date, expected: row.expected, organizations: count.get(row.public_holiday_id) || 0 })) };
}
function input(body, current = {}) {
  const { name = current.name, date = current.date, expected = current.expected ?? false } = body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) throw fail(400, 'HOLIDAY_INVALID', 'Enter a name of up to 120 characters');
  if (!isDate(date)) throw fail(400, 'HOLIDAY_INVALID', 'Enter a date between 2000 and 2099, as YYYY-MM-DD');
  if (typeof expected !== 'boolean') throw fail(400, 'HOLIDAY_INVALID', 'Say whether the date is still expected');
  return { name: name.trim(), date, expected };
}
// `work` returns what people should be told, if anything.
async function change(req, work) {
  const news = await db.transaction(async (transaction) => {
    await lock(transaction);
    await authorization.requireAccess(req, 'platform.holidays.manage', transaction);
    await require('./platformMfa').requireAssurance(req, transaction);
    return work(transaction);
  });
  if (news) tell(...news);
  return list();
}
async function find(req, transaction) {
  const id = String(req.params.holidayId || ''), row = /^[0-9a-f-]{36}$/i.test(id) ? await PublicHoliday.findOne({ where: { public_holiday_id: id, removed_at: null }, transaction }) : null;
  if (!row) throw fail(404, 'HOLIDAY_NOT_FOUND', 'This holiday no longer exists');
  return row;
}
async function free({ name, date }, transaction, except) {
  if (await PublicHoliday.findOne({ where: { name, date, removed_at: null, ...(except ? { public_holiday_id: { [Op.ne]: except } } : {}) }, transaction })) throw fail(409, 'HOLIDAY_EXISTS', `${name} is already on this date`);
}
const add = (req) => change(req, async (transaction) => {
  const values = input(req.body); await free(values, transaction);
  const row = await PublicHoliday.create(values, { transaction });
  const organizations = await copy({ ids: [row.public_holiday_id] }, transaction);
  await settle(organizations, [row.date], { actor: req.identity, transaction });
  await authorization.audit(req.identity, 'platform.holidays.added', 'PublicHoliday', row.public_holiday_id, { ...values, organizations: organizations.length }, transaction);
});
const update = (req) => change(req, async (transaction) => {
  const row = await find(req, transaction), before = { name: row.name, date: row.date, expected: row.expected }, values = input(req.body, before);
  await free(values, transaction, row.public_holiday_id);
  await row.update(values, { transaction });
  const organizations = (await db.query(`UPDATE ${table('holidays')} SET name = :name, date = :date, expected = :expected, updated_at = now() WHERE public_holiday_id = :id RETURNING organization_id`, { replacements: { ...values, id: row.public_holiday_id }, transaction, type: QueryTypes.SELECT })).map((each) => each.organization_id);
  await authorization.audit(req.identity, 'platform.holidays.updated', 'PublicHoliday', row.public_holiday_id, { from: before, to: values, organizations: organizations.length }, transaction);
  if (values.date === before.date) return null;
  await settle(organizations, [before.date, values.date], { actor: req.identity, transaction });
  return soon(before.date) || soon(values.date) ? [organizations, 'Holiday date changed', `${values.name} is now on ${values.date}, not ${before.date}.`] : null;
});
const remove = (req) => change(req, async (transaction) => {
  const row = await find(req, transaction);
  await row.update({ removed_at: new Date() }, { transaction });
  const organizations = (await db.query(`DELETE FROM ${table('holidays')} WHERE public_holiday_id = :id RETURNING organization_id`, { replacements: { id: row.public_holiday_id }, transaction, type: QueryTypes.SELECT })).map((each) => each.organization_id);
  await settle(organizations, [row.date], { actor: req.identity, transaction });
  await authorization.audit(req.identity, 'platform.holidays.removed', 'PublicHoliday', row.public_holiday_id, { name: row.name, date: row.date, organizations: organizations.length }, transaction);
  return soon(row.date) ? [organizations, 'Holiday removed', `${row.name} on ${row.date} is no longer a public holiday.`] : null;
});
module.exports = { fill, fillOrganization, startScheduler, list, add, update, remove };
