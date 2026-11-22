// Finite capabilities describe the existing HR application, never future products.
const workforce = require('../utils/workforcePermissionCatalog');
const surfaces = {
  super_admin: ['hr.super_admin', 'hr.admin'],
  admin: ['hr.admin'], project_manager: ['hr.project_manager'], talent: ['hr.talent'], staff: ['hr.staff'],
};
const common = ['hr.chat.contacts_workforce'];
const resources = {
  super_admin: ['hr.recruitment', 'hr.recruitment.manage_all', 'hr.analytics', 'hr.referrals.manage', 'hr.projects.manage_all', 'hr.projects.manage_assigned', 'hr.users.manage_protected', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_all', ...common],
  admin: ['hr.recruitment', 'hr.recruitment.manage_all', 'hr.analytics', 'hr.referrals.manage', 'hr.projects.manage_all', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_all', ...common],
  project_manager: ['hr.recruitment', 'hr.projects.manage_assigned', 'hr.files.recruitment.read', 'hr.chat.manage_groups', 'hr.chat.contacts_project_manager'],
  staff: common, talent: [],
};
const capabilityKeys = [...new Set([...Object.values(surfaces).flat(), ...Object.values(resources).flat()])];
const catalog = Object.freeze([...workforce.map(({ permission_key, name }) => ({ permission_key, name })), ...capabilityKeys.map((permission_key) => ({ permission_key, name: permission_key.replace(/^hr\./, '').replaceAll(/[._]/g, ' ') }))]);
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
const templateRoles = ['super_admin', 'admin', 'project_manager', 'talent', 'staff'].map((role_key) => ({ template_key: role_key, role_key, name: { super_admin: 'Super Admin', admin: 'Admin', project_manager: 'Project Manager', talent: 'Talent', staff: 'Staff' }[role_key], description: null, permission_keys: legacyRolePermissions(role_key) }));
module.exports = { catalog, normalizeProductPermissions, legacyRolePermissions, templateRoles };
