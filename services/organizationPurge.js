// Thirty days after an owner deletes an organization, its data is erased. The organization row stays,
// so its code is never reused and billing records keep pointing at it; so do the product activation
// and every billing table (invoices, payments and history are immutable records).
//
// Every other table with an organization_id loses that organization's rows, in an order that respects
// foreign keys: a row is deleted before anything it must not outlive. Stored files (receipts, CVs,
// talent page images, exports) are removed from storage after the database work commits.
const { QueryTypes } = require('sequelize');
const { runWithoutTenant } = require('./tenantContext');

const KEPT = new Set(['organizations', 'organization_products', 'billing_accounts', 'billing_subscriptions', 'billing_invoices', 'billing_payments', 'billing_usage_events', 'billing_history', 'billing_plans']);

// Tables to clear, children first, as groups: tables that hold keys to each other (chats and messages
// point both ways) form one group and are cleared in a single statement, because Postgres checks
// NO ACTION keys when the whole statement ends. Only NO ACTION / RESTRICT keys decide the order:
// cascading and SET NULL keys follow their parent on their own.
async function deletionOrder(sequelize, transaction) {
  const schema = sequelize.options.schema || sequelize.schema || 'public';
  const select = (sql) => sequelize.query(sql, { bind: [schema], type: QueryTypes.SELECT, transaction });
  const tables = (await select("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'organization_id'")).map((row) => row.table_name).filter((name) => !KEPT.has(name)).sort();
  const edges = await select(`SELECT DISTINCT child.relname AS child, parent.relname AS parent FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid JOIN pg_class parent ON parent.oid = c.confrelid JOIN pg_namespace n ON n.oid = child.relnamespace
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r') AND n.nspname = $1 AND c.conrelid <> c.confrelid`);
  const inScope = new Set(tables);
  const children = new Map(tables.map((table) => [table, []]));
  for (const { child, parent } of edges) if (inScope.has(child) && inScope.has(parent)) children.get(parent).push(child);

  // Tarjan's strongly connected components: each component is one group. Tarjan emits a component
  // only after everything it reaches, so following parent -> child keys gives children first.
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), groups = [];
  const visit = (table) => {
    index.set(table, index.size); low.set(table, index.get(table)); stack.push(table); onStack.add(table);
    for (const child of children.get(table)) {
      if (!index.has(child)) { visit(child); low.set(table, Math.min(low.get(table), low.get(child))); }
      else if (onStack.has(child)) low.set(table, Math.min(low.get(table), index.get(child)));
    }
    if (low.get(table) === index.get(table)) {
      const group = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); group.push(member); } while (member !== table);
      groups.push(group.sort());
    }
  };
  for (const table of tables) if (!index.has(table)) visit(table);
  return groups;
}

async function objectNames(sequelize, table, organizationId, transaction) {
  const select = (sql) => sequelize.query(sql, { bind: [organizationId], type: QueryTypes.SELECT, transaction }).catch(() => []);
  const rows = [
    ...await select(`SELECT object_name AS name FROM ${table('stored_files')} WHERE organization_id = $1`),
    ...await select(`SELECT cv_object_name AS name FROM ${table('talents')} WHERE organization_id = $1 AND cv_object_name IS NOT NULL`),
    ...await select(`SELECT receipt_object_name AS name FROM ${table('expense_claims')} WHERE organization_id = $1 AND receipt_object_name IS NOT NULL`),
    ...await select(`SELECT object_name AS name FROM ${table('data_exports')} WHERE organization_id = $1 AND object_name IS NOT NULL`),
  ];
  return [...new Set(rows.map((row) => row.name).filter(Boolean))];
}

async function purge(organizationId, { sequelize = require('../config/database'), storage = require('../config/gcpStorage').bucket } = {}) {
  const schema = sequelize.options.schema || sequelize.schema || 'public';
  const table = (name) => sequelize.getQueryInterface().queryGenerator.quoteTable({ tableName: name, schema });
  const { Organization, IdentityAuditLog } = require('../models');
  const result = await sequelize.transaction(async (transaction) => {
    const organization = await Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    // Restored, already purged, or not due: leave it.
    if (!organization || organization.status !== 'archived' || organization.purged_at || +organization.purge_after > Date.now()) return null;
    const files = await objectNames(sequelize, table, organizationId, transaction);
    const removed = {};
    for (const group of await deletionOrder(sequelize, transaction)) {
      // One statement per group; each table reports its own count.
      const parts = group.map((name, i) => `d${i} AS (DELETE FROM ${table(name)} WHERE organization_id = $1 RETURNING 1)`);
      const counts = group.map((name, i) => `(SELECT count(*) FROM d${i})::int AS c${i}`);
      const [row] = await sequelize.query(`WITH ${parts.join(', ')} SELECT ${counts.join(', ')}`, { bind: [organizationId], type: QueryTypes.SELECT, transaction });
      group.forEach((name, i) => { if (row[`c${i}`]) removed[name] = row[`c${i}`]; });
    }
    await organization.update({ purged_at: new Date(), settings: {}, join_code: null, join_code_enabled: false }, { transaction });
    await IdentityAuditLog.create({ actor_user_id: null, actor_name: 'STECHAD', action: 'organization.purged', target_type: 'Organization', target_id: organizationId, changes: { rows_removed: removed, files: files.length } }, { transaction });
    return { files, removed };
  });
  if (!result) return null;
  // Storage last: a failure here leaves orphaned objects, never rows pointing at missing files.
  for (const name of result.files) await storage.file(name).delete({ ignoreNotFound: true }).catch((error) => console.error('Purge file removal failed:', error.message));
  await storage.deleteFiles?.({ prefix: `organizations/${organizationId}/` }).catch((error) => console.error('Purge folder removal failed:', error.message));
  return result;
}

// Purge every organization whose 30 days are over, one at a time.
async function runDue({ limit = 10 } = {}) {
  const { Organization } = require('../models');
  const { Op } = require('sequelize');
  const due = await Organization.findAll({ where: { status: 'archived', purged_at: null, purge_after: { [Op.lte]: new Date() } }, attributes: ['organization_id'], limit, order: [['purge_after', 'ASC']] });
  let purged = 0;
  for (const row of due) {
    try { if (await purge(row.organization_id)) purged += 1; }
    catch (error) { console.error('Organization purge failed:', row.organization_id, error.message); }
  }
  return purged;
}
function startScheduler() {
  const tick = () => runWithoutTenant(() => runDue()).catch((error) => console.error('Organization purge scheduler failed:', error.message));
  const timer = setInterval(tick, 60 * 60 * 1000); timer.unref(); void tick(); return timer;
}

module.exports = { KEPT, deletionOrder, purge, runDue, startScheduler };
