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

async function effectivePermissions(user, { transaction } = {}) {
  if (process.env.PRODUCT_ACCESS_ENFORCED === "true") {
    const { peekTenantContext, revalidateTenantContext } = require('../services/tenantContext');
    const context = peekTenantContext();
    if (!context) return []; // Global identity has no HR authority.
    const latest = await revalidateTenantContext(context, { transaction });
    // Some internal callers evaluate another HR member in the selected org.
    let access;
    if (latest.userId === user.user_id) access = { role: latest.role, profile: latest.hrProfile };
    else {
      try { access = await require('../services/productAccess').requireHRAccess({ userId: user.user_id, organizationId: latest.organizationId, transaction }); }
      catch (error) { if (error.status === 403 && ['MEMBERSHIP_UNAVAILABLE','PRODUCT_ACTIVATION_REQUIRED','PRODUCT_ASSIGNMENT_REQUIRED','PRODUCT_ROLE_UNAVAILABLE','PRODUCT_PROFILE_UNAVAILABLE'].includes(error.code)) return []; throw error; }
    }
    if (!access.role.permissions_managed) return [];
    const personal = (access.profile.workforce_permissions || []).map(normalizePermission).filter((key) => catalog.some((entry) => entry.permission_key === key));
    return require('../services/hrProductPermissions').normalizeProductPermissions([...new Set([...access.role.permission_keys, ...personal])]);
  }
  if (getRoleKey(user) === "super_admin") return ["*"];
  const { RolePermission } = require("../services/hrModels");
  const role = getRoleKey(user);
  const configured = await RolePermission.findAll({ transaction });
  const roleKeys = catalog.filter((fallback) => {
    const row = configured.find((p) => p.permission_key === fallback.permission_key);
    return ["admin", "project_manager", "staff"].includes(role) && Boolean((row || fallback)[role]);
  }).map((p) => p.permission_key);
  // Preserve the existing talent expense entitlement, while honoring individual grants.
  if (role === "talent") roleKeys.push("submit_expenses");
  if (require("./roleUtils").isCustomRole(user)) {
    const currentRole = await require("../services/hrModels").Role.findByPk(user.role_id || user.role.role_id, { transaction });
    roleKeys.push(...(currentRole?.permission_keys || []).map(normalizePermission));
  }
  return [...new Set([...roleKeys, ...(user.workforce_permissions || []).map(normalizePermission)])]
    .filter((key) => catalog.some((p) => p.permission_key === key));
}

async function hasPermission(user, key, options) {
  const permissions = await effectivePermissions(user, options);
  return permissions.includes("*") || permissions.includes(normalizePermission(key));
}

async function hasHRCapability(user, key, legacyRoles = [], options) {
  return process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? hasPermission(user, key, options) : legacyRoles.includes(getRoleKey(user));
}
module.exports = { catalog, normalizePermission, normalizeGrants, effectivePermissions, hasPermission, hasHRCapability };
