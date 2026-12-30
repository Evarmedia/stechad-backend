// The catalog of platform permissions and the roles every platform starts with.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { PAGES, PERMISSIONS, ASSIGNABLE, ROLES, withNeeds, permissionsOf } = require('../services/platformCatalog');
const role = (key) => ROLES.find((entry) => entry.role_key === key).permission_keys;

test('sales works on demo requests and reads organizations and plans, nothing else', () => {
  assert.deepEqual([...role('platform_sales')].sort(), ['platform.organizations.read', 'platform.plans.read', 'platform.sales.manage', 'platform.sales.read']);
});
test('every permission the routes ask for is in the catalog, once', () => {
  assert.equal(new Set(PERMISSIONS).size, PERMISSIONS.length);
  const asked = [...readFileSync(require.resolve('../routes/platformRoutes'), 'utf8').matchAll(/'(platform\.[a-z]+\.[a-z]+)'/g)].map((match) => match[1]).filter((key) => key !== 'platform.access.denied');
  assert.ok(asked.length > 30); for (const key of asked) assert.ok(PERMISSIONS.includes(key), key);
  for (const { needs = [], key } of PAGES.flatMap((page) => page.permissions)) for (const need of needs) assert.ok(ASSIGNABLE.includes(need), `${key} needs ${need}`);
});
test('a role gets what its choices need, and never the right to manage roles', () => {
  assert.deepEqual(withNeeds(['platform.billing.manage']), ['platform.plans.read', 'platform.billing.read', 'platform.billing.manage', 'platform.organizations.read']);
  assert.deepEqual(permissionsOf({ role_key: 'custom_x', permission_keys: ['platform.grants.manage', 'platform.gone.read', 'platform.ai.read'] }), ['platform.ai.read']);
  assert.deepEqual(permissionsOf({ role_key: 'platform_super_admin', permission_keys: [] }), [...PERMISSIONS], 'a super admin always has everything');
  for (const entry of ROLES) if (entry.role_key !== 'platform_super_admin') {
    assert.ok(!entry.permission_keys.some((key) => key.startsWith('platform.grants.')), entry.role_key);
    assert.deepEqual(withNeeds(entry.permission_keys), ASSIGNABLE.filter((key) => entry.permission_keys.includes(key)), `${entry.role_key} has what it needs`);
  }
});
