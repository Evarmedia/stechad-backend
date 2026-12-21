// Ask your data history (slice 3b): each person's threads in one organization, private to them.
// An entry keeps the question with its plan and summary, or the reason it couldn't be answered;
// never the numbers. Opening a thread runs the saved plans again on today's data, with no AI.
const { isUUID } = require('../../../tenantContext');
const { validatePlan, describe, runPlan, chartFor } = require('./query');

const MAX_THREADS = 100;
const MAX_QUESTIONS = 10;
const db = () => require('../../../../config/database');
const model = () => require('../../../../models').AiAskThread;
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const owner = (organizationId, userId) => ({ organization_id: organizationId, user_id: userId });
const NEWEST = [['updated_at', 'DESC'], ['created_at', 'DESC']];
const full = () => fail(400, 'VALIDATION_ERROR', `Start a new thread: a thread holds up to ${MAX_QUESTIONS} questions.`);

async function find(organizationId, userId, threadId, transaction) {
  const thread = isUUID(threadId) ? await model().findOne({ where: { thread_id: threadId, ...owner(organizationId, userId) }, transaction, lock: transaction?.LOCK.UPDATE }) : null;
  if (!thread) throw fail(404, 'ASK_THREAD_NOT_FOUND', 'That thread is no longer in your history.');
  return thread;
}

// Earlier questions of a thread, for a follow-up. Throws when the thread is full.
async function earlierIn(organizationId, userId, threadId) {
  const thread = await find(organizationId, userId, threadId);
  if (thread.entries.length >= MAX_QUESTIONS) throw full();
  return thread.entries;
}

// Adds an answered question to its thread, or starts a thread with it, and says where it went
// ({ threadId, position }: its place in the thread, which pins refer to). Keeps the newest 100 threads.
// The answer has already been paid for, so if its thread was deleted meanwhile it starts a new one.
async function save(organizationId, userId, threadId, entry) {
  return db().transaction(async (transaction) => {
    const thread = isUUID(threadId) ? await model().findOne({ where: { thread_id: threadId, ...owner(organizationId, userId) }, transaction, lock: transaction.LOCK.UPDATE }) : null;
    if (thread) {
      if (thread.entries.length >= MAX_QUESTIONS) throw full();
      await thread.update({ entries: [...thread.entries, entry] }, { transaction });
      return { threadId: thread.thread_id, position: thread.entries.length - 1 };
    }
    const created = await model().create({ ...owner(organizationId, userId), title: entry.question.slice(0, 500), entries: [entry] }, { transaction });
    const old = await model().findAll({ where: owner(organizationId, userId), attributes: ['thread_id'], order: NEWEST, offset: MAX_THREADS, transaction });
    if (old.length) await model().destroy({ where: { thread_id: old.map((row) => row.thread_id), ...owner(organizationId, userId) }, transaction });
    return { threadId: created.thread_id, position: 0 };
  });
}

async function list({ organizationId, userId }) {
  const rows = await model().findAll({ where: owner(organizationId, userId), attributes: ['thread_id', 'title', 'entries', 'created_at', 'updated_at'], order: NEWEST });
  return { threads: rows.map((row) => ({ thread_id: row.thread_id, title: row.title, questions: row.entries.length, updated_at: row.updated_at })), limit: MAX_THREADS };
}

// A saved thread with each answered question run again: today's figures, the summary from when it
// was asked. A plan that no longer fits the organization's areas comes back as not available.
async function open({ organizationId, userId, threadId, areas, now = new Date() }) {
  const thread = await find(organizationId, userId, threadId);
  const entries = [];
  for (const entry of thread.entries) {
    if (!entry.supported) { entries.push(entry); continue; }
    const plan = validatePlan(entry.plan, areas, now);
    if (!plan) { entries.push({ question: entry.question, asked_at: entry.asked_at, supported: true, available: false, title: entry.title, summary: entry.summary }); continue; }
    const result = await runPlan(db(), organizationId, plan);
    entries.push({ question: entry.question, asked_at: entry.asked_at, supported: true, available: true, title: plan.title, summary: entry.summary, chart: chartFor(plan, result), plan, explanation: describe(plan), result });
  }
  return { thread_id: thread.thread_id, title: thread.title, entries };
}

async function remove({ organizationId, userId, threadId }) {
  await (await find(organizationId, userId, threadId)).destroy();
  return { deleted: 1 };
}
async function removeAll({ organizationId, userId }) {
  return { deleted: await model().destroy({ where: owner(organizationId, userId) }) };
}

module.exports = { MAX_THREADS, MAX_QUESTIONS, earlierIn, save, list, open, remove, removeAll };
