const { getRoleKey } = require("./roleUtils");

const catalog = require('./workforcePermissionCatalog');

const normalizePermission = (key) => key === "create_project" ? "create_projects" : key;
const normalizeGrants = (values) => {
  if (!Array.isArray(values) || values.some((v) => typeof v !== "string"))
    throw Object.assign(new Error("Permissions must be an array of permission keys"), { status: 400 });
  const keys = [...new Set(values.map(normalizePermission))];
  if (keys.some((key) => !catalog.some((p) => p.permission_key === key)))
    throw Object.assign(new Error("Unknown permission key"), { status: 400 });
  return keys;
};

async function effectivePermissions(user) {
  if (getRoleKey(user) === "super_admin") return ["*"];
  const { RolePermission } = require("../services/hrModels");
  const role = getRoleKey(user);
  const configured = await RolePermission.findAll();
  const roleKeys = catalog.filter((fallback) => {
    const row = configured.find((p) => p.permission_key === fallback.permission_key);
    return ["admin", "project_manager", "staff"].includes(role) && Boolean((row || fallback)[role]);
  }).map((p) => p.permission_key);
  // Preserve the existing talent expense entitlement, while honoring individual grants.
  if (role === "talent") roleKeys.push("submit_expenses");
  if (require("./roleUtils").isCustomRole(user)) {
    const currentRole = await require("../services/hrModels").Role.findByPk(user.role_id || user.role.role_id);
    roleKeys.push(...(currentRole?.permission_keys || []).map(normalizePermission));
  }
  return [...new Set([...roleKeys, ...(user.workforce_permissions || []).map(normalizePermission)])]
    .filter((key) => catalog.some((p) => p.permission_key === key));
}

async function hasPermission(user, key) {
  const permissions = await effectivePermissions(user);
  return permissions.includes("*") || permissions.includes(normalizePermission(key));
}

module.exports = { catalog, normalizePermission, normalizeGrants, effectivePermissions, hasPermission };
