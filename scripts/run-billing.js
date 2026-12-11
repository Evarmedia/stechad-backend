#!/usr/bin/env node
// Run from an authenticated scheduler; application URLs are always explicit.
async function main() {
  const args = process.argv.slice(2), apply = args.includes('--apply'), dry = args.includes('--dry-run');
  const input = {};
  for (let i = 0; i < args.length; i++) {
    if (['--apply', '--dry-run'].includes(args[i])) continue;
    if (!['--database-url', '--schema', '--limit'].includes(args[i]) || input[args[i]] || !args[i + 1]) throw new Error('Use one mode with explicit --database-url and --schema');
    input[args[i]] = args[++i];
  }
  if (apply === dry || !input['--database-url'] || !input['--schema']) throw new Error('Use --apply or --dry-run with explicit --database-url and --schema');
  const { Sequelize, Op } = require('sequelize');
  const db = new Sequelize(input['--database-url'], { schema: input['--schema'], logging: false, pool: { max: 3, min: 0 } }); db.schema = input['--schema'];
  db.afterDefine(model => { model.options.schema = input['--schema']; });
  const filename = require.resolve('../config/database'); require.cache[filename] = { id: filename, filename, loaded: true, exports: db };
  process.env.BILLING_ENFORCED = 'true';
  try {
    await require('../services/tenancyReadiness').assertBillingReady(db);
    const limit = Number(input['--limit'] || 100); require('../services/billing/domain').integer(limit, 'limit', { min: 1, max: 1000 });
    await require('../services/legacyIdentityColumns').assertIdentityStorage(db, require('../models'));
    const result = apply ? await require('../services/billing/renewals').run({ limit }) : { due_subscriptions: await require('../models').BillingSubscription.count({ where: { period_end: { [Op.lte]: new Date() }, status: { [Op.in]: ['active', 'past_due', 'trialing'] } } }) };
    console.log(JSON.stringify(result)); if (result.failed) process.exitCode = 1;
  } finally { await db.close(); }
}
if (require.main === module) main().catch(error => { console.error(`Billing runner failed: ${error.code || error.message}`); process.exitCode = 1; });
