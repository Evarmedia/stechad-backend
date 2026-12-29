// Bulk staff import (chunk 13c, #36). The browser reads the CSV or Excel file and sends rows; the file is never
// uploaded. Four calls, in order:
//   columns(actor, { columns }, ctx)  -> which column is which field: one AI request, or header matching without AI
//   check(actor, { rows }, ctx)       -> every row Ready, Will skip or Fix, with the reason; changes nothing
//   send(actor, { rows, create_departments }, ctx) -> up to 25 rows: re-checked, then sent as normal HR invitations
//   finish(actor, { totals }, ctx)    -> one audit entry with the counts
// Rows are field-keyed: { email, first_name, last_name, role, department, job_title }. Invitations last 7 days.
const { Op } = require('sequelize');
const ai = require('./ai');
const { normalizeEmail, emailWhere } = require('../utils/email');
const { hasPermission } = require('../utils/permissions');

const MAX_ROWS = 100, BATCH = 25, EXPIRES_HOURS = 7 * 24, MAX_TEXT = 100;
const FIELDS = [
  ['email', 'Email address (required)'], ['first_name', 'First name'], ['last_name', 'Last name'],
  ['full_name', 'Full name (split into first and last name)'], ['role', 'HR role'], ['department', 'Department'], ['job_title', 'Job title'],
];
const FIELD_KEYS = FIELDS.map(([key]) => key);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// Header matching: works with AI off, and is the starting point the AI improves on.
const SYNONYMS = {
  email: ['email', 'emailaddress', 'workemail', 'mail', 'e-mail'], first_name: ['firstname', 'givenname', 'forename', 'first'],
  last_name: ['lastname', 'surname', 'familyname', 'last'], full_name: ['name', 'fullname', 'employee', 'employeename', 'staff', 'staffname'],
  role: ['role', 'hrrole', 'accessrole', 'userrole'], department: ['department', 'dept', 'team', 'unit', 'division'],
  job_title: ['jobtitle', 'title', 'position', 'designation', 'jobrole'],
};
const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z]/g, '');
function byHeaders(headers) {
  const used = new Set();
  return headers.map((header) => {
    const field = Object.keys(SYNONYMS).find((key) => !used.has(key) && SYNONYMS[key].map(squash).includes(squash(header)));
    if (field) used.add(field);
    return field || '';
  });
}

// What the AI sees: headers and up to 3 sample values, emails and long numbers masked.
const mask = (value) => String(value ?? '').slice(0, 60).replace(/[^\s@]+@([^\s@]+)/g, '•••@$1').replace(/\d{6,}/g, '•••');
const task = {
  key: 'workforce_import_columns', slot: 'fast',
  system: 'You match spreadsheet columns to the fields of a staff import. Use the header and the sample values. Each field at most once; use full_name only when there are no separate first and last name columns. Leave a column empty ("") when it fits no field.',
  prompt: (input) => JSON.stringify(input),
  schema: { type: 'object', properties: { mapping: { type: 'array', items: { type: 'object', properties: { column: { type: 'integer' }, field: { type: 'string', enum: ['', ...FIELD_KEYS] } }, required: ['column', 'field'] } } }, required: ['mapping'] },
};

async function columns(actor, { columns: list } = {}, { organizationId }) {
  await requireStaffManagement(actor);
  if (!Array.isArray(list) || !list.length || list.length > 50 || list.some((column) => !column || typeof column.header !== 'string')) throw fail('Send the file\'s column headers (up to 50).');
  const headers = list.map((column) => column.header.slice(0, 100));
  const guess = byHeaders(headers);
  try {
    const answer = await ai.run(task, { fields: FIELDS.map(([key, label]) => ({ key, label })), columns: list.map((column, index) => ({ column: index, header: headers[index], samples: (Array.isArray(column.samples) ? column.samples : []).slice(0, 3).map(mask) })) }, { organizationId, userId: actor.user_id });
    const mapping = headers.map(() => '');
    const taken = new Set();
    for (const { column, field } of answer.mapping) if (field && Number.isInteger(column) && column >= 0 && column < headers.length && !taken.has(field) && !mapping[column]) { mapping[column] = field; taken.add(field); }
    return { mapping, source: 'ai' };
  } catch (error) {
    // No AI (plan, switch, cap or a provider failure): header matching still fills what it can.
    return { mapping: guess, source: 'headers', note: error.status ? error.message : 'The AI could not suggest columns, so headers were matched by name.' };
  }
}

const text = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value == null ? '' : String(value).trim();
function normalize(row) {
  const values = Object.fromEntries(['email', 'first_name', 'last_name', 'role', 'department', 'job_title'].map((key) => [key, text(row?.[key])]));
  if (!values.first_name && !values.last_name && text(row?.full_name)) {
    const parts = text(row.full_name).split(' ');
    values.first_name = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0];
    values.last_name = parts.length > 1 ? parts.at(-1) : '';
  }
  values.email = normalizeEmail(values.email) || '';
  return values;
}

// Everything a row is checked against, loaded once per call.
async function context(actor, organizationId, emails) {
  const { Role, Department } = require('./hrModels');
  const { User, OrganizationMembership, Invite } = require('../models');
  const [roles, departments, users, invites, protectedAllowed] = await Promise.all([
    Role.findAll({ attributes: ['role_id', 'role_key', 'name', 'permission_keys'] }),
    Department.findAll({ attributes: ['department_id', 'name', 'code'] }),
    emails.length ? User.unscoped().findAll({ where: { [Op.or]: emails.map((email) => emailWhere(email)) }, paranoid: false, attributes: ['user_id', 'email', 'is_active', 'deleted_at'] }) : [],
    emails.length ? Invite.unscoped().findAll({ where: { organization_id: organizationId, status: 'pending', expires_at: { [Op.gt]: new Date() } }, attributes: ['email'] }) : [],
    process.env.PRODUCT_ACCESS_ENFORCED !== 'true' || hasPermission(actor, 'hr.users.manage_protected'),
  ]);
  const members = users.length ? await OrganizationMembership.findAll({ where: { organization_id: organizationId, user_id: users.map((user) => user.user_id), status: 'active' }, attributes: ['user_id'] }) : [];
  return {
    roles: roles.filter((role) => role.role_key !== 'super_admin'), departments,
    users: new Map(users.map((user) => [normalizeEmail(user.email), user])), members: new Set(members.map((row) => row.user_id)),
    invited: new Set(invites.map((invite) => normalizeEmail(invite.email))), protectedAllowed: await protectedAllowed,
  };
}
const isProtected = (role) => process.env.PRODUCT_ACCESS_ENFORCED === 'true' && require('./hrProductPermissions').isProtectedRole(role);

// Names win over keys, so a role renamed to another role's old name still matches what the sheet says. Blank is always the staff role.
function pickRole(text, roles) {
  const wanted = text.toLowerCase();
  return roles.find((role) => wanted && role.name.toLowerCase() === wanted) || roles.find((role) => role.role_key === (wanted || 'staff').replace(/\s+/g, '_'));
}

function checkRow(values, known, seen) {
  const out = (status, reason) => ({ status, reason, values });
  if (!values.email) return out('fix', 'Email address is missing.');
  if (values.email.length > 254 || !EMAIL.test(values.email)) return out('fix', `"${values.email}" isn't a valid email address.`);
  if (seen.has(values.email)) return out('skip', 'This email appears earlier in the file.');
  seen.add(values.email);
  for (const key of ['first_name', 'last_name', 'job_title', 'department', 'role']) if (values[key].length > MAX_TEXT) return out('fix', `${key.replace('_', ' ')} is longer than ${MAX_TEXT} characters.`);
  const role = pickRole(values.role, known.roles);
  if (!role) return out('fix', `There is no "${values.role}" role. Roles: ${known.roles.map((entry) => entry.name).join(', ')}.`);
  if (isProtected(role) && !known.protectedAllowed) return out('fix', `You can't invite people with the ${role.name} role.`);
  values.role = role.name;
  const department = values.department && known.departments.find((entry) => entry.name.toLowerCase() === values.department.toLowerCase());
  if (department) values.department = department.name;
  const user = known.users.get(values.email);
  if (user && (!user.is_active || user.deleted_at)) return out('skip', 'This account is unavailable.');
  if (user && known.members.has(user.user_id)) return out('skip', 'Already a member of this organization.');
  if (known.invited.has(values.email)) return out('skip', 'An invitation is already waiting for this person.');
  return { ...out('ready', ''), role_id: role.role_id, department_id: department?.department_id || null, new_department: Boolean(values.department && !department) };
}

const requireStaffManagement = async (actor) => { if (!await hasPermission(actor, 'manage_staff')) throw fail('You need the Manage staff permission to import people.', 403); };
const requireRows = (rows, max) => {
  if (!Array.isArray(rows) || !rows.length) throw fail('There are no rows to import.');
  if (rows.length > max) throw fail(`Import up to ${max} rows at a time.`);
};

async function check(actor, { rows } = {}, { organizationId }) {
  await requireStaffManagement(actor);
  requireRows(rows, MAX_ROWS);
  const values = rows.map(normalize);
  const known = await context(actor, organizationId, [...new Set(values.map((row) => row.email).filter((email) => EMAIL.test(email)))]);
  const seen = new Set();
  const results = values.map((row) => checkRow(row, known, seen)).map(({ status, reason, values: checked, new_department: added }) => ({ status, reason, values: checked, ...(added ? { new_department: true } : {}) }));
  const count = (status) => results.filter((row) => row.status === status).length;
  return { rows: results, summary: { ready: count('ready'), skip: count('skip'), fix: count('fix'), new_departments: [...new Set(results.filter((row) => row.new_department).map((row) => row.values.department))] } };
}

// A unique department code from its name: OPERATIONS -> OPER, then OPER2, OPER3...
function codeFor(name, taken) {
  const base = (name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'DEPT');
  let code = base;
  for (let n = 2; taken.has(code); n += 1) code = `${base}${n}`;
  taken.add(code);
  return code;
}

async function send(actor, { rows, create_departments: createDepartments = true } = {}, { organizationId }) {
  await requireStaffManagement(actor);
  requireRows(rows, BATCH);
  const invitations = require('./organizationInvitations');
  const { Department } = require('./hrModels');
  const values = rows.map(normalize);
  const known = await context(actor, organizationId, [...new Set(values.map((row) => row.email).filter((email) => EMAIL.test(email)))]);
  const codes = new Set(known.departments.map((entry) => entry.code));
  const seen = new Set(), created = [], results = [];
  for (const row of values) {
    const checked = checkRow(row, known, seen);
    if (checked.status !== 'ready') { results.push({ status: checked.status === 'skip' ? 'skipped' : 'failed', reason: checked.reason, email: row.email }); continue; }
    try {
      let departmentId = checked.department_id;
      if (checked.new_department && createDepartments) {
        const made = await Department.create({ name: row.department, code: codeFor(row.department, codes) });
        known.departments.push(made); created.push(made.name); departmentId = made.department_id;
      }
      const result = await invitations.createInvitation({ actor, organizationId, authority: 'hr', expiresInHours: EXPIRES_HOURS, input: { email: row.email, first_name: row.first_name || null, last_name: row.last_name || null, role_id: checked.role_id, department_id: departmentId, job_title: row.job_title || null } });
      await invitations.sendInvitation(result);
      known.invited.add(row.email);
      results.push({ status: 'sent', reason: '', email: row.email });
    } catch (error) {
      if (!error.status) console.error('Workforce import row failed:', error.name, error.message);
      results.push({ status: 'failed', reason: error.status ? error.message : 'The invitation could not be sent. Try this row again.', email: row.email });
    }
  }
  return { rows: results, departments_created: created };
}

async function finish(actor, { totals } = {}, { organizationId }) {
  await requireStaffManagement(actor);
  const keys = ['rows', 'sent', 'skipped', 'failed', 'departments_created'];
  if (!totals || keys.some((key) => !Number.isInteger(totals[key]) || totals[key] < 0 || totals[key] > MAX_ROWS)) throw fail('Send the import totals.');
  await require('../utils/audit').recordAudit({ action: 'workforce.import', target_type: 'Organization', target_id: organizationId, actor, organizationId, changes: Object.fromEntries(keys.map((key) => [key, totals[key]])) });
  return { recorded: true };
}

module.exports = { columns, check, send, finish, byHeaders, mask, normalize, pickRole, codeFor, task, FIELDS, MAX_ROWS, BATCH, EXPIRES_HOURS };
