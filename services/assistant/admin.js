// Organization admin helpers for the Assistant (chunk 13a): explain access from our role and permission
// records (#33), and explain the audit log (#34). Read-only: the AI words the answer, the records decide.
const { Op } = require('sequelize');
const { hasHRCapability, effectivePermissions } = require('../../utils/permissions');
const { catalog, legacyRolePermissions } = require('../hrProductPermissions');
const { SECRET_COLUMN } = require('../dataExport');

const fail = (message) => Object.assign(new Error(message), { status: 409 }); // the AI reads it and tells the person
const fullName = (user) => `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email || 'Unnamed person';
const label = (key) => key === '*' ? 'Everything' : catalog.find((entry) => entry.permission_key === key)?.name || key;
const isAdmin = (actor) => hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']);
// The Roles page is for super admins only; other HR admins change role permissions on Workforce's Permissions tab.
const rolesPage = async (actor) => await hasHRCapability(actor, 'hr.super_admin', ['super_admin']) ? '/admin/roles' : '/admin/workforce?tab=permissions';
const AUDIT_DAYS = 90, AUDIT_MAX = 50;

async function rolePermissions(role, configured) {
  return role.permissions_managed ? role.permission_keys || [] : legacyRolePermissions(role, configured);
}

// Active people this actor may ask about: HR admins anyone, others only themselves.
async function findPerson(actor, person, admin) {
  const { User } = require('../hrModels');
  const wanted = String(person || '').trim().toLowerCase();
  const self = !wanted || ['me', 'myself', 'i', 'mine'].includes(wanted) || wanted === fullName(actor).toLowerCase();
  if (self) return User.findByPk(actor.user_id);
  if (!admin) throw fail('You can ask about your own access. People who administer HR can ask about anyone in the organization.');
  const people = await User.findAll({ where: { is_active: true } });
  const exact = people.filter((user) => fullName(user).toLowerCase() === wanted || String(user.email).toLowerCase() === wanted);
  const matches = exact.length ? exact : people.filter((user) => fullName(user).toLowerCase().includes(wanted));
  if (matches.length > 1) throw fail(`More than one person matches: ${matches.slice(0, 5).map(fullName).join(', ')}. Which one?`);
  if (!matches.length) throw fail(`No active person in this organization matches "${person}".`);
  return matches[0];
}

async function access(actor, { person, role } = {}) {
  const { Role, RolePermission, User } = require('../hrModels');
  const admin = await isAdmin(actor);
  const configured = await RolePermission.findAll();
  const describeRole = async (row) => ({ name: row.name, key: row.role_key, permissions: (await rolePermissions(row, configured)).map(label) });
  const page = admin ? await rolesPage(actor) : null;
  const data = { asker_is_hr_admin: admin, roles_page: page };

  if (role) {
    const wanted = String(role).trim().toLowerCase();
    const rows = await Role.findAll();
    const found = rows.find((row) => row.name.toLowerCase() === wanted || row.role_key === wanted) || rows.find((row) => row.name.toLowerCase().includes(wanted));
    if (!found) throw fail(`There is no "${role}" role. Roles here: ${rows.map((row) => row.name).join(', ')}.`);
    data.role = await describeRole(found);
  }
  if (person || !role) {
    const user = await findPerson(actor, person, admin);
    const own = await effectivePermissions(user);
    data.person = { name: user.user_id === actor.user_id ? 'you' : fullName(user), role: user.role?.name || null, permissions: own.map(label) };
  }
  if (admin && !role && !person) {
    // "Who can approve expenses?" needs every role and how many people hold it.
    const [rows, counts] = await Promise.all([Role.findAll(), User.findAll({ where: { is_active: true }, attributes: ['user_id', 'role_id'] })]);
    data.roles = await Promise.all(rows.filter((row) => row.role_key !== 'super_admin').map(async (row) => ({ ...await describeRole(row), people: counts.filter((user) => user.role_id === row.role_id).length })));
  }
  return { data, ...(admin ? { link: { label: 'Open roles and permissions', path: page } } : {}) };
}

// Secret-looking fields never leave the server; long values are cut.
function cleanChanges(value, depth = 0) {
  if (value == null || typeof value !== 'object') return typeof value === 'string' && value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (depth > 3) return '…';
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => cleanChanges(entry, depth + 1));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_COLUMN.test(key)).map(([key, entry]) => [key, cleanChanges(entry, depth + 1)]));
}

async function audit(actor, { person, action, from, to } = {}) {
  if (!await isAdmin(actor)) throw fail('Only people who administer HR can read the audit log.');
  const { AuditLog, User } = require('../hrModels');
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !day.test(from)) || (to && !day.test(to))) throw fail('Dates must be YYYY-MM-DD.');
  const earliest = new Date(Date.now() - AUDIT_DAYS * 86400000);
  const start = from && new Date(`${from}T00:00:00Z`) > earliest ? new Date(`${from}T00:00:00Z`) : earliest;
  const where = { occurred_at: { [Op.gte]: start, ...(to ? { [Op.lt]: new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000) } : {}) } };
  if (action) where.action = { [Op.iLike]: `%${String(action).trim().replace(/[%_\\]/g, '').replace(/\s+/g, '%')}%` };
  if (person) {
    const user = await findPerson(actor, person, true);
    where[Op.or] = [{ actor_user_id: user.user_id }, { target_id: user.user_id }];
  }
  const rows = await AuditLog.findAll({ where, order: [['occurred_at', 'DESC']], limit: AUDIT_MAX });
  const ids = [...new Set(rows.flatMap((row) => [row.actor_user_id, row.target_id]).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id))))];
  const names = new Map((ids.length ? await User.findAll({ where: { user_id: ids }, attributes: ['user_id', 'first_name', 'last_name', 'email'] }) : []).map((user) => [user.user_id, fullName(user)]));
  return {
    data: {
      period: `${start.toISOString().slice(0, 10)} to ${to || 'today'} (the Assistant reads the last ${AUDIT_DAYS} days)`,
      shown: rows.length, more_exist: rows.length === AUDIT_MAX,
      entries: rows.map((row) => ({ when: row.occurred_at, action: row.action, by: names.get(row.actor_user_id) || row.actor_name || 'System', target: names.get(row.target_id) || row.target_type, outcome: row.outcome, changes: cleanChanges(row.changes) })),
    },
    link: { label: 'Open audit logs', path: '/admin/audit-logs' },
  };
}

module.exports = { rolesPage, access, audit, cleanChanges, AUDIT_DAYS, AUDIT_MAX };
