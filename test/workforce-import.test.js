const test = require('node:test');
const assert = require('node:assert/strict');
const { byHeaders, mask, normalize, pickRole, codeFor } = require('../services/workforceImport');

test('header matching fills the obvious columns, each field once', () => {
  assert.deepEqual(byHeaders(['E-mail', 'First Name', 'Surname', 'Dept', 'Position', 'Notes', 'Email']), ['email', 'first_name', 'last_name', 'department', 'job_title', '', '']);
  assert.deepEqual(byHeaders(['Name', 'Work email', 'Team']), ['full_name', 'email', 'department']);
});

test('samples reach the AI with emails and long numbers masked', () => {
  assert.equal(mask('ada.obi@acme.com'), '•••@acme.com');
  assert.equal(mask('+234 8031234567'), '+234 •••');
  assert.equal(mask('Logistics'), 'Logistics');
});

test('rows are trimmed, emails lowercased, and a full name split when there are no name columns', () => {
  assert.deepEqual(normalize({ email: '  Ada.Obi@ACME.com ', full_name: ' Ada  Grace Obi ', role: ' Staff ' }), { email: 'ada.obi@acme.com', first_name: 'Ada Grace', last_name: 'Obi', role: 'Staff', department: '', job_title: '' });
  assert.deepEqual(normalize({ email: 'a@b.co', first_name: 'Ada', full_name: 'Ignored Name' }).first_name, 'Ada');
  assert.equal(normalize({ email: 'a@b.co', full_name: 'Cher' }).first_name, 'Cher');
});

test('department codes are unique and come from the name', () => {
  const taken = new Set(['OPERAT']);
  assert.equal(codeFor('Operations', taken), 'OPERAT2');
  assert.equal(codeFor('Field Ops', taken), 'FIELDO');
  assert.equal(codeFor('!!!', taken), 'DEPT');
});

test('a role is found by its current name first, then by its key, and blank means the staff role', () => {
  const roles = [{ role_key: 'project_manager', name: 'Staff' }, { role_key: 'staff', name: 'Crew' }, { role_key: 'admin', name: 'Admin' }];
  assert.equal(pickRole('', roles).role_key, 'staff');
  assert.equal(pickRole('crew', roles).role_key, 'staff');
  assert.equal(pickRole('Staff', roles).role_key, 'project_manager');
  assert.equal(pickRole('Project manager', roles).role_key, 'project_manager');
  assert.equal(pickRole('Pilot', roles), undefined);
});
