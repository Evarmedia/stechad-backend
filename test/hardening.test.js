const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

test('only the configured websites may call the API from a browser', () => {
  const check = require('../utils/allowedOrigins')(['https://hub.example.com/', undefined, 'not a url', 'http://localhost:8080']);
  const allowed = (origin) => { let result; check(origin, (error, ok) => { result = !error && ok; }); return result; };
  for (const origin of [undefined, 'https://hub.example.com', 'http://localhost:8080']) assert.equal(allowed(origin), true, origin);
  for (const origin of ['https://hub.example.com.evil.com', 'https://hub.example.com:8443', 'http://hub.example.com', 'http://localhost:80801', 'null']) assert.equal(allowed(origin), false, origin);
});

test('CSV cells never start a formula or break out of their quotes', () => {
  const { toCsv } = require('../utils/csv');
  const first = (value) => toCsv([{ name: value }]).split('\n').slice(1).join('\n');
  for (const text of ['=HYPERLINK("https://evil.example")', '+1+cmd|calc', '-2+cmd', '@SUM(A1)', ' =1+1', '\t=1+1']) assert.ok(first(text).startsWith(`"'`), text);
  assert.equal(first('=A1","=B1'), `"'=A1"",""=B1"`);
  assert.equal(first(['=A1', 'welding']), `"'=A1; welding"`);
  for (const text of ['+234 803 000 0000', '-5', 'Ada Obi', 'a=b']) assert.equal(first(text), `"${text}"`);
  assert.equal(toCsv([{ a: null, b: 3 }]), 'a,b\n"","3"');
});

test('internal error text is logged and never sent, while messages written for people stay', async () => {
  const express = require('express'), { publicMessage } = require('../utils/http');
  const logged = [], original = console.error; console.error = (...parts) => logged.push(parts.join(' '));
  const app = express(); app.use('/api', require('../middleware/hideInternalErrors'));
  app.get('/api/old', (req, res) => res.status(500).json({ success: false, message: 'Failed to load', error: 'relation "users" does not exist' }));
  app.get('/api/refused', (req, res) => res.status(409).json({ success: false, message: 'Name taken', error: 'Validation error', code: 'TAKEN' }));
  app.get('/api/fine', (req, res) => res.json({ success: true, error: 'part of the data' }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`)).json();
    assert.deepEqual(await get('old'), { success: false, message: 'Failed to load' });
    assert.ok(logged.some((line) => line.includes('GET /api/old') && line.includes('relation "users"')));
    assert.deepEqual(await get('refused'), { success: false, message: 'Name taken', code: 'TAKEN' });
    assert.deepEqual(await get('fine'), { success: true, error: 'part of the data' });
    assert.equal(publicMessage(Object.assign(new Error('Department not found'), { status: 404 })), 'Department not found');
    assert.equal(publicMessage(new Error('connect ECONNREFUSED 10.0.0.5')), 'Something went wrong. Please try again.');
    assert.ok(logged.some((line) => line.includes('ECONNREFUSED')));
  } finally { console.error = original; server.close(); }
});
