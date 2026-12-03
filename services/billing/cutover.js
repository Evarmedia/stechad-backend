const { randomUUID } = require('node:crypto');
const { LEGACY_PLAN_ID, monthAfter } = require('./domain');
const quote = value => `"${String(value).replaceAll('"', '""')}"`;
async function migrateBilling(client, { schema, mode }) {
  if (!schema || !['dry-run', 'apply', 'verify'].includes(mode)) throw new Error('Explicit schema and billing migration mode are required');
  const table = name => `${quote(schema)}.${quote(name)}`;
  await client.query('BEGIN');
  try {
    if (mode !== 'apply') await client.query('SET TRANSACTION READ ONLY');
    else await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`stechad-billing:${schema}`]);
    const tables = new Set((await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows.map(row => row.tablename));
    for (const name of ['billing_migration_state', 'billing_plans', 'billing_accounts', 'billing_subscriptions', 'billing_invoices', 'billing_payments', 'billing_payment_methods', 'billing_usage_events', 'billing_history', 'billing_webhooks']) if (!tables.has(name)) throw new Error(`Billing schema migration is required: ${name}`);
    const productCheckpoint = (await client.query(`SELECT completed_at FROM ${table('product_access_migration_state')} WHERE migration_key='phase3-hr-access'`)).rows[0];
    if (!productCheckpoint?.completed_at) throw new Error('Complete the explicit product access cutover before billing cutover');
    const checkpoint = (await client.query(`SELECT * FROM ${table('billing_migration_state')} WHERE migration_key='phase4-billing'${mode === 'apply' ? ' FOR UPDATE' : ''}`)).rows[0];
    if (!checkpoint) throw new Error('Billing cutover checkpoint is missing');
    if (mode === 'apply') await client.query(`SELECT organization_id FROM ${table('organizations')} ORDER BY organization_id FOR UPDATE`);
    const activations = (await client.query(`SELECT activation_id,organization_id,product_key FROM ${table('organization_products')} ORDER BY organization_id,product_key`)).rows;
    const report = { mode, ok: true, completed: Boolean(checkpoint.completed_at), inventory: { activations: activations.length }, errors: [] };
    if (mode === 'dry-run') { await client.query('COMMIT'); return report; }
    if (mode === 'apply' && !checkpoint.completed_at) {
      const snapshot = { activations };
      for (const activation of activations) {
        if (activation.product_key !== 'hr') throw new Error('Only implemented HR activations can be migrated');
        const start = new Date(), end = monthAfter(start);
        await client.query(`INSERT INTO ${table('billing_subscriptions')} (subscription_id,organization_id,product_key,activation_id,plan_id,seat_quantity,status,period_start,period_end,trial_used,cancel_at_period_end,auto_renew,revision,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,NULL,'active',$6,$7,false,false,false,1,now(),now()) ON CONFLICT (organization_id,product_key) DO NOTHING`, [randomUUID(), activation.organization_id, activation.product_key, activation.activation_id, LEGACY_PLAN_ID, start, end]);
      }
      await client.query(`UPDATE ${table('billing_migration_state')} SET snapshot=$1::jsonb,completed_at=now(),updated_at=now() WHERE migration_key='phase4-billing'`, [JSON.stringify(snapshot)]);
      checkpoint.snapshot = snapshot; checkpoint.completed_at = new Date(); report.completed = true;
    }
    if (!checkpoint.completed_at) report.errors.push('Apply the explicit legacy billing cutover before serving requests');
    else {
      const missing = await client.query(`SELECT a->>'activation_id' FROM ${table('billing_migration_state')} s CROSS JOIN LATERAL jsonb_array_elements(s.snapshot->'activations') a WHERE migration_key='phase4-billing' AND NOT EXISTS (SELECT 1 FROM ${table('billing_subscriptions')} b WHERE b.organization_id=(a->>'organization_id')::uuid AND b.product_key=a->>'product_key' AND b.activation_id=(a->>'activation_id')::uuid)`);
      if (missing.rowCount) report.errors.push('Anchored legacy subscriptions are missing');
      const unbound = await client.query(`SELECT a.activation_id FROM ${table('organization_products')} a LEFT JOIN ${table('billing_subscriptions')} s ON s.organization_id=a.organization_id AND s.product_key=a.product_key AND s.activation_id=a.activation_id WHERE s.subscription_id IS NULL`);
      if (unbound.rowCount) report.errors.push('Activations without a product subscription remain');
    }
    report.ok = !report.errors.length;
    if (mode === 'apply' && !report.ok) throw new Error(report.errors.join('; '));
    await client.query('COMMIT'); return report;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
module.exports = { migrateBilling };
