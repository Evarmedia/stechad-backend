const { randomUUID } = require('node:crypto');
const { legacyRolePermissions } = require('./hrProductPermissions');
const qi = (value) => `"${String(value).replaceAll('"', '""')}"`;
async function migrateProductAccess(client, { schema, mode }) {
  if (!schema || !['dry-run', 'apply', 'verify'].includes(mode)) throw new Error('Explicit schema and mode are required');
  const table = (name) => `${qi(schema)}.${qi(name)}`;
  const run = (sql, values = []) => client.query(sql, values);
  await run('BEGIN');
  try {
    if (mode !== 'apply') await run('SET TRANSACTION READ ONLY');
    else await run('SELECT pg_advisory_xact_lock(hashtext($1))', [`stechad-product-access:${schema}`]);
    const names = new Set((await run('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows.map((r) => r.tablename));
    for (const name of ['users', 'organizations', 'organization_memberships', 'hr_profiles', 'roles', 'role_permissions', 'products', 'organization_products', 'product_assignments', 'product_access_migration_state']) if (!names.has(name)) throw new Error(`Product storage migration is required: ${name}`);
    const checkpoint = (await run(`SELECT * FROM ${table('product_access_migration_state')} WHERE migration_key='phase3-hr-access'${mode === 'apply' ? ' FOR UPDATE' : ''}`)).rows[0];
    if (!checkpoint) throw new Error('Product access cutover checkpoint is missing');
    if (mode === 'apply') {
      // All application authority writers take organization first. Freeze snapshot
      // and apply while these rows are locked; operationally drain old binaries.
      await run(`SELECT organization_id FROM ${table('organizations')} ORDER BY organization_id FOR UPDATE`);
    }
    const invalid = await run(`SELECT p.hr_profile_id FROM ${table('hr_profiles')} p LEFT JOIN ${table('organization_memberships')} m ON m.organization_id=p.organization_id AND m.membership_id=p.membership_id AND m.user_id=p.user_id LEFT JOIN ${table('roles')} r ON r.organization_id=p.organization_id AND r.role_id=p.role_id AND r.product_key='hr' WHERE m.membership_id IS NULL OR r.role_id IS NULL`);
    if (invalid.rowCount) throw new Error('Invalid organization/profile/membership/role relationships; refusing HR cutover');
    const profiles = (await run(`SELECT hr_profile_id,organization_id,membership_id,user_id,role_id,workforce_permissions FROM ${table('hr_profiles')} ORDER BY hr_profile_id`)).rows;
    const roles = (await run(`SELECT role_id,organization_id,role_key,name,is_system,permission_keys,permissions_managed FROM ${table('roles')} WHERE product_key='hr' ORDER BY role_id`)).rows;
    const configured = (await run(`SELECT organization_id,permission_key,admin,project_manager,staff,super_admin FROM ${table('role_permissions')}`)).rows;
    const report = { mode, ok: true, completed: Boolean(checkpoint.completed_at), inventory: { profiles: profiles.length, roles: roles.length }, errors: [] };
    if (mode === 'dry-run') { await run('COMMIT'); return report; }
    if (mode === 'apply' && !checkpoint.completed_at) {
      // Snapshot once. Never add later profiles or overwrite subsequent changes.
      const snapshot = checkpoint.snapshot || { profiles, roles, configured };
      for (const role of snapshot.roles) {
        if (role.permissions_managed) continue;
        const permissions = legacyRolePermissions(role, snapshot.configured.filter((r) => r.organization_id === role.organization_id));
        await run(`UPDATE ${table('roles')} SET permission_keys=$1::jsonb,permissions_managed=true,template_key=CASE WHEN role_key IN ('super_admin','admin','project_manager','talent','staff') THEN role_key ELSE template_key END,template_version=CASE WHEN role_key IN ('super_admin','admin','project_manager','talent','staff') THEN 1 ELSE template_version END WHERE role_id=$2 AND organization_id=$3 AND permissions_managed=false`, [JSON.stringify(permissions), role.role_id, role.organization_id]);
      }
      for (const organizationId of [...new Set(snapshot.profiles.map((p) => p.organization_id))].sort()) await run(`INSERT INTO ${table('organization_products')} (activation_id,organization_id,product_key,status,source,eligibility,template_version,created_at,updated_at) VALUES ($1,$2,'hr','active','legacy','legacy',1,now(),now()) ON CONFLICT (organization_id,product_key) DO NOTHING`, [randomUUID(), organizationId]);
      for (const p of snapshot.profiles) await run(`INSERT INTO ${table('product_assignments')} (assignment_id,organization_id,product_key,activation_id,membership_id,user_id,role_id,status,created_at,updated_at) SELECT $1,$2,'hr',activation_id,$3,$4,$5,'active',now(),now() FROM ${table('organization_products')} WHERE organization_id=$2 AND product_key='hr' ON CONFLICT (organization_id,product_key,membership_id) DO NOTHING`, [randomUUID(), p.organization_id, p.membership_id, p.user_id, p.role_id]);
      await run(`UPDATE ${table('product_access_migration_state')} SET snapshot=$1::jsonb,completed_at=now() WHERE migration_key='phase3-hr-access'`, [JSON.stringify(snapshot)]);
      checkpoint.snapshot = snapshot; checkpoint.completed_at = new Date(); report.completed = true;
    }
    if (!checkpoint.completed_at) report.errors.push('Apply the explicit product access cutover before starting the application');
    else {
      const missing = await run(`SELECT p->>'hr_profile_id' id FROM ${table('product_access_migration_state')},jsonb_array_elements(snapshot->'profiles') p WHERE migration_key='phase3-hr-access' AND NOT EXISTS (SELECT 1 FROM ${table('product_assignments')} a WHERE a.organization_id=(p->>'organization_id')::uuid AND a.membership_id=(p->>'membership_id')::uuid AND a.user_id=(p->>'user_id')::uuid AND a.product_key='hr')`);
      if (missing.rowCount) report.errors.push('Anchored legacy assignments are missing');
      const roleMismatches = await run(`SELECT 1 FROM ${table('product_access_migration_state')} s CROSS JOIN LATERAL jsonb_array_elements(s.snapshot->'profiles') AS anchored(profile) JOIN ${table('hr_profiles')} p ON p.organization_id=(anchored.profile->>'organization_id')::uuid AND p.membership_id=(anchored.profile->>'membership_id')::uuid AND p.user_id=(anchored.profile->>'user_id')::uuid JOIN ${table('product_assignments')} a ON a.organization_id=p.organization_id AND a.membership_id=p.membership_id AND a.user_id=p.user_id AND a.product_key='hr' WHERE s.migration_key='phase3-hr-access' AND p.role_id<>a.role_id`);
      if (roleMismatches.rowCount) report.errors.push('Anchored HR profile and product assignment role mismatch');
      const unmanaged = await run(`SELECT role_id FROM ${table('roles')} WHERE product_key='hr' AND permissions_managed=false`);
      if (unmanaged.rowCount) report.errors.push('HR roles with unmanaged permissions remain');
    }
    report.ok = !report.errors.length;
    if (mode === 'apply' && !report.ok) throw new Error(report.errors.join('; '));
    await run('COMMIT'); return report;
  } catch (error) { await run('ROLLBACK'); throw error; }
}
module.exports = { migrateProductAccess };
