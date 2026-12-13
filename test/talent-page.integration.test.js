const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const url = process.env.TALENT_PAGE_TEST_DATABASE_URL || process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('talent page HTTP/PostgreSQL integration (set TALENT_PAGE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `talent_page_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 6, min: 0 } }); db.schema = schema;
  db.afterDefine(model => { model.options.schema = schema; });
  const database = require.resolve('../config/database'); require.cache[database] = { id: database, filename: database, loaded: true, exports: db };
  process.env.NODE_ENV = 'test'; process.env.BILLING_ENFORCED = 'true'; process.env.PRODUCT_ACCESS_ENFORCED = 'true'; process.env.TENANCY_ENFORCED = 'true';
  process.env.JWT_SECRET = randomUUID(); process.env.JWT_REFRESH_SECRET = randomUUID();
  process.env.GOOGLE_CLIENT_ID ||= 'talent-page-client'; process.env.GOOGLE_CLIENT_SECRET ||= 'talent-page-secret';
  // Storage stand-in: records what was written and signs a recognisable URL.
  const stored = new Map();
  const gcp = require.resolve('../config/gcpStorage');
  require.cache[gcp] = { id: gcp, filename: gcp, loaded: true, exports: { bucket: { file: (name) => ({ save: async (buffer, options) => { stored.set(name, { buffer, options }); }, delete: async () => { stored.delete(name); }, getSignedUrl: async () => [`https://storage.example.test/${name}`] }) }, getV4ReadSignedUrl: async (name) => `https://storage.example.test/${name}` } };
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async () => {} };
  const m = require('../models');
  const d = require('../services/billing/domain');
  const root = require('node:path').resolve(__dirname, '..');
  let server, origin, owner, member, org, other;
  async function request(path, { body, method = body ? 'POST' : 'GET', actor = owner, form } = {}) {
    const headers = actor ? { Authorization: `Bearer ${actor.token}` } : {};
    const response = await fetch(origin + '/api' + path, { method, redirect: 'manual', headers: form ? headers : { 'content-type': 'application/json', ...headers }, ...(form ? { body: form } : body ? { body: JSON.stringify(body) } : {}) });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, location: response.headers.get('location'), cache: response.headers.get('cache-control'), ...(type.includes('json') ? await response.json() : {}) };
  }
  const page = (organizationId = org.organization_id) => `/organizations/${organizationId}/talent-page`;
  async function identity(address) { const row = await m.User.create({ email: address, is_verified: true, role_id: null, first_name: address.split('@')[0] }); row.token = (await require('../services/authSessions').createSession(row)).token; return row; }
  async function organization(name, slug, people) {
    const row = await m.Organization.create({ name, slug });
    for (const [person, membership_role] of people) await m.OrganizationMembership.create({ organization_id: row.organization_id, user_id: person.user_id, membership_role });
    const activated = await request(`/organizations/${row.organization_id}/products/hr/activate`, { body: {}, actor: people[0][0] });
    assert.equal(activated.status, 200, JSON.stringify(activated));
    return row;
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const upload = (buffer, name = 'cover.png', actor = owner) => { const form = new FormData(); form.append('file', new Blob([buffer]), name); return request(page() + '/media', { method: 'POST', form, actor }); };
  async function plan(plan_key, features) {
    return m.BillingPlan.create({ product_key: 'hr', plan_key, version: 1, name: plan_key, currency: 'NGN', base_amount_minor: plan_key === 'free' ? 0 : 100000, seat_amount_minor: 0, included_seats: 3, max_seats: 3, trial_days: 0, grace_days: 7, features, visibility: 'internal', available: true });
  }
  const moveTo = async (organizationId, row) => (await m.BillingSubscription.findOne({ where: { organization_id: organizationId } })).update({ plan_id: row.plan_id, seat_quantity: row.included_seats });

  before(async () => {
    await db.createSchema(schema); await db.sync();
    for (const name of ['talent_page_versions', 'talent_pages']) await db.getQueryInterface().dropTable({ tableName: name, schema });
    await require('../migrations/20261213140000-talent-pages').up(db.getQueryInterface(), Sequelize);
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const name of ['20261202120000-product-billing', '20261211130000-billing-payment-providers', '20261212120000-billing-payment-mode', '20261212130000-billing-payment-expired']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/auth', require('../routes/authRoutes'));
    server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
    owner = await identity('owner@talentpage.example.test'); member = await identity('member@talentpage.example.test');
    org = await organization('Kora Studio', 'kora-studio', [[owner, 'owner'], [member, 'member']]);
    // Every test starts on a plan that includes the talent page.
    await moveTo(org.organization_id, await plan('studio', { ...d.defaultFeatures(), 'hr.talent_page': { enabled: true } }));
  });
  after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } try { await db.dropSchema(schema, { cascade: true }); } finally { await db.close(); } });

  test('plans published before the talent page include it unless they are Free; newer plans say so explicitly', () => {
    const { 'hr.talent_page': omitted, ...older } = d.defaultFeatures();
    assert.ok(omitted);
    assert.equal(d.featureEnabled({ plan_key: 'professional', features: older }, 'hr.talent_page'), true);
    assert.equal(d.featureEnabled({ plan_key: 'legacy', features: older }, 'hr.talent_page'), true);
    assert.equal(d.featureEnabled({ plan_key: 'free', features: older }, 'hr.talent_page'), false);
    assert.equal(d.featureEnabled({ plan_key: 'professional', features: { ...older, 'hr.talent_page': { enabled: false } } }, 'hr.talent_page'), false);
    assert.equal(d.featureEnabled({ plan_key: 'professional', features: older }, 'hr.chat'), true);
    assert.equal(d.planValues({ plan_key: 'growth', version: 1, name: 'Growth', currency: 'NGN', base_amount_minor: 100, seat_amount_minor: 0, included_seats: 1, features: { 'hr.core': { enabled: true } } }).features['hr.talent_page'].enabled, false, 'new versions store it explicitly');
  });

  test('an owner gets a filled-in unpublished draft, edits it with revision checks and publishes it', async () => {
    const first = await request(page());
    assert.equal(first.status, 200, JSON.stringify(first)); assert.equal(first.cache, 'no-store');
    assert.equal(first.data.published, false); assert.equal(first.data.has_unpublished_changes, true);
    assert.equal(first.data.organization.slug, 'kora-studio'); assert.deepEqual(first.data.settings, { approval_required: true, hide_from_search: false });
    assert.equal(first.data.draft.sections[0].title, 'Work with Kora Studio');
    assert.deepEqual(first.data.draft.sections.map(s => s.type), ['hero', 'about', 'why', 'roles', 'how', 'faq', 'signup']);
    assert.equal((await request('/public/talent-pages/kora-studio', { actor: null })).status, 404, 'nothing is public before publishing');

    const draft = structuredClone(first.data.draft);
    const save = (content, revision = first.data.revision) => request(page() + '/draft', { method: 'PUT', body: { content, revision } });
    const refused = async (content, code) => { const response = await save(content); assert.equal(response.status, 400, JSON.stringify(response)); assert.equal(response.code, code); };
    await refused({ ...draft, theme: 'neon' }, 'TALENT_PAGE_INVALID');
    await refused({ ...draft, accent: 'red' }, 'TALENT_PAGE_INVALID');
    await refused({ ...draft, sections: [...draft.sections, { ...draft.sections[0], id: 'hero-2' }] }, 'TALENT_PAGE_INVALID');
    await refused({ ...draft, sections: draft.sections.filter(s => s.type !== 'signup') }, 'TALENT_PAGE_INVALID');
    await refused({ ...draft, sections: draft.sections.map(s => s.type === 'about' ? { ...s, body: 'See [this](javascript:alert(1))' } : s) }, 'TALENT_PAGE_LINK_INVALID');
    await refused({ ...draft, sections: draft.sections.map(s => s.type === 'about' ? { ...s, items: [] } : s) }, 'TALENT_PAGE_INVALID');
    await refused({ ...draft, logo_file_id: randomUUID() }, 'TALENT_PAGE_MEDIA_UNKNOWN');

    const edited = { ...draft, theme: 'editorial', accent: '#B4532A', sections: [
      ...draft.sections.map(s => s.type === 'about' ? { ...s, body: 'We build **apps**. Write to [us](mailto:hello@kora.example.test).' } : s.type === 'signup' ? { ...s, enabled: false } : s.type === 'faq' ? { ...s, enabled: false } : s),
      { id: 'studio', type: 'text_image', enabled: true, title: 'Life at the studio', body: 'Demo Fridays.', image_file_id: null },
    ] };
    const saved = await save(edited);
    assert.equal(saved.status, 200, JSON.stringify(saved)); assert.equal(saved.data.revision, first.data.revision + 1);
    assert.equal(saved.data.draft.accent, '#b4532a'); assert.equal(saved.data.draft.sections.find(s => s.type === 'signup').enabled, true, 'sign-up cannot be hidden');
    assert.equal(saved.data.draft.sections.at(-1).image_side, 'right');
    const stale = await save(edited); assert.equal(stale.status, 409); assert.equal(stale.code, 'TALENT_PAGE_CONFLICT');

    await m.Job.create({ organization_id: org.organization_id, title: 'Frontend Engineer', company: 'Kora Studio', location: 'Lagos', description: 'React', job_type: 'full-time', status: 'active', posted_by: owner.user_id });
    await m.Job.create({ organization_id: org.organization_id, title: 'Draft role', company: 'Kora Studio', location: 'Lagos', description: 'Not yet', job_type: 'contract', status: 'draft', posted_by: owner.user_id });
    const published = await request(page() + '/publish', { body: { revision: saved.data.revision } });
    assert.equal(published.status, 200, JSON.stringify(published)); assert.equal(published.data.published, true); assert.equal(published.data.has_unpublished_changes, false);
    assert.equal(published.data.versions.length, 1); assert.equal(published.data.versions[0].published_by, 'owner');

    const view = await request('/public/talent-pages/kora-studio', { actor: null });
    assert.equal(view.status, 200, JSON.stringify(view)); assert.match(view.cache, /public/);
    assert.deepEqual(view.data.organization, { name: 'Kora Studio', slug: 'kora-studio' });
    assert.equal(view.data.content.theme, 'editorial');
    assert.equal(view.data.content.sections.some(s => s.type === 'faq'), false, 'hidden sections are not sent');
    assert.equal(view.data.content.sections.at(-1).image_url, null);
    assert.deepEqual(view.data.roles.map(r => r.title), ['Frontend Engineer'], 'only active jobs');
    assert.equal('logo_file_id' in view.data.content, false);

    const unpublished = await request(page() + '/unpublish', { body: {} });
    assert.equal(unpublished.data.published, false);
    assert.equal((await request('/public/talent-pages/kora-studio', { actor: null })).status, 404);
  });

  test('images are checked by their bytes, served publicly only once published on the page, and kept while in use', async () => {
    assert.equal((await upload(Buffer.from('%PDF-1.4 not an image'), 'cover.png')).code, 'TALENT_PAGE_MEDIA_TYPE');
    assert.equal((await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 1))).status, 413);
    const uploaded = await upload(png);
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded));
    const fileId = uploaded.data.file.file_id;
    const [objectName] = [...stored.keys()];
    assert.match(objectName, new RegExp(`^organizations/${org.organization_id}/talent-page/[0-9a-f-]+\\.png$`));
    assert.equal(stored.get(objectName).options.contentType, 'image/png');
    assert.equal((await request(page() + '/media')).data.files[0].file_id, fileId);

    const current = (await request(page())).data;
    const withImage = { ...current.draft, logo_file_id: fileId, sections: current.draft.sections.map(s => s.type === 'hero' ? { ...s, image_file_id: fileId } : s) };
    const saved = await request(page() + '/draft', { method: 'PUT', body: { content: withImage, revision: current.revision } });
    assert.equal(saved.status, 200, JSON.stringify(saved));
    assert.equal((await request(page() + `/media/${fileId}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE');
    assert.equal((await request(`/public/talent-pages/kora-studio/media/${fileId}`, { actor: null })).status, 404, 'not public while unpublished');
    await request(page() + '/publish', { body: {} });
    const view = await request('/public/talent-pages/kora-studio', { actor: null });
    assert.equal(view.data.content.logo_url, `/api/public/talent-pages/kora-studio/media/${fileId}`);
    assert.equal(view.data.content.sections[0].image_url, `/api/public/talent-pages/kora-studio/media/${fileId}`);
    const redirect = await request(`/public/talent-pages/kora-studio/media/${fileId}`, { actor: null });
    assert.equal(redirect.status, 302); assert.equal(redirect.location, `https://storage.example.test/${objectName}`);
    const unused = (await upload(png, 'spare.png')).data.file.file_id;
    assert.equal((await request(`/public/talent-pages/kora-studio/media/${unused}`, { actor: null })).status, 404, 'a library image not on the page stays private');
    assert.equal((await request(page() + `/media/${unused}`, { method: 'DELETE' })).data.deleted, true);
    assert.equal(await m.StoredFile.count({ where: { file_id: unused } }), 0);
  });

  test('the last 10 published versions are kept and any can be restored as the draft', async () => {
    let state = (await request(page())).data;
    for (let n = 1; n <= 11; n += 1) {
      const content = { ...state.draft, sections: state.draft.sections.map(s => s.type === 'hero' ? { ...s, title: `Version ${n}` } : s) };
      state = (await request(page() + '/draft', { method: 'PUT', body: { content, revision: state.revision } })).data;
      state = (await request(page() + '/publish', { body: { revision: state.revision } })).data;
    }
    assert.equal(state.versions.length, 10); assert.equal(await m.TalentPageVersion.count({ where: { organization_id: org.organization_id } }), 10);
    const oldest = state.versions.at(-1);
    const restored = await request(page() + `/versions/${oldest.version_id}/restore`, { body: {} });
    assert.equal(restored.status, 200); assert.equal(restored.data.draft.sections[0].title, 'Version 2'); assert.equal(restored.data.has_unpublished_changes, true);
    assert.equal((await request('/public/talent-pages/kora-studio', { actor: null })).data.content.sections[0].title, 'Version 11', 'restoring does not publish');
    assert.equal((await request(page() + `/versions/${randomUUID()}/restore`, { body: {} })).status, 404);
  });

  test('settings: approval, search visibility and the page address, which must be free', async () => {
    other = await organization('Other Co', 'other-co', [[await identity('other@talentpage.example.test'), 'owner']]);
    assert.equal((await request(page() + '/settings', { method: 'PATCH', body: { colour: 'red' } })).code, 'TALENT_PAGE_SETTINGS_INVALID');
    assert.equal((await request(page() + '/settings', { method: 'PATCH', body: { slug: 'Bad Slug' } })).code, 'ORGANIZATION_SLUG_INVALID');
    assert.equal((await request(page() + '/settings', { method: 'PATCH', body: { slug: 'other-co' } })).code, 'ORGANIZATION_SLUG_TAKEN');
    const changed = await request(page() + '/settings', { method: 'PATCH', body: { approval_required: false, hide_from_search: true, slug: 'kora' } });
    assert.equal(changed.status, 200, JSON.stringify(changed)); assert.deepEqual(changed.data.settings, { approval_required: false, hide_from_search: true });
    assert.equal(changed.data.organization.slug, 'kora');
    assert.equal((await request('/public/talent-pages/kora-studio', { actor: null })).status, 404, 'the old address stops working');
    assert.equal((await request('/public/talent-pages/kora', { actor: null })).data.hide_from_search, true);
  });

  test('only owners, admins and roles with the permission manage the page; other organizations never can', async () => {
    assert.equal((await request(page(), { actor: member })).code, 'TALENT_PAGE_FORBIDDEN');
    const membership = await m.OrganizationMembership.findOne({ where: { organization_id: org.organization_id, user_id: member.user_id } });
    const activation = await m.OrganizationProduct.findOne({ where: { organization_id: org.organization_id, product_key: 'hr' } });
    const role = await m.Role.create({ organization_id: org.organization_id, product_key: 'hr', role_key: 'page_editor', name: 'Page editor', is_system: false, permissions_managed: true, permission_keys: ['hr.staff', 'hr.talent_page.manage'] });
    await m.HRProfile.create({ organization_id: org.organization_id, membership_id: membership.membership_id, user_id: member.user_id, role_id: role.role_id });
    await m.ProductAssignment.create({ organization_id: org.organization_id, product_key: 'hr', activation_id: activation.activation_id, membership_id: membership.membership_id, user_id: member.user_id, role_id: role.role_id, status: 'active' });
    assert.equal((await request(page(), { actor: member })).status, 200);
    assert.equal((await request(page(other.organization_id))).code, 'MEMBERSHIP_UNAVAILABLE', 'no access to another organization');
    assert.equal((await request(page() + '/media', { actor: null })).status, 401);
  });

  test('a plan without the talent page hides it everywhere: no API, no public page, not in the session features', async () => {
    const me = async () => (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${owner.token}`, 'X-Organization-ID': org.organization_id } }).then(r => r.json())).data;
    assert.ok((await me()).features.includes('hr.talent_page'));
    await moveTo(org.organization_id, await plan('starter', { ...d.defaultFeatures(), 'hr.talent_page': { enabled: false } }));
    assert.equal((await me()).features.includes('hr.talent_page'), false);
    assert.ok((await me()).features.includes('hr.core'));
    assert.equal((await request(page())).code, 'FEATURE_NOT_ENTITLED');
    assert.equal((await request('/public/talent-pages/kora', { actor: null })).status, 404, 'the published page disappears with the feature');
    const { 'hr.talent_page': _, ...older } = d.defaultFeatures();
    await moveTo(org.organization_id, await plan('pro_before_talent_page', older));
    assert.equal((await request(page())).status, 200, 'older paid plans include it');
    assert.equal((await request('/public/talent-pages/kora', { actor: null })).status, 200);
  });

  test('talent never use HR seats: a full plan still takes talent, and talent becoming staff needs a seat', async () => {
    const seats = require('../services/billing/subscriptions');
    const roles = Object.fromEntries((await m.Role.findAll({ where: { organization_id: org.organization_id, product_key: 'hr', is_system: true } })).map(r => [r.role_key, r]));
    const used = await seats.seatCount(org.organization_id);
    const room = 3 - used;
    const people = [];
    for (let n = 0; n < room + 2; n += 1) {
      const person = await identity(`talent-${n}-${randomUUID()}@talentpage.example.test`);
      const membership = await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: person.user_id, membership_role: 'member' });
      await m.Talent.create({ organization_id: org.organization_id, user_id: person.user_id });
      people.push(membership);
      const assigned = await request(`/organizations/${org.organization_id}/products/hr/assignments/${membership.membership_id}`, { method: 'PUT', body: { role_id: roles.talent.role_id } });
      assert.equal(assigned.status, 200, JSON.stringify(assigned));
    }
    assert.equal(await seats.seatCount(org.organization_id), used, 'talent are not counted');
    for (let n = 0; n < room; n += 1) assert.equal((await request(`/organizations/${org.organization_id}/products/hr/assignments/${people[n].membership_id}`, { method: 'PUT', body: { role_id: roles.staff.role_id } })).status, 200);
    const full = await request(`/organizations/${org.organization_id}/products/hr/assignments/${people[room].membership_id}`, { method: 'PUT', body: { role_id: roles.staff.role_id } });
    assert.equal(full.code, 'SUBSCRIPTION_SEAT_LIMIT', 'talent moving to staff needs a free seat');
  });
}
