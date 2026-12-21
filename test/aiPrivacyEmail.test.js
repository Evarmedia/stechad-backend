const test = require('node:test');
const assert = require('node:assert/strict');
const { recipients, list } = require('../scripts/ai-privacy-email');

test('privacy email: one per owner, organizations named together, already-sent addresses skipped', () => {
  const rows = [
    { email: 'Ada@x.test', first_name: 'Ada', organization: 'Zeta' },
    { email: 'ada@x.test ', first_name: 'Ada', organization: 'Acme' },
    { email: 'bo@x.test', first_name: null, organization: 'Acme' },
    { email: 'cy@x.test', first_name: 'Cy', organization: 'Beta' },
    { email: '', first_name: 'Nobody', organization: 'Beta' },
  ];
  assert.deepEqual(recipients(rows, new Set(['cy@x.test'])), [
    { email: 'ada@x.test', first_name: 'Ada', organizations: ['Acme', 'Zeta'] },
    { email: 'bo@x.test', first_name: 'there', organizations: ['Acme'] },
  ]);
  assert.equal(list(['A', 'B', 'C']), 'A, B and C');
});
