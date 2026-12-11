#!/usr/bin/env node
// Contract step of ADR 0001: removes legacy HR columns from the global users table
// after verified tenancy, product access and billing cutovers. Deliberately does not
// load dotenv, application configuration or credentials. Back up the database first.
const { Client } = require('pg');
async function main() {
  const args = process.argv.slice(2), modes = ['dry-run', 'apply', 'verify'].filter((mode) => args.includes(`--${mode}`));
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (modes.some((mode) => args[i] === `--${mode}`)) continue;
    if (!['--database-url', '--schema'].includes(args[i]) || options[args[i]] || !args[i + 1]) throw new Error('Choose one mode and explicit --database-url and --schema');
    options[args[i]] = args[++i];
  }
  if (modes.length !== 1 || !options['--database-url'] || !options['--schema']) throw new Error('Choose --dry-run/--apply/--verify with explicit --database-url and --schema');
  const client = new Client({ connectionString: options['--database-url'] });
  try {
    await client.connect();
    const report = await require('../services/legacyIdentityColumns').contractLegacyIdentity(client, { schema: options['--schema'], mode: modes[0] });
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } finally { await client.end(); }
}
if (require.main === module) main().catch((error) => { console.error(`Identity contraction failed: ${error.message}`); process.exitCode = 1; });
