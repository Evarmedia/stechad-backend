// What a platform role can allow, by page and in menu order. Independent of tenant HR roles and token claims.
// `needs`: what a choice can't work without; it is added whenever the choice is saved. `warning`: shown beside a risky one.
const PAGES = Object.freeze([
  { page: 'Products', permissions: [
    { key: 'platform.products.read', label: 'View products and role templates', needs: ['platform.organizations.read'] },
    { key: 'platform.products.provision', label: 'Turn products on or off for an organization', needs: ['platform.products.read'] },
    { key: 'platform.products.manage', label: 'Change products and publish role templates', needs: ['platform.products.read'], warning: 'Affects every organization.' },
  ] },
  { page: 'Demo requests', permissions: [
    { key: 'platform.sales.read', label: 'View requests' },
    { key: 'platform.sales.manage', label: 'Update requests, write notes and use the AI summary', needs: ['platform.sales.read'] },
  ] },
  { page: 'Plans and prices', permissions: [{ key: 'platform.plans.read', label: 'View plans and prices' }] },
  { page: 'Billing', permissions: [
    { key: 'platform.billing.read', label: "View payment providers and organizations' billing", needs: ['platform.plans.read', 'platform.organizations.read'] },
    { key: 'platform.billing.provision', label: "Suspend or change an organization's subscription", needs: ['platform.billing.read'], warning: 'Can stop a whole organization from working.' },
    { key: 'platform.billing.manage', label: 'Publish plans and prices, and switch payment providers', needs: ['platform.billing.read'], warning: 'Changes what customers pay.' },
  ] },
  { page: 'Support access', permissions: [
    { key: 'platform.support.read', label: 'View own support requests' },
    { key: 'platform.support.request', label: "Ask to open an organization's records", needs: ['platform.support.read', 'platform.organizations.read'], warning: "Shows customers' HR records once they approve." },
  ] },
  { page: 'AI', permissions: [
    { key: 'platform.ai.read', label: 'View AI settings and spending' },
    { key: 'platform.ai.manage', label: 'Change AI settings', needs: ['platform.ai.read'], warning: 'Affects every organization and what STECHAD spends.' },
  ] },
  { page: 'Payroll', permissions: [
    { key: 'platform.payroll.read', label: 'View payroll, wallet applications and wallets' },
    { key: 'platform.payroll.manage', label: 'Approve wallets, freeze them and change withdrawal accounts', needs: ['platform.payroll.read'], warning: "Controls customers' money and shows directors' documents." },
  ] },
  { page: 'Public holidays', permissions: [
    { key: 'platform.holidays.read', label: 'View public holidays' },
    { key: 'platform.holidays.manage', label: 'Add, change and remove public holidays', needs: ['platform.holidays.read'], warning: 'Changes the calendar of every organization.' },
  ] },
  { page: 'Organizations', permissions: [
    { key: 'platform.organizations.read', label: 'View organizations and accounts to watch' },
    { key: 'platform.organizations.manage', label: 'Suspend and restore organizations', needs: ['platform.organizations.read'], warning: 'Can stop a whole organization from working.' },
  ] },
  { page: 'Users', permissions: [
    { key: 'platform.users.read', label: 'View people and their email addresses' },
    { key: 'platform.users.manage', label: 'Suspend and restore accounts', needs: ['platform.users.read'], warning: 'Signs people out of everything.' },
  ] },
  { page: 'Audit log', permissions: [{ key: 'platform.audit.read', label: 'View the audit log' }] },
]);
// Never offered: whoever decides roles could give themselves everything, and copied addresses receive visitors' details.
const SUPER_ONLY = Object.freeze(['platform.grants.read', 'platform.grants.manage', 'platform.sales.settings']);
const ENTRIES = PAGES.flatMap((page) => page.permissions);
const ASSIGNABLE = Object.freeze(ENTRIES.map((entry) => entry.key));
const PERMISSIONS = Object.freeze([...ASSIGNABLE, ...SUPER_ONLY]);
// The chosen permissions with everything they need, in catalog order; unknown and super-admin ones are dropped.
function withNeeds(keys) {
  const chosen = new Set();
  const add = (key) => { const entry = ENTRIES.find((item) => item.key === key); if (!entry || chosen.has(key)) return; chosen.add(key); (entry.needs || []).forEach(add); };
  keys.forEach(add);
  return ASSIGNABLE.filter((key) => chosen.has(key));
}
const SUPER_ADMIN = 'platform_super_admin';
// The roles every platform has. The keys are only their first permissions: what a role allows is on its own row, except
// the super admin's, which is always everything. Written out, so that a permission added later joins none of them by itself.
const ROLES = Object.freeze([
  { role_id: '41ad1710-482c-4000-8000-000000000001', role_key: SUPER_ADMIN, name: 'Platform super admin', permission_keys: [...PERMISSIONS] },
  { role_id: '41ad1710-482c-4000-8000-000000000002', role_key: 'platform_operator', name: 'Platform operator', permission_keys: [
    'platform.products.read', 'platform.products.provision', 'platform.sales.read', 'platform.sales.manage',
    'platform.plans.read', 'platform.billing.read', 'platform.billing.provision', 'platform.support.read',
    'platform.support.request', 'platform.ai.read', 'platform.payroll.read', 'platform.holidays.read',
    'platform.organizations.read', 'platform.organizations.manage', 'platform.users.read', 'platform.users.manage',
    'platform.audit.read',
  ] },
  { role_id: '41ad1710-482c-4000-8000-000000000003', role_key: 'platform_viewer', name: 'Platform viewer', permission_keys: [
    'platform.products.read', 'platform.sales.read', 'platform.plans.read', 'platform.billing.read',
    'platform.support.read', 'platform.ai.read', 'platform.payroll.read', 'platform.holidays.read',
    'platform.organizations.read', 'platform.users.read', 'platform.audit.read',
  ] },
  { role_id: '41ad1710-482c-4000-8000-000000000004', role_key: 'platform_sales', name: 'Platform sales', permission_keys: ['platform.sales.read', 'platform.sales.manage', 'platform.plans.read', 'platform.organizations.read'] },
]);
const builtIn = (role) => ROLES.find((entry) => entry.role_key === role.role_key);
// What a stored role allows now. A row from before permissions were stored falls back to the first ones.
const permissionsOf = (role) => (role.role_key === SUPER_ADMIN ? [...PERMISSIONS] : withNeeds(role.permission_keys || builtIn(role)?.permission_keys || []));
module.exports = { PAGES, PERMISSIONS, ASSIGNABLE, ROLES, SUPER_ADMIN, withNeeds, builtIn, permissionsOf };
