const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const JSZip = require('jszip');
const ExcelJS = require('exceljs');
const exporter = require('../services/dataExport');

// Collects what the archive writes, as a storage write stream would.
function sink() {
  const stream = new PassThrough(); const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  return { stream, bytes: () => Buffer.concat(chunks) };
}

test('secrets never leave the database, whatever the table calls them', () => {
  const row = { user_id: 'u1', email: 'a@example.test', password: 'x', password_hash: 'x', refresh_token: 'x', otp_code: 'x', session_version: 3, mfa_secret: 'x', recovery_codes: 'x', authorization_code: 'x', join_code: 'x', first_name: 'Ada' };
  assert.deepEqual(exporter.cleanRow(row), { user_id: 'u1', email: 'a@example.test', first_name: 'Ada' });
  const nested = { changes: { before: { api_key: 'x', name: 'A' }, items: [{ authorization_code: 'x', amount: 5 }] }, created_at: new Date(0) };
  assert.deepEqual(exporter.cleanRow(nested), { changes: { before: { name: 'A' }, items: [{ amount: 5 }] }, created_at: new Date(0) });
});

test('spreadsheet cells keep plain values, write objects as JSON and cut text past the Excel limit', () => {
  const date = new Date('2026-01-02T00:00:00Z');
  assert.equal(exporter.toCell(null), null);
  assert.equal(exporter.toCell(undefined), null);
  assert.equal(exporter.toCell(date), date);
  assert.equal(exporter.toCell(4), 4);
  assert.equal(exporter.toCell(false), false);
  assert.equal(exporter.toCell({ a: 1 }), '{"a":1}');
  assert.equal(exporter.toCell(Buffer.alloc(3)), '(3 bytes, not exported)');
  const cut = exporter.toCell('x'.repeat(40000));
  assert.ok(cut.length <= 32767);
  assert.match(cut, /cut; see the \.json file/);
});

test('the archive holds a spreadsheet and JSON per area, the files, a README and a manifest', async () => {
  const stored = { 'organizations/o/receipts/r.pdf': 'receipt', 'organizations/o/other/r.pdf': 'second receipt', 'organizations/o/cv.pdf': 'cv' };
  const openFile = async (name) => (name in stored ? Readable.from([Buffer.from(stored[name])]) : null);
  const out = sink();
  const manifest = await exporter.writeArchive({
    title: 'Data export for Kora',
    areas: [{ name: 'people/members', rows: [{ user_id: 'u1', email: 'a@example.test', details: { team: 'ops' } }] }, { name: 'workforce/holidays', rows: [] }],
    files: [{ objectName: 'organizations/o/receipts/r.pdf', folder: 'receipts' }, { objectName: 'organizations/o/other/r.pdf', folder: 'receipts' }, { objectName: 'organizations/o/cv.pdf', folder: 'resumes' }, { objectName: 'organizations/o/gone.pdf', folder: 'receipts' }],
    openFile,
  }, out.stream);

  const zip = await JSZip.loadAsync(out.bytes());
  assert.deepEqual(Object.keys(zip.files).sort(), ['README.txt', 'files/receipts/2-r.pdf', 'files/receipts/r.pdf', 'files/resumes/cv.pdf', 'manifest.json', 'people/members.json', 'people/members.xlsx', 'workforce/holidays.json', 'workforce/holidays.xlsx']);
  assert.equal(await zip.file('files/receipts/2-r.pdf').async('string'), 'second receipt');
  assert.deepEqual(JSON.parse(await zip.file('people/members.json').async('string')), [{ user_id: 'u1', email: 'a@example.test', details: { team: 'ops' } }]);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await zip.file('people/members.xlsx').async('nodebuffer'));
  const sheet = workbook.getWorksheet('data');
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['user_id', 'email', 'details']);
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['u1', 'a@example.test', '{"team":"ops"}']);

  const written = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.deepEqual(written.missing_files, ['organizations/o/gone.pdf']);
  assert.deepEqual(manifest.areas, [{ name: 'people/members', rows: 1 }, { name: 'workforce/holidays', rows: 0 }]);
  const readme = await zip.file('README.txt').async('string');
  assert.match(readme, /^Data export for Kora/);
  assert.match(readme, /people\/members: 1/);
  assert.match(readme, /Files: 3 \(1 could not be found/);
});

test('chats, notifications and payment methods are not part of an organization export', () => {
  const tables = exporter.ORGANIZATION_AREAS.map(([, table]) => table);
  for (const table of ['chats', 'messages', 'notifications', 'billing_payment_methods']) assert.ok(!tables.includes(table), table);
  const names = exporter.ORGANIZATION_AREAS.map(([name]) => name);
  assert.equal(new Set(names).size, names.length, 'area names are unique');
});

test('a storage write error fails the archive instead of stalling the export queue', async () => {
  const { Writable } = require('node:stream');
  const broken = new Writable({ write(chunk, encoding, callback) { callback(Object.assign(new Error('upload refused'), { code: 'STORAGE_DOWN' })); } });
  await assert.rejects(exporter.writeArchive({ title: 'x', areas: [{ name: 'a', rows: [{ id: 1 }] }], files: [], openFile: async () => null }, broken), { code: 'STORAGE_DOWN' });
});
