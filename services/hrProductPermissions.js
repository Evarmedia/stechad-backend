// Finite capabilities describe the existing HR application, never future products.
const workforce = require('../utils/workforcePermissionCatalog');
const surfaces = {
  super_admin: ['hr.super_admin', 'hr.admin'],
  admin: ['hr.admin'], project_manager: ['hr.project_manager'], talent: ['hr.talent'], staff: ['hr.staff'],
};
const common = ['hr.chat.contacts_workforce'];
const resources = {
  super_admin: ['hr.recruitment', 'hr.recruitment.manage_all', 'hr.analytics', 'hr.projects.manage_all', 'hr.projects.manage_assigned', 'hr.users.manage_protected', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_all', ...common],
  admin: ['hr.recruitment', 'hr.recruitment.manage_all', 'hr.analytics', 'hr.projects.manage_all', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_all', ...common],
  project_manager: ['hr.recruitment', 'hr.projects.manage_assigned', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_project_manager'],
  staff: common, talent: [],
};
const capabilityLabels = {
  'hr.super_admin': 'Manage HR roles and protected settings',
  'hr.admin': 'HR administration (broad workspace access)',
  'hr.project_manager': 'Workspace for assigned projects',
  'hr.talent': 'Workspace for jobs, applications and own projects',
  'hr.staff': 'Self-service workspace',
  'hr.recruitment': 'Recruitment workspace',
  'hr.recruitment.manage_all': 'Read and manage all recruitment records',
  'hr.analytics': 'Read organization-wide HR analytics',
  'hr.projects.manage_all': 'Read and manage all HR projects',
  'hr.projects.manage_assigned': 'Manage assigned HR projects',
  'hr.users.manage_protected': 'Manage protected HR accounts',
  'hr.files.recruitment.read': 'Read candidate CVs and recruitment files',
  'hr.chat.manage_groups': 'Create chat groups and manage owned groups',
  'hr.chat.contacts_all': 'Start conversations with all HR members',
  'hr.chat.contacts_workforce': 'Start conversations with workforce members (excludes the talent pool)',
  'hr.chat.contacts_project_manager': 'Start conversations with workforce and talent pool members',
  'hr.talent_page.manage': 'Manage the public talent page and its sign-ups',
  'hr.recruitment.publish': 'Publish jobs publicly',
  'hr.payroll.prepare': 'Prepare payroll: salaries, pay settings and bank changes',
  'hr.payroll.approve': 'Approve payroll and bank changes',
};
const catalog = Object.freeze([...workforce.map(({ permission_key, name }) => ({ permission_key, name })), ...Object.entries(capabilityLabels).map(([permission_key, name]) => ({ permission_key, name }))]);
// Handing out or taking away a role with one of these needs hr.users.manage_protected.
const PROTECTED = ['hr.super_admin', 'hr.users.manage_protected', 'hr.payroll.prepare', 'hr.payroll.approve'];
const isProtectedRole = (role) => Boolean(role?.permission_keys?.some((key) => PROTECTED.includes(key)));
function normalizeProductPermissions(values) {
  if (!Array.isArray(values) || values.length > catalog.length || values.some((value) => typeof value !== 'string' || !catalog.some((entry) => entry.permission_key === value))) throw Object.assign(new Error('Unknown HR permission key'), { status: 400, code: 'PRODUCT_PERMISSIONS_INVALID' });
  return [...new Set(values)].sort();
}
// Pass the saved organization RolePermission rows to preserve its exact matrix.
function legacyRolePermissions(role, configured = [], personal = []) {
  const key = typeof role === 'string' ? role : role.role_key;
  const known = Object.hasOwn(surfaces, key);
  const granular = workforce.filter((fallback) => {
    const row = configured.find((entry) => entry.permission_key === fallback.permission_key) || fallback;
    return key === 'super_admin' || (['admin', 'project_manager', 'staff'].includes(key) && Boolean(row[key])) || (key === 'talent' && fallback.permission_key === 'submit_expenses');
  }).map((entry) => entry.permission_key);
  return normalizeProductPermissions([...new Set([...(surfaces[known ? key : 'staff'] || []), ...(resources[known ? key : 'staff'] || []), ...granular, ...(!known ? role.permission_keys || [] : []), ...personal].map((value) => value === 'create_project' ? 'create_projects' : value))]);
}
const STANDARD_ROLES = ['super_admin', 'admin', 'project_manager', 'talent', 'staff'];
const templateRoles = STANDARD_ROLES.map((role_key) => ({ template_key: role_key, role_key, name: { super_admin: 'Super Admin', admin: 'Admin', project_manager: 'Manager', talent: 'Talent', staff: 'Staff' }[role_key], description: null, permission_keys: legacyRolePermissions(role_key) }));
module.exports = { catalog, isProtectedRole, normalizeProductPermissions, legacyRolePermissions, STANDARD_ROLES, templateRoles };
