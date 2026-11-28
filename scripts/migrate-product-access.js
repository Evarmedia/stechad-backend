#!/usr/bin/env node
const { Client } = require('pg');
const { migrateProductAccess } = require('../services/productAccessMigration');
async function main() {
  const args = process.argv.slice(2);
  const option = (key) => { const index = args.indexOf(key); return index === -1 ? undefined : args[index + 1]; };
  const modes = ['dry-run', 'apply', 'verify'].filter((mode) => args.includes(`--${mode}`));
  const schema = option('--schema') || process.env.DB_SCHEMA;
  const connectionString = option('--database-url') || process.env.DATABASE_URL;
  if (modes.length !== 1 || !schema || !connectionString) throw new Error('Choose --dry-run/--apply/--verify and explicit --schema and --database-url');
  const client = new Client({ connectionString });
  try { await client.connect(); const report = await migrateProductAccess(client, { schema, mode: modes[0] }); console.log(JSON.stringify(report)); if (!report.ok) process.exitCode = 1; }
  finally { await client.end(); }
}
if (require.main === module) main().catch((error) => { console.error(`Product access cutover failed: ${error.message}`); process.exitCode = 1; });
