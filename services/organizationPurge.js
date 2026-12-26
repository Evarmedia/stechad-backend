// Thirty days after an owner deletes an organization, its data is erased. The organization row stays,
// so its slug and join code are never reused and billing records keep pointing at it; so do the product
// activation, every billing table (invoices, payments and history are immutable records), its payroll wallet
// (money may still be in it at Fairsure, and this row is how we find it), the transfers made from it and the audit
// entries of its lifecycle (who deactivated and deleted it); the rest of its audit log goes. Profile photos people uploaded while in it belong to their
// accounts and are kept.
//
// Every other table with an organization_id loses that organization's rows, in an order that respects
// foreign keys: a row is deleted before anything it must not outlive. Stored files (receipts, CVs,
// talent page images, exports, payroll application documents) are removed from storage after the database work commits.
const { QueryTypes } = require('sequelize');
const { runWithoutTenant } = require('./tenantContext');

const KEPT = new Set(['organizations', 'organization_products', 'audit_logs', 'billing_accounts', 'billing_subscriptions', 'billing_invoices', 'billing_payments', 'billing_payment_methods', 'billing_usage_events', 'billing_history', 'billing_plans', 'payroll_wallets', 'payroll_payments']);
// Audit entries that outlive the purge: the record of the organization's own lifecycle.
const LIFECYCLE_ACTIONS = ['organization.deactivated', 'organization.reactivated', 'organization.deletion_code_sent', 'organization.deleted'];
const schemaOf = (sequelize) => sequelize.options.schema || sequelize.schema || 'public';

// Tables to clear, children first, as groups: tables that hold keys to each other (chats and messages
// point both ways) form one group and are cleared in a single statement, because Postgres checks
// NO ACTION keys when the whole statement ends. Only NO ACTION / RESTRICT keys decide the order:
// cascading and SET NULL keys follow their parent on their own.
async function deletionOrder(sequelize, transaction) {
  const schema = schemaOf(sequelize);
  const select = (sql) => sequelize.query(sql, { bind: [schema], type: QueryTypes.SELECT, transaction });
  const tables = (await select("SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE' WHERE c.table_schema = $1 AND c.column_name = 'organization_id'")).map((row) => row.table_name).filter((name) => !KEPT.has(name)).sort();
  const edges = await select(`SELECT DISTINCT child.relname AS child, parent.relname AS parent FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid JOIN pg_class parent ON parent.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = child.relnamespace JOIN pg_namespace pn ON pn.oid = parent.relnamespace
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r') AND n.nspname = $1 AND pn.nspname = $1 AND c.conrelid <> c.confrelid`);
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

// Stored files to remove, read only from columns that exist: a failed query would abort the purge's
// transaction, so missing ones are skipped up front rather than caught.
const FILE_COLUMNS = [['stored_files', 'object_name'], ['talents', 'cv_object_name'], ['expense_claims', 'receipt_object_name'], ['data_exports', 'object_name'], ['payroll_application_documents', 'object_name']];
async function objectNames(sequelize, table, organizationId, kept, transaction) {
  const present = new Set((await sequelize.query('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1', { bind: [schemaOf(sequelize)], type: QueryTypes.SELECT, transaction })).map((row) => `${row.table_name}.${row.column_name}`));
  const names = [];
  for (const [name, column] of FILE_COLUMNS) {
    if (!present.has(`${name}.${column}`) || !present.has(`${name}.organization_id`)) continue;
    const rows = await sequelize.query(`SELECT ${column} AS name FROM ${table(name)} WHERE organization_id = $1 AND ${column} IS NOT NULL`, { bind: [organizationId], type: QueryTypes.SELECT, transaction });
    names.push(...rows.map((row) => row.name));
  }
  return [...new Set(names.filter((name) => name && !kept.has(name)))];
}

// Profile photos uploaded while signed in to the organization live under its folder, but belong to
// the accounts that still show them.
async function profilePhotos(sequelize, table, organizationId, transaction) {
  const rows = await sequelize.query(`SELECT avatar_object_name AS name FROM ${table('users')} WHERE avatar_object_name LIKE $1`, { bind: [`organizations/${organizationId}/%`], type: QueryTypes.SELECT, transaction });
  return new Set(rows.map((row) => row.name));
}

async function purge(organizationId, { sequelize = require('../config/database'), storage = require('../config/gcpStorage').bucket } = {}) {
  const schema = schemaOf(sequelize);
  const table = (name) => sequelize.getQueryInterface().queryGenerator.quoteTable({ tableName: name, schema });
  const { Organization, IdentityAuditLog } = require('../models');
  const result = await sequelize.transaction(async (transaction) => {
    const organization = await Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    // Restored, already purged, or not due: leave it.
    if (!organization || organization.status !== 'archived' || organization.purged_at || +organization.purge_after > Date.now()) return null;
    const kept = await profilePhotos(sequelize, table, organizationId, transaction);
    const files = await objectNames(sequelize, table, organizationId, kept, transaction);
    const removed = {};
    // Audit rows point at memberships by actor, so they are settled before memberships go: lifecycle
    // entries stay (by actor name only), everything else is deleted.
    const lifecycle = { bind: [organizationId, LIFECYCLE_ACTIONS], transaction };
    await sequelize.query(`UPDATE ${table('audit_logs')} SET actor_user_id = NULL WHERE organization_id = $1 AND action = ANY($2::text[])`, lifecycle);
    const [, audit] = await sequelize.query(`DELETE FROM ${table('audit_logs')} WHERE organization_id = $1 AND NOT (action = ANY($2::text[]))`, lifecycle);
    if (audit?.rowCount) removed.audit_logs = audit.rowCount;
    // Of the wallet, only what finds and accounts for the money stays; why it was frozen is in the platform's audit log.
    await sequelize.query(`UPDATE ${table('payroll_wallets')} SET freeze_reason = NULL, frozen_by_user_id = NULL WHERE organization_id = $1`, { bind: [organizationId], transaction });
    for (const group of await deletionOrder(sequelize, transaction)) {
      // One statement per group; each table reports its own count. (A kept profile photo loses its
      // stored_files row too: avatars are opened through users.avatar_object_name.)
      const parts = group.map((name, i) => `d${i} AS (DELETE FROM ${table(name)} WHERE organization_id = $1 RETURNING 1)`);
      const counts = group.map((name, i) => `(SELECT count(*) FROM d${i})::int AS c${i}`);
      const [row] = await sequelize.query(`WITH ${parts.join(', ')} SELECT ${counts.join(', ')}`, { bind: [organizationId], type: QueryTypes.SELECT, transaction });
      group.forEach((name, i) => { if (row[`c${i}`]) removed[name] = row[`c${i}`]; });
    }
    // The join code stays on the row, disabled, so it is never handed to another organization.
    await organization.update({ purged_at: new Date(), settings: {}, join_code_enabled: false }, { transaction });
    await IdentityAuditLog.create({ actor_user_id: null, actor_name: 'STECHAD', action: 'organization.purged', target_type: 'Organization', target_id: organizationId, changes: { rows_removed: removed, files: files.length } }, { transaction });
    return { files, removed, kept: [...kept] };
  });
  if (!result) return null;
  // Storage last: a failure here leaves orphaned objects, never rows pointing at missing files.
  for (const name of result.files) await storage.file(name).delete({ ignoreNotFound: true }).catch((error) => console.error('Purge file removal failed:', error.message));
  // Then whatever else is left in its folder (untracked uploads), except kept profile photos.
  const kept = new Set(result.kept);
  if (storage.getFiles) {
    const [leftovers] = await storage.getFiles({ prefix: `organizations/${organizationId}/` }).catch((error) => { console.error('Purge folder listing failed:', error.message); return [[]]; });
    for (const file of leftovers) if (!kept.has(file.name)) await file.delete({ ignoreNotFound: true }).catch((error) => console.error('Purge file removal failed:', error.message));
  }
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
  // Their wallets close afterwards, so FairsurePay never holds up the erasing.
  await require('./payroll/closing').closeErased();
  return purged;
}
function startScheduler() {
  const tick = () => runWithoutTenant(() => runDue()).catch((error) => console.error('Organization purge scheduler failed:', error.message));
  const timer = setInterval(tick, 60 * 60 * 1000); timer.unref(); void tick(); return timer;
}

module.exports = { KEPT, deletionOrder, purge, runDue, startScheduler };
