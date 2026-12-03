const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const features = require('../modules/hr/features');
test('HR HTTP, file and persisted association metadata use the canonical feature keys', () => {
  assert.equal(features.featureForRoute('/api/projects'), 'hr.projects');
  assert.equal(features.featureForRoute('/api/chat'), 'hr.chat');
  assert.equal(features.featureForFile('resumes'), 'hr.recruitment');
  assert.equal(features.featureForFile('chat-attachments'), 'hr.chat');
  assert.equal(features.featureForFile('profile-images'), undefined);
  assert.equal(features.TABLE_FEATURES.talent_project, 'hr.projects');
  assert.equal(features.TABLE_FEATURES.project_talents, undefined);
  for (const value of Object.values(features.TABLE_FEATURES)) assert.ok(features.FEATURES.includes(value));
});
test('HR product controllers use scoped storage and do not initialize identity authentication', () => {
  const files = ['admin', 'talent', 'pm', 'project', 'staff', 'management', 'analytics', 'export', 'application', 'interview', 'referral', 'preferences'];
  for (const name of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'controllers', `${name}Controller.js`), 'utf8');
    assert.ok(source.includes('services/hrModels'), `${name} must use scoped HR models`);
    assert.ok(!/require\(['"]\.\/authController['"]\)/.test(source), `${name} cannot initialize identity auth`);
    assert.ok(!/require\(['"]\.\.\/models(?:\/[^'"]*)?['"]\)/.test(source), `${name} cannot bypass the scoped HR surface`);
  }
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.includes('hr.mountRoutes(app)') && server.includes('hr.initializeRealtime(app, io)') && server.includes('hr.startSchedulers()'));
});
