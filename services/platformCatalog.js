// This fixed catalog is independent of tenant HR roles and token claims.
const PERMISSIONS = Object.freeze([
  'platform.organizations.read', 'platform.organizations.manage',
  'platform.users.read', 'platform.users.manage',
  'platform.grants.read', 'platform.grants.manage', 'platform.audit.read',
  'platform.products.read', 'platform.products.manage', 'platform.products.provision',
  'platform.billing.read', 'platform.billing.manage', 'platform.billing.provision',
  'platform.support.read', 'platform.support.request',
  'platform.sales.read', 'platform.sales.manage',
  'platform.ai.read', 'platform.ai.manage',
  'platform.payroll.read', 'platform.payroll.manage',
  'platform.holidays.read', 'platform.holidays.manage',
]);
const ROLES = Object.freeze([
  { role_id: '41ad1710-482c-4000-8000-000000000001', role_key: 'platform_super_admin', name: 'Platform super admin', permission_keys: [...PERMISSIONS] },
  { role_id: '41ad1710-482c-4000-8000-000000000002', role_key: 'platform_operator', name: 'Platform operator', permission_keys: PERMISSIONS.filter((key) => !key.startsWith('platform.grants.') && !['platform.products.manage', 'platform.billing.manage', 'platform.ai.manage', 'platform.payroll.manage', 'platform.holidays.manage'].includes(key)) },
  { role_id: '41ad1710-482c-4000-8000-000000000003', role_key: 'platform_viewer', name: 'Platform viewer', permission_keys: PERMISSIONS.filter((key) => key.endsWith('.read') && key !== 'platform.grants.read') },
]);
module.exports = { PERMISSIONS, ROLES };
