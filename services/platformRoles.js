// The roles platform staff can hold: super admins create, rename, change and delete them. A change applies at the next
// request of everyone who holds the role, since what a role allows is read each time.
const { randomUUID } = require('node:crypto');
const { Op, fn, col, where: compare } = require('sequelize');
const { PlatformRole, PlatformRoleGrant } = require('../models');
const { PAGES, PERMISSIONS, ASSIGNABLE, ROLES, SUPER_ADMIN, withNeeds, builtIn, permissionsOf } = require('./platformCatalog');
const { fail, reason, audit } = require('./platformAuthorization');
const { mutate, uuid } = require('./platformAdministration');

const view = (role, holders = 0) => ({
  role_id: role.role_id, role_key: role.role_key, name: role.name, permission_keys: permissionsOf(role), holders,
  locked: role.role_key === SUPER_ADMIN, built_in: Boolean(builtIn(role)), updated_at: role.updated_at,
});
const holdersOf = (roleId, transaction) => PlatformRoleGrant.count({ where: { role_id: roleId, status: 'active' }, transaction });
async function list() {
  const [roles, grants] = await Promise.all([
    PlatformRole.findAll({ where: { deleted_at: null } }),
    PlatformRoleGrant.findAll({ where: { status: 'active' }, attributes: ['role_id'], raw: true }),
  ]);
  const place = (role) => { const index = ROLES.findIndex((entry) => entry.role_key === role.role_key); return index < 0 ? ROLES.length : index; };
  roles.sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name));
  return { roles: roles.map((role) => view(role, grants.filter((grant) => grant.role_id === role.role_id).length)), permissions: [...PERMISSIONS], pages: PAGES };
}
function nameOf(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 60 || !name.isWellFormed() || /\p{Cc}/u.test(name)) throw fail(400, 'PLATFORM_ROLE_NAME_INVALID', 'Enter a role name of 2 to 60 characters');
  return name;
}
function keysOf(value) {
  if (!Array.isArray(value) || !value.length || value.some((key) => !ASSIGNABLE.includes(key))) throw fail(400, 'PLATFORM_ROLE_PERMISSIONS_INVALID', 'Choose at least one thing this role can do');
  return withNeeds(value);
}
async function refuseTaken(name, transaction, exceptId) {
  const taken = await PlatformRole.count({ where: { [Op.and]: [compare(fn('lower', col('name')), name.toLowerCase()), { deleted_at: null, ...(exceptId ? { role_id: { [Op.ne]: exceptId } } : {}) }] }, transaction });
  if (taken) throw fail(409, 'PLATFORM_ROLE_NAME_TAKEN', 'Another role already has this name');
}
async function editable(req, transaction) {
  const role = await PlatformRole.findOne({ where: { role_id: uuid(req.params.roleId), deleted_at: null }, transaction, lock: transaction.LOCK.UPDATE });
  if (!role) throw fail(404, 'PLATFORM_ROLE_NOT_FOUND', 'This role no longer exists');
  if (role.role_key === SUPER_ADMIN) throw fail(409, 'PLATFORM_ROLE_LOCKED', 'The super admin role always has full access and cannot be changed');
  return role;
}
async function create(req) {
  const name = nameOf(req.body?.name), keys = keysOf(req.body?.permission_keys), why = reason(req.body?.reason);
  return mutate(req, 'platform.grants.manage', async (transaction) => {
    await refuseTaken(name, transaction);
    const id = randomUUID(), role = await PlatformRole.create({ role_id: id, role_key: `custom_${id}`, name, permission_keys: keys }, { transaction });
    await audit(req.identity, 'platform.role.created', 'PlatformRole', id, { role_name: name, added: keys, reason: why }, transaction);
    return { role: view(role) };
  });
}
async function update(req) {
  const name = nameOf(req.body?.name), keys = keysOf(req.body?.permission_keys), why = reason(req.body?.reason);
  return mutate(req, 'platform.grants.manage', async (transaction) => {
    const role = await editable(req, transaction), before = permissionsOf(role), previous = role.name;
    // Two people editing at once: the second must see the first one's change, or it would undo it silently.
    if (+new Date(req.body.updated_at) !== +new Date(role.updated_at)) throw fail(409, 'PLATFORM_ROLE_CHANGED', 'Someone else changed this role. Close this window and open it again');
    const added = keys.filter((key) => !before.includes(key)), removed = before.filter((key) => !keys.includes(key));
    if (name === previous && !added.length && !removed.length) throw fail(400, 'PLATFORM_ROLE_UNCHANGED', 'Change the name or what the role can do before saving');
    await refuseTaken(name, transaction, role.role_id);
    await role.update({ name, permission_keys: keys }, { transaction });
    await audit(req.identity, 'platform.role.updated', 'PlatformRole', role.role_id, { role_name: name, ...(name === previous ? {} : { previous_name: previous }), added, removed, reason: why }, transaction);
    return { role: view(role, await holdersOf(role.role_id, transaction)) };
  });
}
async function remove(req) {
  const why = reason(req.body?.reason);
  return mutate(req, 'platform.grants.manage', async (transaction) => {
    const role = await editable(req, transaction);
    if (builtIn(role)) throw fail(409, 'PLATFORM_ROLE_BUILT_IN', 'This role comes with the platform and cannot be deleted');
    const holders = await holdersOf(role.role_id, transaction);
    if (holders) throw fail(409, 'PLATFORM_ROLE_IN_USE', `${holders} ${holders === 1 ? 'person has' : 'people have'} this role. Take it away from them first`);
    await role.update({ deleted_at: new Date() }, { transaction });
    await audit(req.identity, 'platform.role.deleted', 'PlatformRole', role.role_id, { role_name: role.name, removed: permissionsOf(role), reason: why }, transaction);
    return { role_id: role.role_id };
  });
}
module.exports = { list, create, update, remove };
