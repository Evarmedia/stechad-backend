const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const script = path.resolve(__dirname, '../scripts/local-product-demo.js');

for (const [name, args, message] of [
  ['requires an explicit disposable database URL', ['--prepare'], /Explicit --database-url/],
  ['rejects remote databases before connecting', ['--prepare', '--database-url', 'postgresql://demo@database.example.test/postgres'], /loopback/],
  ['rejects connection options that could change schema routing', ['--prepare', '--database-url', 'postgresql://demo@127.0.0.1:55432/postgres?options=-csearch_path=public'], /connection options/],
  ['refuses configuration outside the temporary directory', ['--serve', '--config', '/dev/null'], /temporary directory/],
]) test(`local demo ${name}`, () => {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_URL: 'postgresql://demo@database.example.test/postgres' } });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, message);
});
