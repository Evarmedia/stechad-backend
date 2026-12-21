// Ask your data pins (slice 3c): up to 8 answers on a person's admin dashboard, private to them.
// A pin is made from a saved history entry and keeps its plan, never the numbers. The dashboard
// runs each plan again with no AI and nothing counted. A period that ended in the month the
// question was asked ("the last 3 months") rolls forward with today's month; any other stays fixed.
const { isUUID } = require('../../../tenantContext');
const { validatePlan, describe, runPlan, chartFor, monthKey, addMonths, monthsBetween } = require('./query');

const MAX_PINS = 8;
const db = () => require('../../../../config/database');
const model = () => require('../../../../models').AiAskPin;
const threads = () => require('../../../../models').AiAskThread;
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const owner = (organizationId, userId) => ({ organization_id: organizationId, user_id: userId });
const ORDER = [['position', 'ASC'], ['created_at', 'ASC']];
const source = (pin) => ({ pin_id: pin.pin_id, thread_id: pin.thread_id, entry: pin.entry_index });

// Which answers are pinned, for the Pinned label on the Ask your data page.
async function sources({ organizationId, userId }) {
  return (await model().findAll({ where: owner(organizationId, userId), attributes: ['pin_id', 'thread_id', 'entry_index'], order: ORDER })).map(source);
}

async function pin({ organizationId, userId, threadId, entry }) {
  return db().transaction(async (transaction) => {
    // One pin at a time per person, so two quick clicks can't pass the limit.
    await db().query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `ai_ask_pins:${organizationId}:${userId}` }, transaction });
    const thread = isUUID(threadId) ? await threads().findOne({ where: { thread_id: threadId, ...owner(organizationId, userId) }, transaction }) : null;
    const saved = Number.isInteger(entry) && entry >= 0 ? thread?.entries[entry] : null;
    if (!saved) throw fail(404, 'ASK_THREAD_NOT_FOUND', 'That answer is no longer in your history.');
    if (!saved.supported || !saved.plan) throw fail(400, 'VALIDATION_ERROR', 'Only answered questions can be pinned.');
    const existing = await model().findOne({ where: { ...owner(organizationId, userId), thread_id: thread.thread_id, entry_index: entry }, transaction });
    if (existing) return source(existing);
    const pins = await model().findAll({ where: owner(organizationId, userId), attributes: ['position'], transaction });
    if (pins.length >= MAX_PINS) throw fail(409, 'ASK_PIN_LIMIT', `You can pin up to ${MAX_PINS}. Remove one from your dashboard first.`);
    const rolling = Boolean(saved.plan.period_to) && saved.plan.period_to === String(saved.asked_at || '').slice(0, 7);
    const created = await model().create({ ...owner(organizationId, userId), thread_id: thread.thread_id, entry_index: entry, plan: saved.plan, rolling, position: Math.max(-1, ...pins.map((row) => row.position)) + 1 }, { transaction });
    return source(created);
  });
}

// The same number of months, ending this month.
const rolled = (plan, now) => {
  if (!plan.period_from || !plan.period_to) return plan;
  const to = monthKey(now);
  return { ...plan, period_from: addMonths(to, -monthsBetween(plan.period_from, plan.period_to)), period_to: to };
};

// Every pin run on today's data. A plan the organization can no longer run comes back as not
// available; thread_id is null once the thread it came from has been deleted.
async function list({ organizationId, userId, areas, now = new Date() }) {
  const rows = await model().findAll({ where: owner(organizationId, userId), order: ORDER });
  const kept = new Set((await threads().findAll({ where: { ...owner(organizationId, userId), thread_id: rows.map((row) => row.thread_id).filter(Boolean) }, attributes: ['thread_id'] })).map((row) => row.thread_id));
  const pins = [];
  for (const row of rows) {
    const plan = validatePlan(row.rolling ? rolled(row.plan, now) : row.plan, areas, now);
    const base = { pin_id: row.pin_id, title: plan?.title || row.plan.title, thread_id: kept.has(row.thread_id) ? row.thread_id : null, entry: row.entry_index };
    if (!plan) { pins.push({ ...base, available: false }); continue; }
    const result = await runPlan(db(), organizationId, plan);
    pins.push({ ...base, available: true, chart: chartFor(plan, result), plan, explanation: describe(plan), result });
  }
  return { pins, limit: MAX_PINS };
}

// Puts the person's pins in the order given; the list must name each of them once.
async function order({ organizationId, userId, pinIds }) {
  return db().transaction(async (transaction) => {
    const rows = await model().findAll({ where: owner(organizationId, userId), transaction, lock: transaction.LOCK.UPDATE });
    const ids = Array.isArray(pinIds) ? pinIds : [];
    if (ids.length !== rows.length || new Set(ids).size !== ids.length || !ids.every((id) => rows.some((row) => row.pin_id === id))) throw fail(400, 'VALIDATION_ERROR', 'Your pins changed. Reload the dashboard and try again.');
    for (const row of rows) await row.update({ position: ids.indexOf(row.pin_id) }, { transaction });
    return { pins: ids };
  });
}

async function remove({ organizationId, userId, pinId }) {
  const deleted = isUUID(pinId) ? await model().destroy({ where: { pin_id: pinId, ...owner(organizationId, userId) } }) : 0;
  if (!deleted) throw fail(404, 'ASK_PIN_NOT_FOUND', 'That pin is no longer on your dashboard.');
  return { deleted };
}

module.exports = { MAX_PINS, sources, pin, list, order, remove };
