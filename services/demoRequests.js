// Demo and sales requests from the public marketing sites.
// Public submit: server-side checks, a honeypot field, at most 5 an hour from one source
// and 3 a day from one email address. Staff with platform.sales.* review them.
// Emails go out only in production or with BILLING_EMAILS_ENABLED=true; logs never name a recipient.
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../config/database');
const m = require('../models');
const { audit } = require('./platformAuthorization');

const TOPICS = ['demo', 'sales'];
const PRODUCTS = ['hr', 'crm', 'finance', 'projects'];
const TEAM_SIZES = ['1-5', '6-25', '26-100', '101-500', '500+'];
const STATUSES = ['new', 'contacted', 'closed'];
const HOUR = 3600000, DAY = 24 * HOUR;
const RETENTION_DAYS = 365;
const fail = (status, code, message) => Object.assign(new Error(message || code), { status, code });
const sending = () => process.env.NODE_ENV === 'production' || process.env.BILLING_EMAILS_ENABLED === 'true';
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function text(value, field, max, { required = true } = {}) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    if (required) throw fail(400, 'DEMO_REQUEST_INVALID', `Enter your ${field}`);
    return null;
  }
  if (typeof value !== 'string' || value.trim().length > max) throw fail(400, 'DEMO_REQUEST_INVALID', `Your ${field} must be ${max} characters or fewer`);
  return value.trim();
}
function oneOf(value, allowed, message) {
  if (!allowed.includes(value)) throw fail(400, 'DEMO_REQUEST_INVALID', message);
  return value;
}
function input(body) {
  if (!body || typeof body !== 'object') throw fail(400, 'DEMO_REQUEST_INVALID', 'Fill in the form');
  const email = text(body.email, 'work email', 254).toLowerCase();
  if (!EMAIL.test(email)) throw fail(400, 'DEMO_REQUEST_INVALID', 'Enter a valid work email address');
  const phone = text(body.phone, 'phone number', 40, { required: false });
  if (phone && !/^[+\d][\d\s()-]{5,}$/.test(phone)) throw fail(400, 'DEMO_REQUEST_INVALID', 'Enter a valid phone number or leave it empty');
  return {
    topic: oneOf(body.topic ?? 'demo', TOPICS, 'Choose a demo or a sales question'),
    product_key: body.product_key == null ? null : oneOf(body.product_key, PRODUCTS, 'Choose a product'),
    full_name: text(body.full_name, 'full name', 120),
    email,
    company: text(body.company, 'company name', 160),
    team_size: oneOf(body.team_size, TEAM_SIZES, 'Choose your team size'),
    country: text(body.country, 'country', 80),
    phone,
    message: text(body.message, 'message', 2000, { required: false }),
  };
}
// The client's address, hashed so no raw IP is stored. On Vercel, x-forwarded-for is set by the platform.
function source(req) {
  const forwarded = process.env.VERCEL ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const address = forwarded || req.ip || req.socket?.remoteAddress || 'unknown';
  return createHmac('sha256', process.env.JWT_SECRET || 'demo-requests').update(address).digest('hex');
}

async function deliver(to, subject, title, intro, rows, cc = []) {
  if (!to?.length) return;
  if (!sending()) { console.log(`[sales email not sent outside production] ${subject}`); return; }
  const details = rows.filter(([, value]) => value).map(([label, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#555;vertical-align:top">${escape(label)}</td><td style="padding:4px 0;white-space:pre-wrap">${escape(value)}</td></tr>`).join('');
  await require('../utils/sendEmail')({ to, ...(cc.length ? { cc } : {}), subject, htmlFilePath: path.join(__dirname, '../templates/salesRequest.html'), replacements: { title: escape(title), intro: escape(intro), details } });
}
const topicLabel = (row) => row.topic === 'demo' ? 'demo' : 'sales question';
const productLabel = (key) => ({ hr: 'STECHAD HR', crm: 'CRM', finance: 'Finance', projects: 'Projects' }[key] || 'STECHAD');
function details(row) {
  return [['Request', row.topic === 'demo' ? 'Book a demo' : 'Ask sales a question'], ['Product', productLabel(row.product_key)], ['Name', row.full_name], ['Work email', row.email], ['Company', row.company], ['Team size', row.team_size], ['Country', row.country], ['Phone', row.phone], ['Message', row.message]];
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_COPIES = 10;
const mainAddress = () => (process.env.SALES_NOTIFY_EMAIL || '').trim().toLowerCase();
// A failure here must not stop the main email or the visitor's confirmation.
const copyTo = () => m.SalesSettings.findByPk('platform').then((row) => row?.copy_to || [], (error) => { console.error('Sales copy addresses unavailable:', error.message); return []; });
const shown = (row) => ({ main_address: mainAddress() || null, copy_to: row?.copy_to || [], max: MAX_COPIES, updated_at: row?.updated_at || null });
async function settings() {
  return shown(await m.SalesSettings.findByPk('platform'));
}
async function updateSettings(req) {
  const authorization = require('./platformAuthorization');
  const input = req.body?.copy_to;
  if (!Array.isArray(input) || input.some((value) => typeof value !== 'string')) throw fail(400, 'SALES_SETTINGS_INVALID', 'Enter email addresses');
  const next = [...new Set(input.map((value) => value.trim().toLowerCase()).filter(Boolean))].filter((address) => address !== mainAddress());
  const wrong = next.find((address) => address.length > 254 || !EMAIL.test(address) || /[,;<>"]/.test(address));
  if (wrong) throw fail(400, 'SALES_SETTINGS_INVALID', `${wrong.slice(0, 60)} is not an email address`);
  if (next.length > MAX_COPIES) throw fail(400, 'SALES_SETTINGS_INVALID', `Add at most ${MAX_COPIES} addresses`);
  const reason = authorization.reason(req.body.reason);
  return require('./platformAdministration').mutate(req, 'platform.sales.settings', async (transaction) => {
    const row = await m.SalesSettings.findByPk('platform', { transaction, lock: transaction.LOCK.UPDATE }), before = row?.copy_to || [];
    if (+new Date(req.body.updated_at) !== +new Date(row?.updated_at || null)) throw fail(409, 'SALES_SETTINGS_CHANGED', 'Someone else changed these addresses. Close this window and open it again');
    const [saved] = await m.SalesSettings.upsert({ settings_key: 'platform', copy_to: next, updated_by_user_id: req.identity.user_id }, { transaction, returning: true });
    await audit(req.identity, 'platform.sales.settings_updated', 'SalesSettings', null, { added: next.filter((address) => !before.includes(address)), removed: before.filter((address) => !next.includes(address)), reason }, transaction);
    return shown(saved);
  });
}
async function notify(row) {
  const rows = details(row), copies = await copyTo(), main = mainAddress();
  const results = await Promise.allSettled([
    // Without a main address the copies still get it.
    deliver(main || copies, `New ${topicLabel(row)} request from ${row.company}`, `New ${topicLabel(row)} request`, 'Reply within one working day. Mark it as contacted in platform admin once you have.', rows, main ? copies : []),
    deliver(row.email, 'We have your request', 'Thanks, we have your request', `Someone from STECHAD will reply to ${row.email} within one working day. Here is what you sent us.`, rows),
  ]);
  for (const result of results) if (result.status === 'rejected') console.error('Sales request email failed:', result.reason?.message);
}

async function submit(req) {
  const body = req.body || {};
  // Honeypot: people never see this field; bots that fill it get an ordinary reply and nothing is stored.
  if (typeof body.website === 'string' && body.website.trim()) return { received: true };
  const values = input(body), source_hash = source(req), now = Date.now();
  const row = await db.transaction(async (transaction) => {
    // One lock per source and per email so parallel requests cannot pass the limit together.
    await db.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `demo:${source_hash}` }, transaction });
    await db.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `demo:${values.email}` }, transaction });
    if (await m.DemoRequest.count({ where: { source_hash, created_at: { [Op.gt]: new Date(now - HOUR) } }, transaction }) >= 5
      || await m.DemoRequest.count({ where: { email: values.email, created_at: { [Op.gt]: new Date(now - DAY) } }, transaction }) >= 3) {
      throw fail(429, 'DEMO_REQUEST_LIMIT', 'We already have several requests from you. We will reply soon, or email sales@stechad.com.');
    }
    return m.DemoRequest.create({ ...values, source_hash }, { transaction });
  });
  await notify(row);
  return { received: true };
}

const view = (row) => Object.fromEntries(['request_id', 'topic', 'product_key', 'full_name', 'email', 'company', 'team_size', 'country', 'phone', 'message', 'status', 'staff_note', 'closed_at', 'redacted_at', 'created_at', 'updated_at'].map((key) => [key, row[key] ?? null]));
async function list(query = {}) {
  const where = {};
  if (query.status) where.status = oneOf(query.status, STATUSES, 'Unknown status');
  if (query.topic) where.topic = oneOf(query.topic, TOPICS, 'Unknown request type');
  const search = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where[Op.or] = ['company', 'email', 'full_name'].map((key) => ({ [key]: { [Op.iLike]: like } }));
  }
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100);
  const offset = Math.max(Number.parseInt(query.offset, 10) || 0, 0);
  const { rows, count } = await m.DemoRequest.findAndCountAll({ where, order: [['created_at', 'DESC']], limit, offset });
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const row of await m.DemoRequest.findAll({ attributes: ['status', [db.fn('COUNT', db.col('request_id')), 'total']], group: ['status'], raw: true })) counts[row.status] = Number(row.total);
  return { requests: rows.map(view), total: count, counts };
}
async function update(req) {
  const body = req.body || {};
  if (Object.keys(body).some((key) => !['status', 'staff_note'].includes(key)) || !Object.keys(body).length) throw fail(400, 'DEMO_REQUEST_INVALID', 'Change the status or the note');
  return db.transaction(async (transaction) => {
    const id = String(req.params.requestId || '');
    const row = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? await m.DemoRequest.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE }) : null;
    if (!row) throw fail(404, 'DEMO_REQUEST_NOT_FOUND', 'This request no longer exists');
    if (row.redacted_at) throw fail(409, 'DEMO_REQUEST_REDACTED', 'This request was closed over a year ago and its details were removed');
    const changes = {};
    if (body.status !== undefined && body.status !== row.status) {
      changes.status = { from: row.status, to: oneOf(body.status, STATUSES, 'Unknown status') };
      row.status = body.status; row.closed_at = body.status === 'closed' ? new Date() : null;
    }
    if (body.staff_note !== undefined) { row.staff_note = text(body.staff_note, 'note', 2000, { required: false }); changes.staff_note = 'updated'; }
    await row.save({ transaction });
    await audit(req.identity, 'platform.sales.request_updated', 'DemoRequest', row.request_id, changes, transaction);
    return { request: view(row) };
  });
}
// Removes personal details from requests closed more than a year ago; company, size and country stay for counts.
async function purge(now = new Date()) {
  const [affected] = await m.DemoRequest.update(
    { full_name: null, email: null, phone: null, message: null, staff_note: null, source_hash: null, redacted_at: now },
    { where: { status: 'closed', redacted_at: null, closed_at: { [Op.lt]: new Date(+now - RETENTION_DAYS * DAY) } }},
  );
  return { redacted: affected };
}
function startScheduler() {
  const run = () => purge().catch((error) => console.error('Demo request clean-up failed:', error.message));
  run();
  setInterval(run, 6 * HOUR).unref();
}

module.exports = { submit, list, update, settings, updateSettings, purge, startScheduler, TEAM_SIZES };
