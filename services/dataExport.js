// Data exports. An organization owner can download everything the organization holds; anyone can
// download their own data. Each export is built in the background into one ZIP in file storage:
// an .xlsx and a .json file per area, the stored files (receipts, CVs, talent page images) and a
// README. Owners (or the person) get an email and the link works for 7 days.
const path = require('node:path');
const { finished } = require('node:stream/promises');
const { Op, QueryTypes } = require('sequelize');
const { isUUID, runWithoutTenant } = require('./tenantContext');
const escapeHtml = require('../utils/escapeHtml');

const DAY = 24 * 60 * 60 * 1000;
const LINK_DAYS = 7;
const DOWNLOAD_URL_SECONDS = 300;
const STALE_RUNNING_MS = 30 * 60 * 1000;
const EXCEL_CELL_LIMIT = 32767;
const ARCHIVE_TIME_LIMIT_MS = 20 * 60 * 1000;
const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, code });

// Each area is one table, in a folder that says what it is. Chats and personal notifications are
// private to members, so the organization export leaves them out. Payment methods hold card
// authorizations and are never exported.
const ORGANIZATION_AREAS = Object.freeze([
  ['people/hr_profiles', 'hr_profiles'], ['people/departments', 'departments'], ['people/roles', 'roles'],
  ['people/role_permissions', 'role_permissions'], ['people/invitations', 'invites'], ['people/join_requests', 'organization_join_requests'],
  ['workforce/attendance', 'attendance_entries'], ['workforce/attendance_locations', 'attendance_locations'], ['workforce/leave_requests', 'leave_requests'], ['workforce/holidays', 'holidays'], ['workforce/expense_claims', 'expense_claims'],
  ['performance/kpis', 'kpis'], ['performance/appraisals', 'kpi_appraisals'],
  ['recruitment/jobs', 'jobs'], ['recruitment/applications', 'applications'], ['recruitment/interviews', 'interviews'],
  ['recruitment/talent_pool', 'talents'], ['recruitment/talent_pool_invites', 'talent_pool_invites'], ['recruitment/duplicate_dismissals', 'talent_duplicate_dismissals'], ['recruitment/talent_page', 'talent_pages'],
  ['projects/projects', 'projects'], ['projects/assignments', 'talent_project'], ['projects/project_managers', 'project_managers'],
  ['company/settings', 'settings'], ['company/announcements', 'notification_broadcasts'], ['company/invoices', 'invoices'], ['company/audit_log', 'audit_logs', "action NOT LIKE 'chat%'"],
  ['billing/subscriptions', 'billing_subscriptions'], ['billing/invoices', 'billing_invoices'], ['billing/payments', 'billing_payments'], ['billing/usage', 'billing_usage_events'],
  // Wallet applications (BVN, NIN, identity documents) are never exported.
  ['payroll/settings', 'payroll_organization_settings'], ['payroll/pay_details', 'payroll_people'], ['payroll/bank_accounts', 'payroll_bank_accounts'],
  ['payroll/payrolls', 'payroll_runs'], ['payroll/payslips', 'payroll_payslips'], ['payroll/payments', 'payroll_payments'],
]);
// A person's own rows, across every organization they belong to. The condition picks them out by
// user ($1); KPIs, appraisals, applications and interviews reach the person through their KPI or talent rows.
const mine = (table, column = 'user_id') => `${column} IN (SELECT ${table === 'kpis' ? 'kpi_id' : 'talent_id'} FROM {${table}} WHERE ${table === 'kpis' ? 'assigned_to_user_id' : 'user_id'} = $1)`;
const PERSONAL_AREAS = Object.freeze([
  ['work/hr_profiles', 'hr_profiles'], ['work/attendance', 'attendance_entries'], ['work/attendance_locations', 'attendance_locations'], ['work/leave_requests', 'leave_requests'],
  ['work/expense_claims', 'expense_claims'], ['work/kpis', 'kpis', 'assigned_to_user_id = $1'], ['work/appraisals', 'kpi_appraisals', mine('kpis', 'kpi_id')],
  ['talent/talent_pools', 'talents'], ['talent/applications', 'applications', mine('talents', 'talent_id')], ['talent/interviews', 'interviews', mine('talents', 'candidate_id')],
  ['organizations/join_requests', 'organization_join_requests'], ['notifications', 'notifications', 'user_id = $1 AND chat_message_id IS NULL'],
  ['ai/ask_your_data_history', 'ai_ask_threads'], ['ai/ask_your_data_pins', 'ai_ask_pins'], ['payroll/bank_accounts', 'payroll_bank_accounts'],
]);
// Credentials and secrets never leave the database, whatever table or JSON value they sit in.
const SECRET_COLUMN = /password|token|secret|hash|otp|session_version|mfa|recovery|authorization|join_code|api_?key|credential|signature|cvv|card_number/i;

function cleanRow(row) {
  if (Array.isArray(row)) return row.map(cleanRow);
  if (!row || typeof row !== 'object' || row instanceof Date || Buffer.isBuffer(row)) return row;
  const result = {};
  for (const [key, value] of Object.entries(row)) if (!SECRET_COLUMN.test(key)) result[key] = cleanRow(value);
  return result;
}
// The organization gets its people's account numbers as the last four digits, in columns and in copies on payslips and payments.
function hideAccounts(value) {
  if (Array.isArray(value)) return value.map(hideAccounts);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === 'account_number' && inner ? `****${inner.slice(-4)}` : hideAccounts(inner)]));
}
// Spreadsheet cells hold text, numbers, dates and booleans. Anything else is written as JSON, and
// text past Excel's cell limit is cut (the .json file keeps it whole).
function toCell(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value)) return `(${value.length} bytes, not exported)`;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > EXCEL_CELL_LIMIT ? `${text.slice(0, EXCEL_CELL_LIMIT - 40)}… (cut; see the .json file)` : text;
}
async function workbookBuffer(rows) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('data');
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  sheet.columns = columns.map((key) => ({ header: key, key, width: Math.min(Math.max(key.length + 2, 12), 40) }));
  for (const row of rows) sheet.addRow(Object.fromEntries(columns.map((key) => [key, toCell(row[key])])));
  if (columns.length) sheet.getRow(1).font = { bold: true };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
const jsonBuffer = (rows) => Buffer.from(JSON.stringify(rows, (key, value) => (typeof value === 'bigint' ? value.toString() : value), 2));

// The ZIP: per area an .xlsx and a .json, then the files, then README.txt and manifest.json.
// `openFile(objectName)` returns a readable stream, or null when the file is gone.
async function writeArchive({ title, areas, files, openFile }, destination) {
  const archiver = require('archiver');
  const archive = archiver('zip', { zlib: { level: 6 } });
  const done = finished(destination);
  done.catch(() => {}); // awaited below; a rejection here is also reported through `failed`
  // A storage write error or a stalled upload fails the export instead of holding the queue.
  let timer;
  const failed = new Promise((_, reject) => {
    archive.on('error', reject); destination.on('error', reject);
    timer = setTimeout(() => reject(Object.assign(new Error('The export took too long'), { code: 'EXPORT_TIMEOUT' })), ARCHIVE_TIME_LIMIT_MS);
    timer.unref?.();
  });
  failed.catch(() => {});
  archive.on('warning', (warning) => { if (warning.code !== 'ENOENT') archive.emit('error', warning); });
  archive.pipe(destination);
  const manifest = { title, generated_at: new Date().toISOString(), areas: [], files: [], missing_files: [] };
  for (const { name, rows } of areas) {
    archive.append(await workbookBuffer(rows), { name: `${name}.xlsx` });
    archive.append(jsonBuffer(rows), { name: `${name}.json` });
    manifest.areas.push({ name, rows: rows.length });
  }
  const used = new Set();
  for (const file of files) {
    const stream = await openFile(file.objectName);
    if (!stream) { manifest.missing_files.push(file.objectName); continue; }
    let entry = `files/${file.folder}/${path.posix.basename(file.objectName)}`;
    for (let n = 2; used.has(entry); n += 1) entry = `files/${file.folder}/${n}-${path.posix.basename(file.objectName)}`;
    used.add(entry);
    archive.append(stream, { name: entry });
    manifest.files.push(entry);
  }
  archive.append(readme(manifest), { name: 'README.txt' });
  archive.append(jsonBuffer(manifest), { name: 'manifest.json' });
  try {
    await Promise.race([archive.finalize(), failed]);
    await Promise.race([done, failed]);
  } catch (error) { archive.abort(); destination.destroy?.(); throw error; } finally { clearTimeout(timer); }
  return manifest;
}
function readme(manifest) {
  return [
    manifest.title,
    `Generated ${manifest.generated_at} by STECHAD.`,
    '',
    'Each area is saved twice: as a spreadsheet (.xlsx) to open in Excel or Google Sheets, and as JSON',
    'for moving the data to another system. Files such as receipts and CVs are in the files folder.',
    'Columns ending in _id link rows across areas.',
    '',
    'Areas (rows):',
    ...manifest.areas.map((area) => `  ${area.name}: ${area.rows}`),
    '',
    `Files: ${manifest.files.length}${manifest.missing_files.length ? ` (${manifest.missing_files.length} could not be found in storage and are listed in manifest.json)` : ''}`,
    '',
  ].join('\n');
}

// ---- Reading the data ----
function database(sequelize = require('../config/database')) {
  const schema = sequelize.options.schema || sequelize.schema || 'public';
  const table = (name) => sequelize.getQueryInterface().queryGenerator.quoteTable({ tableName: name, schema });
  let columns;
  return {
    query: (sql, bind = []) => sequelize.query(sql, { bind, type: QueryTypes.SELECT }),
    table,
    async columnsOf(name) {
      columns ||= sequelize.query('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1', { bind: [schema], type: QueryTypes.SELECT })
        .then((rows) => rows.reduce((map, row) => map.set(row.table_name, [...(map.get(row.table_name) || []), row.column_name]), new Map()));
      return (await columns).get(name) || [];
    },
  };
}
// Rows of one table matching `condition` ($1 is the organization or person). A table that isn't
// there, or has no such column, is left out. `{table}` in a condition names another table.
async function rowsWhere(db, name, column, condition, value) {
  const columns = await db.columnsOf(name);
  if (!columns.includes(column)) return null;
  const order = columns.includes('created_at') ? ' ORDER BY created_at' : '';
  const where = condition.replace(/\{(\w+)\}/g, (_, table) => db.table(table));
  const rows = await db.query(`SELECT * FROM ${db.table(name)} WHERE ${where}${order}`, [value]);
  // Key/value tables such as settings name their secrets in the key column.
  return rows.filter((row) => typeof row.key !== 'string' || !SECRET_COLUMN.test(row.key)).map(cleanRow);
}
async function collectAreas(db, list, column, value, scope) {
  const areas = [];
  for (const [name, table, condition] of list) {
    const filter = scope === 'organization' ? `organization_id = $1${condition ? ` AND ${condition}` : ''}` : condition || 'user_id = $1';
    const rows = await rowsWhere(db, table, scope === 'organization' ? 'organization_id' : column(condition), filter, value);
    if (rows) areas.push({ name, rows: scope === 'organization' && name.startsWith('payroll/') ? hideAccounts(rows) : rows });
  }
  return areas;
}
const fileFolder = (purpose) => (purpose === 'talent-page' ? 'talent_page' : String(purpose || 'other').replace(/[^a-z0-9_-]+/gi, '_'));
function uniqueFiles(list) {
  const seen = new Map();
  for (const file of list) if (file.objectName && !seen.has(file.objectName)) seen.set(file.objectName, file);
  return [...seen.values()];
}

async function collectOrganization(db, organizationId) {
  const [organization] = await db.query(`SELECT * FROM ${db.table('organizations')} WHERE organization_id = $1`, [organizationId]);
  const members = await db.query(`SELECT m.membership_id, m.membership_role, m.status, m.created_at AS joined_at, u.user_id, u.email, u.first_name, u.last_name
    FROM ${db.table('organization_memberships')} m JOIN ${db.table('users')} u ON u.user_id = m.user_id WHERE m.organization_id = $1 ORDER BY m.created_at`, [organizationId]);
  const areas = [{ name: 'company/organization', rows: [cleanRow(organization)] }, { name: 'people/members', rows: members }, ...await collectAreas(db, ORGANIZATION_AREAS, null, organizationId, 'organization')];
  // Ask your data history is private to each member: the organization gets the question text alone (no name, no date).
  const threads = await db.query(`SELECT entries FROM ${db.table('ai_ask_threads')} WHERE organization_id = $1 ORDER BY created_at`, [organizationId]).catch(() => []);
  areas.push({ name: 'ai/ask_your_data_questions', rows: threads.flatMap((row) => (row.entries || []).map((entry) => ({ question: entry.question }))) });
  // Registered files (not chats or profile photos), plus older CVs and receipts recorded only on their rows.
  const stored = await db.query(`SELECT object_name, purpose FROM ${db.table('stored_files')} WHERE organization_id = $1 AND purpose NOT LIKE 'chat%' AND purpose <> 'avatars' ORDER BY created_at`, [organizationId]);
  const cvs = await db.query(`SELECT cv_object_name AS object_name FROM ${db.table('talents')} WHERE organization_id = $1 AND cv_object_name IS NOT NULL`, [organizationId]).catch(() => []);
  const receipts = await db.query(`SELECT receipt_object_name AS object_name FROM ${db.table('expense_claims')} WHERE organization_id = $1 AND receipt_object_name IS NOT NULL`, [organizationId]).catch(() => []);
  const files = uniqueFiles([...stored.map((row) => ({ objectName: row.object_name, folder: fileFolder(row.purpose) })), ...cvs.map((row) => ({ objectName: row.object_name, folder: 'resumes' })), ...receipts.map((row) => ({ objectName: row.object_name, folder: 'receipts' }))]);
  return { title: `Data export for ${organization.name}`, areas, files };
}

async function collectPersonal(db, userId) {
  const [user] = await db.query(`SELECT * FROM ${db.table('users')} WHERE user_id = $1`, [userId]);
  const memberships = await db.query(`SELECT o.organization_id, o.name AS organization_name, m.membership_role, m.status, m.created_at AS joined_at
    FROM ${db.table('organization_memberships')} m JOIN ${db.table('organizations')} o ON o.organization_id = m.organization_id WHERE m.user_id = $1 ORDER BY m.created_at`, [userId]);
  const areas = [{ name: 'profile', rows: [cleanRow(user)] }, { name: 'organizations/memberships', rows: memberships }, ...await collectAreas(db, PERSONAL_AREAS, (condition) => (condition || 'user_id').match(/^\w+/)[0], userId, 'personal')];
  // The payslips they can open themselves (`mine` in services/payroll/runs.js), with the month and who paid them.
  const payslips = await db.query(`SELECT o.name AS organization_name, run.period, slip.person, slip.settings, slip.bank, slip.calculation, slip.gross_minor, slip.paye_minor, slip.pension_employee_minor, slip.pension_employer_minor, slip.nhf_minor, slip.net_minor, slip.paid_outside, slip.paid_at
    FROM ${db.table('payroll_payslips')} slip JOIN ${db.table('payroll_runs')} run ON run.run_id = slip.run_id JOIN ${db.table('organizations')} o ON o.organization_id = slip.organization_id
    WHERE slip.user_id = $1 AND (run.status IN ('paid', 'part_paid') OR slip.told_at IS NOT NULL) AND (slip.paid_outside OR slip.paid_at IS NOT NULL) ORDER BY run.period`, [userId]);
  areas.push({ name: 'payroll/payslips', rows: payslips });
  const stored = await db.query(`SELECT object_name, purpose FROM ${db.table('stored_files')} WHERE owner_user_id = $1 AND organization_id IS NULL AND purpose NOT LIKE 'chat%' ORDER BY created_at`, [userId]);
  const cvs = await db.query(`SELECT cv_object_name AS object_name FROM ${db.table('talents')} WHERE user_id = $1 AND cv_object_name IS NOT NULL`, [userId]).catch(() => []);
  const files = uniqueFiles([
    ...(user.avatar_object_name ? [{ objectName: user.avatar_object_name, folder: 'avatars' }] : []),
    ...stored.map((row) => ({ objectName: row.object_name, folder: fileFolder(row.purpose) })),
    ...cvs.map((row) => ({ objectName: row.object_name, folder: 'resumes' })),
  ]);
  return { title: `Personal data export for ${[user.first_name, user.last_name].filter(Boolean).join(' ') || user.email}`, areas, files };
}

// ---- Requests, downloads and the background work ----
const models = () => require('../models');
const bucket = () => require('../config/gcpStorage').bucket;
const view = (row) => ({ export_id: row.export_id, kind: row.kind, status: row.status, size_bytes: row.size_bytes === null ? null : Number(row.size_bytes), created_at: row.created_at, completed_at: row.completed_at, expires_at: row.expires_at, requested_by: row.requester ? { user_id: row.requester.user_id, email: row.requester.email, first_name: row.requester.first_name, last_name: row.requester.last_name } : undefined });

async function requireOwner(userId, organizationId, transaction) {
  // Owners can export a deactivated organization too.
  const membership = await require('./organizationMembership').requireMembership(userId, organizationId, { transaction, deactivated: true });
  if (membership.membership_role !== 'owner') throw fail('Only organization owners can export its data', 403, 'ORGANIZATION_OWNER_REQUIRED');
  return membership;
}
const scopeOf = ({ kind, organizationId, userId }) => (kind === 'organization' ? { kind, organization_id: organizationId } : { kind, requested_by_user_id: userId, organization_id: null });

// One export a day per organization (any owner) or per person. A failed export doesn't count.
async function request(actor, { kind, organizationId }) {
  if (kind === 'organization' && !isUUID(organizationId)) throw fail('Invalid organization identifier');
  const sequelize = require('../config/database');
  const row = await sequelize.transaction(async (transaction) => {
    if (kind === 'organization') {
      await models().Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
      await requireOwner(actor.user_id, organizationId, transaction);
    } else await sequelize.query('SELECT pg_advisory_xact_lock(hashtext($1))', { bind: [`data-export:${actor.user_id}`], transaction });
    const recent = await models().DataExport.findOne({ where: { ...scopeOf({ kind, organizationId, userId: actor.user_id }), status: { [Op.ne]: 'failed' }, created_at: { [Op.gt]: new Date(Date.now() - DAY) } }, order: [['created_at', 'DESC']], transaction });
    if (recent) throw Object.assign(fail('You can request one export a day. Download the latest one, or try again later.', 429, 'DATA_EXPORT_RATE_LIMITED'), { retry_at: new Date(+recent.created_at + DAY) });
    const created = await models().DataExport.create({ kind, organization_id: kind === 'organization' ? organizationId : null, requested_by_user_id: actor.user_id }, { transaction });
    if (kind === 'organization') await audit(actor, organizationId, 'organization.data_export_requested', created.export_id, transaction);
    else await identityAudit(actor, 'account.data_export_requested', created.export_id, transaction);
    return created;
  });
  kick();
  return view(row);
}
async function audit(actor, organizationId, action, exportId, transaction) {
  const recorded = await require('../utils/audit').organizationActor(organizationId, actor, {}, transaction);
  await models().AuditLog.create({ organization_id: organizationId, actor_user_id: recorded.actor_user_id, actor_name: actor.email, action, target_type: 'DataExport', target_id: exportId, changes: recorded.changes }, { transaction });
}

// The latest exports, and when the next one can be requested (null: now).
const identityAudit = (actor, action, exportId, transaction) => models().IdentityAuditLog.create({ actor_user_id: actor.user_id, actor_name: actor.email, action, target_type: 'DataExport', target_id: exportId, changes: {} }, { transaction });

async function list(actor, { kind, organizationId }) {
  if (kind === 'organization') await requireOwner(actor.user_id, organizationId);
  const { DataExport, User } = models();
  const scope = scopeOf({ kind, organizationId, userId: actor.user_id });
  const counted = await DataExport.findOne({ where: { ...scope, status: { [Op.ne]: 'failed' }, created_at: { [Op.gt]: new Date(Date.now() - DAY) } }, order: [['created_at', 'DESC']] });
  const rows = await DataExport.findAll({ where: scopeOf({ kind, organizationId, userId: actor.user_id }), order: [['created_at', 'DESC']], limit: 5, include: kind === 'organization' ? [{ model: User.unscoped(), as: 'requester', attributes: ['user_id', 'email', 'first_name', 'last_name'] }] : [] });
  return { exports: rows.map(view), next_request_at: counted ? new Date(+counted.created_at + DAY) : null };
}

// A short-lived link to the ZIP, for a signed-in owner (or the person themselves).
async function downloadUrl(actor, { kind, organizationId, exportId }) {
  if (!isUUID(exportId)) throw fail('Export not found', 404, 'DATA_EXPORT_NOT_FOUND');
  if (kind === 'organization') await requireOwner(actor.user_id, organizationId);
  const row = await models().DataExport.findOne({ where: { export_id: exportId, ...scopeOf({ kind, organizationId, userId: actor.user_id }) } });
  if (!row) throw fail('Export not found', 404, 'DATA_EXPORT_NOT_FOUND');
  if (row.status !== 'ready' || +row.expires_at <= Date.now()) throw fail(row.status === 'expired' || row.status === 'ready' ? 'This export has expired. Request a new one.' : 'This export isn\'t ready yet.', 409, 'DATA_EXPORT_UNAVAILABLE');
  const [url] = await bucket().file(row.object_name).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + DOWNLOAD_URL_SECONDS * 1000, responseDisposition: `attachment; filename="${path.posix.basename(row.object_name)}"` });
  if (kind === 'organization') await audit(actor, organizationId, 'organization.data_export_downloaded', row.export_id);
  else await identityAudit(actor, 'account.data_export_downloaded', row.export_id);
  return { url, expires_in: DOWNLOAD_URL_SECONDS };
}

// Exports are built one at a time in this process, so only one export's data is in memory at once.
// Kicks while a run is already waiting collapse into it, so the chain doesn't grow.
let queue = Promise.resolve();
let waiting = false;
function kick() {
  if (waiting) return queue;
  waiting = true;
  queue = queue.then(() => { waiting = false; return runWithoutTenant(processPending); }).catch((error) => console.error('Data export queue failed:', error.message));
  return queue;
}
async function processPending() {
  const { DataExport } = models();
  // Exports a crash left half-built start again.
  await DataExport.update({ status: 'pending', started_at: null }, { where: { status: 'running', started_at: { [Op.lt]: new Date(Date.now() - STALE_RUNNING_MS) } } });
  for (;;) {
    const next = await DataExport.findOne({ where: { status: 'pending' }, order: [['created_at', 'ASC']] });
    if (!next) return;
    const [claimed] = await DataExport.update({ status: 'running', started_at: new Date() }, { where: { export_id: next.export_id, status: 'pending' } });
    if (claimed) await build(next.export_id);
  }
}

async function build(exportId, { db = database(), storage = bucket(), notify = deliver } = {}) {
  const { DataExport } = models();
  const row = await DataExport.findByPk(exportId);
  if (!row) return;
  // An organization deleted after the export was requested gets no export.
  if (row.kind === 'organization') {
    const organization = await models().Organization.findByPk(row.organization_id, { attributes: ['status'] });
    if (!organization || organization.status === 'archived') { await row.update({ status: 'failed', completed_at: new Date(), failure_code: 'ORGANIZATION_DELETED' }); return; }
  }
  const owner = row.kind === 'organization' ? `organizations/${row.organization_id}` : `users/${row.requested_by_user_id}`;
  const objectName = `${owner}/exports/stechad-export-${new Date().toISOString().slice(0, 10)}-${row.export_id.slice(0, 8)}.zip`;
  try {
    const data = row.kind === 'organization' ? await collectOrganization(db, row.organization_id) : await collectPersonal(db, row.requested_by_user_id);
    const target = storage.file(objectName);
    const openFile = async (name) => { const file = storage.file(name); return (await file.exists())[0] ? file.createReadStream() : null; };
    await writeArchive({ ...data, openFile }, target.createWriteStream({ resumable: false, contentType: 'application/zip', metadata: { cacheControl: 'private, no-store' } }));
    const [metadata] = await target.getMetadata();
    await row.update({ status: 'ready', object_name: objectName, size_bytes: Number(metadata.size) || 0, completed_at: new Date(), expires_at: new Date(Date.now() + LINK_DAYS * DAY), failure_code: null });
    await notify(row, data.title).catch((error) => console.error('Data export notice failed:', error.message));
  } catch (error) {
    console.error('Data export failed:', row.export_id, error.message);
    await storage.file(objectName).delete({ ignoreNotFound: true }).catch(() => {});
    await row.update({ status: 'failed', completed_at: new Date(), failure_code: String(error.code || 'EXPORT_FAILED').slice(0, 60) });
  }
}

// Organization exports: an email and an in-app notice to every active owner, since any of them can
// download it. Personal exports: an email to the person.
async function deliver(row, title) {
  const { User, Organization, OrganizationMembership, Notification } = models();
  const organization = row.organization_id ? await Organization.findByPk(row.organization_id, { attributes: ['name'] }) : null;
  const people = organization
    ? (await OrganizationMembership.findAll({ where: { organization_id: row.organization_id, membership_role: 'owner', status: 'active' }, include: [{ model: User.unscoped(), as: 'user', attributes: ['user_id', 'email', 'first_name'] }] })).map((membership) => membership.user).filter(Boolean)
    : [await User.unscoped().findByPk(row.requested_by_user_id, { attributes: ['user_id', 'email', 'first_name'] })].filter(Boolean);
  const page = organization ? '/organization/settings' : '/settings';
  const origin = require('./talentPreview').appOrigin() || '';
  const expiresOn = row.expires_at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  for (const user of people) {
    if (organization) await Notification.create({ organization_id: row.organization_id, user_id: user.user_id, title: 'Your data export is ready', message: `Download ${organization.name}'s data from Organization settings before ${expiresOn}.`, type: 'success', action_url: page, metadata: { kind: 'data_export.ready', export_id: row.export_id } });
    await require('../utils/sendEmail')({
      to: user.email,
      subject: organization ? `${organization.name}'s data export is ready` : 'Your data export is ready',
      htmlFilePath: path.join(__dirname, '..', 'templates', 'dataExportReady.html'),
      replacements: { firstName: escapeHtml(user.first_name || 'there'), title: escapeHtml(title), link: escapeHtml(`${origin}${page}`), expiresOn, place: organization ? 'Organization settings' : 'Account settings' },
    }).catch((error) => console.error('Data export email failed:', error.message));
  }
}

// Every minute: build anything waiting, and remove downloads past their 7 days.
async function expire({ storage = bucket() } = {}) {
  const { DataExport } = models();
  const rows = await DataExport.findAll({ where: { status: 'ready', expires_at: { [Op.lte]: new Date() } }, limit: 50 });
  for (const row of rows) {
    await storage.file(row.object_name).delete({ ignoreNotFound: true }).catch((error) => console.error('Data export clean-up failed:', error.message));
    await row.update({ status: 'expired', object_name: null });
  }
  return rows.length;
}
function startScheduler() {
  const tick = () => runWithoutTenant(async () => { try { await expire(); await kick(); } catch (error) { console.error('Data export scheduler failed:', error.message); } });
  const timer = setInterval(tick, 60000); timer.unref(); void tick(); return timer;
}

module.exports = { database, ORGANIZATION_AREAS, PERSONAL_AREAS, SECRET_COLUMN, LINK_DAYS, cleanRow, toCell, writeArchive, collectOrganization, collectPersonal, request, list, downloadUrl, build, expire, kick, startScheduler };
