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
  const email = require.resolve('../utils/sendEmail'); require.cache[email] = { id: email, filename: email, loaded: true, exports: async (mail) => { sent.push(mail); } };
  const sent = [];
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
    // The models already made these columns; rebuild them from the migration so its checks and keys apply.
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').down(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261213160000-talent-pool-leave').up(db.getQueryInterface(), Sequelize);
    await db.getQueryInterface().dropTable({ tableName: 'talent_pool_invites', schema });
    await require('../migrations/20261213190000-talent-pool-invites').up(db.getQueryInterface(), Sequelize);
    await require('../migrations/20261221120000-talent-duplicate-dismissals').up(db.getQueryInterface(), Sequelize);
    for (const name of ['20261122100000-managed-auth-sessions', '20261122110000-explicit-platform-authority', '20261122120000-product-access', '20261122130000-hr-product-access-cutover']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await db.query(`ALTER TABLE "${schema}".organizations ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await execute(process.execPath, ['scripts/migrate-tenancy.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    await execute(process.execPath, ['scripts/migrate-product-access.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    for (const name of ['20261202120000-product-billing', '20261211130000-billing-payment-providers', '20261212120000-billing-payment-mode', '20261212130000-billing-payment-expired']) await require(`../migrations/${name}`).up(db.getQueryInterface(), Sequelize);
    await execute(process.execPath, ['scripts/migrate-billing.js', '--apply', '--database-url', url, '--schema', schema], { cwd: root });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/api', require('../routes/productRoutes')); app.use('/api/organizations', require('../routes/organizationRoutes')); app.use('/api/public', require('../routes/publicRoutes')); app.use('/api/auth', require('../routes/authRoutes')); app.use('/api/jobs', require('../routes/jobsRoutes'));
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

    await m.Job.create({ organization_id: org.organization_id, title: 'Frontend Engineer', company: 'Kora Studio', location: 'Lagos', description: 'React', job_type: 'full-time', status: 'active', show_on_talent_page: true, posted_by: owner.user_id });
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

    const body_rich = { type: 'doc', content: [{ type: 'paragraph', attrs: { size: 'l' }, content: [{ type: 'text', text: 'We build ' }, { type: 'text', text: 'apps', marks: [{ type: 'bold' }, { type: 'color', attrs: { color: 'accent' } }] }] }] };
    const styled = await save({ ...edited, sections: edited.sections.map(s => s.type === 'hero' ? { ...s, body_rich } : s) }, published.data.revision);
    assert.equal(styled.status, 200, JSON.stringify(styled));
    assert.equal((await request(page() + '/publish', { body: { revision: styled.data.revision } })).data.has_unpublished_changes, false);
    const hero = (await request('/public/talent-pages/kora-studio', { actor: null })).data.content.sections[0];
    assert.deepEqual(hero.body_rich, body_rich, 'rich text reaches the public page unchanged'); assert.equal(hero.body, 'We build apps');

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

  test('the library lists the newest 200 images and any older one the page uses', async () => {
    const [usedId, spareId] = [(await upload(png, 'old.png')).data.file.file_id, (await upload(png, 'old-spare.png')).data.file.file_id];
    const current = (await request(page())).data;
    assert.equal((await request(page() + '/draft', { method: 'PUT', body: { content: { ...current.draft, logo_file_id: usedId } } })).status, 200);
    const later = await m.StoredFile.bulkCreate(Array.from({ length: 200 }, (_, n) => ({ organization_id: org.organization_id, owner_user_id: owner.user_id, object_name: `later-${n}.png`, purpose: 'talent-page', created_at: new Date(Date.now() + 60000 + n) })));
    const listed = (await request(page() + '/media')).data.files.map(file => file.file_id);
    assert.deepEqual(new Set(listed.slice(0, 200)), new Set(later.map(row => row.file_id)));
    assert.ok(listed.includes(usedId)); assert.ok(!listed.includes(spareId)); assert.equal(new Set(listed).size, listed.length);
    await m.StoredFile.destroy({ where: { file_id: later.map(row => row.file_id) } });
    const saved = (await request(page())).data;
    assert.equal((await request(page() + '/draft', { method: 'PUT', body: { content: { ...saved.draft, logo_file_id: current.draft.logo_file_id } } })).status, 200);
  });

  test('a background image follows the same rules as any other image; one in a hidden section is not in the public view', async () => {
    const [fileId, hiddenId] = [(await upload(png, 'bg.png')).data.file.file_id, (await upload(png, 'hidden.png')).data.file.file_id];
    const background = (image_file_id) => ({ style: { background: { kind: 'image', image_file_id, overlay: 'ink', overlay_opacity: 40 } } });
    const current = (await request(page())).data;
    const save = (about, faq) => request(page() + '/draft', { method: 'PUT', body: { content: { ...current.draft, sections: current.draft.sections.map(s => s.type === 'about' ? { ...s, ...about } : s.type === 'faq' ? { ...s, ...faq, enabled: false } : s) } } });
    assert.equal((await save(background(randomUUID()))).code, 'TALENT_PAGE_MEDIA_UNKNOWN');
    assert.equal((await save(background(fileId), background(hiddenId))).status, 200);
    assert.equal((await request(page() + `/media/${fileId}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE');
    assert.equal((await request(`/public/talent-pages/kora-studio/media/${fileId}`, { actor: null })).status, 404, 'not public while only in the draft');
    assert.equal((await request(page() + '/publish', { body: {} })).status, 200);
    const view = await request('/public/talent-pages/kora-studio', { actor: null });
    assert.deepEqual(view.data.content.sections.find(s => s.type === 'about').style.background, { kind: 'image', image_url: `/api/public/talent-pages/kora-studio/media/${fileId}`, overlay: 'ink', overlay_opacity: 40 });
    assert.doesNotMatch(JSON.stringify(view), /file_id/); assert.ok(!JSON.stringify(view).includes(hiddenId));
    assert.equal((await request(`/public/talent-pages/kora-studio/media/${fileId}`, { actor: null })).status, 302);
    // Off the draft but still published: it stays in the library until the page is published without it.
    assert.equal((await save({}, {})).status, 200);
    assert.equal((await request(page() + `/media/${fileId}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE');
    assert.equal((await request(page() + '/publish', { body: {} })).status, 200);
    assert.equal((await request(page() + `/media/${fileId}`, { method: 'DELETE' })).data.deleted, true);
  });

  test('item pictures and video covers follow the same image rules, and a new section round-trips', async () => {
    const names = ['person', 'logo', 'photo', 'cover', 'hidden'];
    const ids = {}; for (const name of names) ids[name] = (await upload(png, `${name}.png`)).data.file.file_id;
    const current = (await request(page())).data;
    const added = (picture) => [
      { id: 'people', type: 'testimonials', enabled: true, title: 'What people say', items: [{ title: 'Ada', text: 'Great team.', image_file_id: picture }, { title: 'Bola', text: 'Fair pay.' }] },
      { id: 'clients', type: 'logos', enabled: true, title: 'Clients', items: [{ title: 'Lumen', image_file_id: ids.logo, url: 'https://lumen.example.test' }] },
      { id: 'photos', type: 'gallery', enabled: true, title: 'Our office', items: [{ title: 'The studio', image_file_id: ids.photo }] },
      { id: 'film', type: 'video', enabled: true, title: 'A day here', body: '', video_url: 'https://youtu.be/dQw4w9WgXcQ', image_file_id: ids.cover },
      { id: 'old-photos', type: 'gallery', enabled: false, title: 'Old office', items: [{ title: 'Before', image_file_id: ids.hidden }] },
    ];
    const save = (sections) => request(page() + '/draft', { method: 'PUT', body: { content: { ...current.draft, sections: [...current.draft.sections, ...sections] } } });
    assert.equal((await save(added(randomUUID()))).code, 'TALENT_PAGE_MEDIA_UNKNOWN');
    const saved = await save(added(ids.person));
    assert.equal(saved.status, 200, JSON.stringify(saved));
    for (const name of names) assert.equal((await request(page() + `/media/${ids[name]}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE', name);
    assert.equal((await request(page() + '/publish', { body: {} })).data.has_unpublished_changes, false);
    const view = await request('/public/talent-pages/kora-studio', { actor: null });
    const shown = Object.fromEntries(view.data.content.sections.map(s => [s.id, s]));
    const media = (id) => `/api/public/talent-pages/kora-studio/media/${id}`;
    assert.deepEqual(shown.people.items, [{ title: 'Ada', text: 'Great team.', image_url: media(ids.person) }, { title: 'Bola', text: 'Fair pay.' }]);
    assert.deepEqual(shown.clients.items, [{ title: 'Lumen', image_url: media(ids.logo), url: 'https://lumen.example.test' }]);
    assert.deepEqual(shown.photos.items, [{ title: 'The studio', image_url: media(ids.photo) }]); assert.equal(shown.film.image_url, media(ids.cover));
    assert.equal(shown['old-photos'], undefined); assert.ok(!JSON.stringify(view).includes(ids.hidden)); assert.doesNotMatch(JSON.stringify(view), /file_id/);
    for (const name of names.slice(0, 4)) assert.equal((await request(`/public/talent-pages/kora-studio/media/${ids[name]}`, { actor: null })).status, 302, name);
    assert.equal((await request(page() + '/draft', { method: 'PUT', body: { content: current.draft } })).status, 200);
    assert.equal((await request(page() + '/publish', { body: {} })).status, 200);
    assert.equal((await request(page() + `/media/${ids.person}`, { method: 'DELETE' })).data.deleted, true);
  });

  test('a blank section: pictures inside it follow the image rules, unfinished elements save, and its private name never leaves the editor', async () => {
    const ids = {}; for (const name of ['picture', 'cover', 'hidden']) ids[name] = (await upload(png, `${name}.png`)).data.file.file_id;
    const current = (await request(page())).data;
    const blank = (id, name, enabled, picture) => ({ id, type: 'blank', enabled, name, rows: [{ id: 'r1', layout: 'two', columns: [
      { id: 'c1', elements: [{ id: 'e1', type: 'heading', title: '' }, { id: 'e2', type: 'picture', image_file_id: picture }, { id: 'e3', type: 'button' }] },
      { id: 'c2', box: { background: 'surface' }, elements: [{ id: 'e4', type: 'video', video_url: '', image_file_id: ids.cover }, { id: 'e5', type: 'picture', image_file_id: null }] },
    ] }] });
    const save = (sections) => request(page() + '/draft', { method: 'PUT', body: { content: { ...current.draft, sections: [...current.draft.sections, ...sections] } } });
    assert.equal((await save([blank('built', 'Secret plan', true, randomUUID())])).code, 'TALENT_PAGE_MEDIA_UNKNOWN');
    const saved = await save([blank('built', 'Secret plan', true, ids.picture), blank('later', 'Secret idea', false, ids.hidden)]);
    assert.equal(saved.status, 200, JSON.stringify(saved)); assert.equal(saved.data.draft.sections.at(-2).name, 'Secret plan', 'the editor keeps the name');
    for (const [name, id] of Object.entries(ids)) assert.equal((await request(page() + `/media/${id}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE', name);
    assert.equal((await request(`/public/talent-pages/kora-studio/media/${ids.picture}`, { actor: null })).status, 404, 'not public while only in the draft');
    assert.equal((await request(page() + '/publish', { body: {} })).data.has_unpublished_changes, false);
    const view = await request('/public/talent-pages/kora-studio', { actor: null });
    const media = (id) => `/api/public/talent-pages/kora-studio/media/${id}`;
    const { name, ...shown } = blank('built', 'Secret plan', true, ids.picture);
    shown.rows[0].columns[0].elements[1] = { id: 'e2', type: 'picture', image_url: media(ids.picture) };
    shown.rows[0].columns[1].elements = [{ id: 'e4', type: 'video', video_url: '', image_url: media(ids.cover) }, { id: 'e5', type: 'picture', image_url: null }];
    assert.deepEqual(view.data.content.sections.at(-1), shown);
    const sent = JSON.stringify(view); assert.doesNotMatch(sent, /Secret|file_id/); assert.ok(!sent.includes(ids.hidden));
    for (const id of [ids.picture, ids.cover]) assert.equal((await request(`/public/talent-pages/kora-studio/media/${id}`, { actor: null })).status, 302);
    assert.equal((await request(page() + '/draft', { method: 'PUT', body: { content: current.draft } })).status, 200);
    assert.equal((await request(page() + `/media/${ids.picture}`, { method: 'DELETE' })).code, 'TALENT_PAGE_MEDIA_IN_USE', 'still on the published page');
    assert.equal((await request(page() + '/publish', { body: {} })).status, 200);
    assert.equal((await request(page() + `/media/${ids.picture}`, { method: 'DELETE' })).data.deleted, true);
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

  // Slice 2: public jobs and joining a talent pool.
  const job = (organizationId, values = {}) => m.Job.create({ organization_id: organizationId, posted_by: organizationId === org.organization_id ? owner.user_id : lumenOwner.user_id, title: 'Site engineer', company: 'Lumen', location: 'Lagos', description: 'Build things', employment_type: 'contract', experience_level: 'intermediate', status: 'active', show_on_talent_page: true, ...values });
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 1)]);
  function joinForm(fields, cv) { const form = new FormData(); for (const [key, value] of Object.entries(fields)) form.append(key, String(value)); if (cv) form.append('cv', new Blob([cv]), 'cv.pdf'); return form; }
  const join = (slug, actor, fields, cv) => request(`/public/talent-pages/${slug}/join`, { method: 'POST', actor, form: joinForm(fields, cv) });
  let lumen, lumenOwner;
  async function lumenPage() {
    if (lumen) return lumen;
    lumenOwner = await identity('owner@lumen.example.test');
    lumen = await organization('Lumen Works', 'lumen', [[lumenOwner, 'owner']]);
    await moveTo(lumen.organization_id, await plan('studio_lumen', { ...d.defaultFeatures(), 'hr.talent_page': { enabled: true } }));
    assert.equal((await request(page(lumen.organization_id) + '/publish', { body: {}, actor: lumenOwner })).status, 200);
    return lumen;
  }

  test('the migration makes jobs open today public and approves everyone already in a pool', async () => {
    const qi = db.getQueryInterface();
    const open = await job(org.organization_id, { show_on_talent_page: false });
    const closed = await job(org.organization_id, { status: 'closed', show_on_talent_page: false });
    const person = await identity(`pooled-${randomUUID()}@talentpage.example.test`);
    await m.OrganizationMembership.create({ organization_id: org.organization_id, user_id: person.user_id, membership_role: 'member' });
    await m.Talent.create({ organization_id: org.organization_id, user_id: person.user_id });
    // Unwind and reapply in migration order, so the later leave migration stays in place.
    await require('../migrations/20261213160000-talent-pool-leave').down(qi, Sequelize);
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').down(qi, Sequelize);
    await require('../migrations/20261213150000-talent-pool-and-public-jobs').up(qi, Sequelize);
    await require('../migrations/20261213160000-talent-pool-leave').up(qi, Sequelize);
    assert.equal((await m.Job.findByPk(open.jobs_id)).show_on_talent_page, true);
    assert.equal((await m.Job.findByPk(closed.jobs_id)).show_on_talent_page, false);
    assert.equal((await m.Talent.findOne({ where: { organization_id: org.organization_id, user_id: person.user_id } })).pool_status, 'approved');
    await assert.rejects(db.query(`UPDATE "${schema}".talents SET pool_status = 'maybe'`), /talents_pool_status_valid/);
  });

  test('only open jobs marked public show on the talent page, the public job page and the public job board', async () => {
    const o = await lumenPage();
    const shown = await job(o.organization_id, { title: 'Public role' });
    const hidden = await job(o.organization_id, { title: 'Private role', show_on_talent_page: false });
    await job(o.organization_id, { title: 'Closed role', status: 'closed' });
    await job(o.organization_id, { title: 'Expired role', deadline: new Date(Date.now() - 3 * 86400000) });
    const view = await request('/public/talent-pages/lumen', { actor: null });
    assert.deepEqual(view.data.roles.map(r => r.title), ['Public role']);
    const detail = await request(`/public/talent-pages/lumen/jobs/${shown.jobs_id}`, { actor: null });
    assert.equal(detail.status, 200, JSON.stringify(detail)); assert.equal(detail.data.job.job_id, shown.jobs_id);
    assert.equal(detail.data.job.posted_by, undefined, 'only the listed public fields');
    for (const id of [hidden.jobs_id, randomUUID(), 'nope']) assert.equal((await request(`/public/talent-pages/lumen/jobs/${id}`, { actor: null })).code, 'TALENT_PAGE_JOB_NOT_FOUND');
    const board = await request('/jobs?organization_slug=lumen', { actor: null });
    assert.equal(board.status, 200, JSON.stringify(board));
    assert.deepEqual(board.data.jobs.map(j => j.title).sort(), ['Expired role', 'Public role'], 'the job board keeps its own deadline rules but never shows private jobs');
    assert.equal((await request(`/jobs/${hidden.jobs_id}?organization_slug=lumen`, { actor: null })).status, 404);
  });

  test('publishing a job needs the permission: owners, admins and HR admins have it, other roles only when given it', async () => {
    const { resolveTenantContext, runWithTenant } = require('../services/tenantContext');
    const { publicFlag, canPublishJobs } = require('../services/jobPublishing');
    const as = async (person, fn) => runWithTenant(await resolveTenantContext({ userId: person.user_id, organizationId: org.organization_id }), fn);
    assert.equal(await canPublishJobs(owner, { membershipRole: 'owner', permissions: [] }), true, 'organization owners and admins');
    assert.equal(await canPublishJobs(member, { membershipRole: 'member', permissions: ['hr.admin'] }), true, 'HR administrators');
    assert.equal(await canPublishJobs(member, { membershipRole: 'member', permissions: ['hr.recruitment'] }), false, 'recruiters such as project managers');
    assert.equal(await as(member, () => publicFlag(member, undefined)), false, 'everyone else posts for approved talent only');
    assert.equal(await as(member, () => publicFlag(member, false)), false);
    await assert.rejects(as(member, () => publicFlag(member, true)), { code: 'JOB_PUBLISH_FORBIDDEN' });
    await assert.rejects(as(member, () => publicFlag(member, false, true)), { code: 'JOB_PUBLISH_FORBIDDEN' }, 'nor can they hide a public job');
    await assert.rejects(as(member, () => publicFlag(member, 'yes')), { code: 'JOB_PUBLIC_FLAG_INVALID' });
    const role = await m.Role.findOne({ where: { organization_id: org.organization_id, role_key: 'page_editor' } });
    await role.update({ permission_keys: [...role.permission_keys, 'hr.recruitment.publish'] });
    assert.equal(await as(member, () => publicFlag(member, true)), true);
    assert.equal(await as(member, () => publicFlag(member, undefined)), true, 'once allowed, they post publicly by default');
    const me = async (person) => (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${person.token}`, 'X-Organization-ID': org.organization_id } }).then(r => r.json())).data;
    assert.equal((await me(owner)).user.can_publish_jobs, true);
  });

  test('joining needs a verified email, consent and a main skill, and a CV must be a PDF', async () => {
    await lumenPage();
    const unverified = await identity(`unverified-${randomUUID()}@talentpage.example.test`); await unverified.update({ is_verified: false });
    const fields = { consent: true, specialization: 'Welding' };
    assert.equal((await join('lumen', unverified, fields)).code, 'EMAIL_VERIFICATION_REQUIRED');
    const person = await identity(`joiner-${randomUUID()}@talentpage.example.test`);
    assert.equal((await join('lumen', null, fields)).status, 401);
    assert.equal((await join('lumen', person, { specialization: 'Welding' })).code, 'TALENT_POOL_CONSENT_REQUIRED');
    assert.equal((await join('lumen', person, { consent: true, specialization: ' ' })).code, 'TALENT_POOL_SKILL_REQUIRED');
    assert.equal((await join('lumen', person, fields, png)).code, 'TALENT_POOL_CV_INVALID');
    assert.equal((await join('no-such-page', person, fields)).code, 'TALENT_PAGE_NOT_FOUND');
    const hidden = await m.Job.findOne({ where: { organization_id: lumen.organization_id, title: 'Private role' } });
    assert.equal((await join('lumen', person, { ...fields, job_id: hidden.jobs_id })).code, 'TALENT_PAGE_JOB_NOT_FOUND');
    assert.equal(await m.OrganizationMembership.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }), 0, 'nothing is kept from a refused join');
    assert.equal([...stored.keys()].filter(k => k.includes('/resumes/')).length, 0, 'no CV is left behind');
  });

  test('a join waits for approval with no HR access, remembers the role and consent, and the session shows the wait', async () => {
    await lumenPage();
    const person = await identity(`pending-${randomUUID()}@talentpage.example.test`);
    const role = await m.Job.findOne({ where: { organization_id: lumen.organization_id, title: 'Public role' } });
    const joined = await join('lumen', person, { consent: true, specialization: 'Welding', city: 'Ibadan', job_id: role.jobs_id }, pdf);
    assert.equal(joined.status, 201, JSON.stringify(joined));
    assert.deepEqual(joined.data, { organization: { organization_id: lumen.organization_id, name: 'Lumen Works', slug: 'lumen' }, pool_status: 'pending', interested_job_id: role.jobs_id });
    const talent = await m.Talent.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id } });
    assert.equal(talent.joined_via, 'talent_page'); assert.ok(talent.consented_at); assert.deepEqual(talent.specialization, ['Welding']);
    assert.match(talent.cv_object_name, new RegExp(`^organizations/${lumen.organization_id}/resumes/.+\\.pdf$`)); assert.ok(stored.has(talent.cv_object_name));
    assert.equal((await m.User.findByPk(person.user_id)).city, 'Ibadan');
    assert.equal(await m.ProductAssignment.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }), 0, 'no HR access while pending');
    assert.equal(await m.HRProfile.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }), 0);
    assert.equal((await join('lumen', person, { consent: true, specialization: 'Welding' })).data.pool_status, 'pending', 'joining again is harmless');
    assert.equal(await m.OrganizationMembership.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }), 1);
    const session = (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${person.token}` } }).then(r => r.json())).data;
    assert.deepEqual(session.organizations.find(o => o.organization_id === lumen.organization_id).talent_pool, { status: 'pending', interested_job_id: role.jobs_id, can_leave: true });
    assert.equal(session.user.can_publish_jobs, false);
    assert.equal((await join('lumen', lumenOwner, { consent: true, specialization: 'Hiring' })).code, 'TALENT_POOL_ALREADY_MEMBER');
    await talent.update({ pool_status: 'declined' });
    assert.equal((await join('lumen', person, { consent: true, specialization: 'Welding' })).code, 'TALENT_POOL_DECLINED');
  });

  test('without approval a join assigns the talent role at once and uses no HR seat', async () => {
    const seats = require('../services/billing/subscriptions');
    const used = await seats.seatCount(org.organization_id);
    const person = await identity(`open-${randomUUID()}@talentpage.example.test`);
    const joined = await join('kora', person, { consent: true, specialization: 'Plumbing' });
    assert.equal(joined.status, 201, JSON.stringify(joined)); assert.equal(joined.data.pool_status, 'approved');
    const assignment = await m.ProductAssignment.findOne({ where: { organization_id: org.organization_id, user_id: person.user_id, status: 'active' } });
    const talentRole = await m.Role.findOne({ where: { organization_id: org.organization_id, role_key: 'talent', is_system: true } });
    assert.equal(assignment?.role_id, talentRole.role_id);
    assert.equal(await seats.seatCount(org.organization_id), used);
    const session = (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${person.token}`, 'X-Organization-ID': org.organization_id } }).then(r => r.json())).data;
    assert.equal(session.organizations.find(o => o.organization_id === org.organization_id).talent_pool.status, 'approved');
    assert.equal(session.user.role?.role_key ?? session.user.role, 'talent');
  });

  // Slice 4a: deciding on sign-ups, and leaving a pool.
  const signups = (organizationId = lumen.organization_id) => page(organizationId) + '/sign-ups';
  async function pendingPerson(name) {
    await lumenPage();
    const person = await identity(`${name}-${randomUUID()}@talentpage.example.test`);
    const joined = await join('lumen', person, { consent: true, specialization: 'Carpentry' }, pdf);
    assert.equal(joined.data.pool_status, 'pending', JSON.stringify(joined));
    return { person, talent: await m.Talent.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }) };
  }
  const notices = (user) => m.Notification.findAll({ where: { user_id: user.user_id }, order: [['created_at', 'ASC']] });

  test('a pending sign-up notifies the people who decide, in the app only, and shows in the Pending list with counts', async () => {
    sent.length = 0;
    await lumenPage();
    const before = (await notices(lumenOwner)).length;
    const { person, talent } = await pendingPerson('listed');
    const now = await notices(lumenOwner);
    assert.equal(now.length, before + 1);
    assert.equal(now.at(-1).action_url, '/organization/talent-page/sign-ups');
    assert.equal(now.at(-1).organization_id, lumen.organization_id);
    assert.equal(sent.length, 0, 'no email per sign-up');
    const listed = await request(signups(), { actor: lumenOwner });
    assert.equal(listed.status, 200, JSON.stringify(listed));
    const row = listed.data.signups.find((entry) => entry.talent_id === talent.talent_id);
    assert.equal(row.email, person.email); assert.equal(row.skill, 'Carpentry'); assert.equal(row.has_cv, true); assert.equal(row.status, 'pending');
    assert.ok(listed.data.counts.pending >= 1); assert.ok(listed.data.counts.joined_last_30_days >= 1);
    assert.deepEqual(Object.keys(listed.data.counts).sort(), ['approved', 'declined', 'joined_last_30_days', 'pending']);
    assert.match((await request(`${signups()}/${talent.talent_id}/cv`, { actor: lumenOwner })).data.url, /^https:/);
    assert.equal((await request(`${signups()}?status=everyone`, { actor: lumenOwner })).code, 'TALENT_SIGNUPS_STATUS_INVALID');
    assert.equal((await request(`${signups()}/summary`, { actor: lumenOwner })).data.counts.pending, listed.data.counts.pending);
  });

  test('possible duplicates: same phone or same name and birthday, flagged on pending sign-ups only, dismissed per pair', async () => {
    const ada = await pendingPerson('dup-ada'), adaAgain = await pendingPerson('dup-ada-again'), twin = await pendingPerson('dup-twin'), stranger = await pendingPerson('dup-stranger'), gone = await pendingPerson('dup-gone'), run = await pendingPerson('dup-run');
    await m.User.update({ phone_number: '+234 803 555 0101' }, { where: { user_id: ada.person.user_id } });
    await m.User.update({ phone_number: '0803-555-0101' }, { where: { user_id: adaAgain.person.user_id } });
    for (const [row, first, last, birthday] of [[ada, 'Ada', 'Obi', '05-03'], [twin, 'ADA', ' obi', '05-03'], [stranger, 'Ada', 'Obi', '06-03'], [gone, 'Ada', 'Obi', '05-03'], [run, 'Ad', 'aObi', '05-03']]) {
      await m.User.update({ first_name: first, last_name: last }, { where: { user_id: row.person.user_id } });
      await m.Talent.update({ date_of_birth: birthday }, { where: { talent_id: row.talent.talent_id }, individualHooks: true });
    }
    await m.Talent.update({ pool_status: 'declined' }, { where: { talent_id: twin.talent.talent_id } }); // a declined person still counts
    await m.Talent.update({ pool_status: 'left' }, { where: { talent_id: gone.talent.talent_id } }); // someone who left is never shown
    const flags = async (talent) => (await request(signups(), { actor: lumenOwner })).data.signups.find((row) => row.talent_id === talent.talent_id)?.duplicates;
    assert.deepEqual((await flags(ada.talent)).map((row) => [row.talent_id, row.reasons, row.status]).sort(), [
      [adaAgain.talent.talent_id, ['phone'], 'pending'], [twin.talent.talent_id, ['name_birthday'], 'declined'],
    ].sort(), 'phone matched across formats; name ignores case and spaces; a different birthday, a run-together name and people who left are not matches');
    assert.deepEqual(await flags(stranger.talent), []);
    assert.equal((await request(`${signups()}?status=declined`, { actor: lumenOwner })).data.signups.find((row) => row.talent_id === twin.talent.talent_id).duplicates, undefined, 'flags show on pending sign-ups only');
    const dismiss = (talent, other, actor = lumenOwner) => request(`${signups()}/${talent.talent_id}/duplicates/${other.talent_id}/dismiss`, { body: {}, actor });
    assert.equal((await dismiss(adaAgain.talent, ada.talent)).status, 200);
    assert.equal((await dismiss(ada.talent, adaAgain.talent)).status, 200, 'dismissing again is harmless');
    assert.deepEqual((await flags(ada.talent)).map((row) => row.talent_id), [twin.talent.talent_id], 'the dismissed pair is gone, from either side');
    assert.deepEqual(await flags(adaAgain.talent), []);
    assert.equal((await dismiss(ada.talent, { talent_id: 'nope' })).code, 'TALENT_SIGNUP_NOT_FOUND');
    assert.equal((await dismiss(ada.talent, twin.talent, member)).status, 403, 'only people who decide on sign-ups can dismiss');
  });

  test('only people who manage the page decide, and only for their own organization', async () => {
    const { person, talent } = await pendingPerson('guarded');
    assert.equal((await request(signups(), { actor: person })).status, 403);
    assert.equal((await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: person })).status, 403);
    assert.equal((await request(`${signups()}/${talent.talent_id}/cv`, { actor: owner })).status, 403, 'another organization\'s owner');
    assert.equal((await request(`${page()}/sign-ups/${talent.talent_id}/decision`, { body: { decision: 'approve' } })).code, 'TALENT_SIGNUP_NOT_FOUND', 'an id from another organization is not found');
    assert.equal((await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'maybe' }, actor: lumenOwner })).code, 'TALENT_SIGNUP_DECISION_INVALID');
  });

  test('approving gives the talent role, tells the person in the app and by email, and cannot be repeated', async () => {
    const { person, talent } = await pendingPerson('approved');
    sent.length = 0;
    const approved = await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: lumenOwner });
    assert.equal(approved.status, 200, JSON.stringify(approved));
    assert.equal(approved.data.signup.status, 'approved'); assert.ok(approved.data.signup.decided_by);
    const talentRole = await m.Role.findOne({ where: { organization_id: lumen.organization_id, role_key: 'talent', is_system: true } });
    assert.equal((await m.ProductAssignment.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id, status: 'active' } }))?.role_id, talentRole.role_id);
    assert.equal((await notices(person)).at(-1).title, "You're in Lumen Works's talent pool");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 1); assert.equal(sent[0].to, person.email); assert.match(sent[0].replacements.url, /\/talent\/lumen$/);
    assert.equal((await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: lumenOwner })).code, 'TALENT_SIGNUP_ALREADY_DECIDED');
    assert.equal((await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'decline' }, actor: lumenOwner })).code, 'TALENT_SIGNUP_ALREADY_DECIDED', 'approved talent are not declined');
  });

  test('declining sends the fixed polite email, deletes the CV, blocks signing up again, and can still be reversed by approving', async () => {
    const { person, talent } = await pendingPerson('declined');
    const cv = talent.cv_object_name; assert.ok(stored.has(cv));
    sent.length = 0;
    const declined = await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'decline', reason: 'ignored' }, actor: lumenOwner });
    assert.equal(declined.status, 200, JSON.stringify(declined));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stored.has(cv), false, 'the CV is deleted');
    assert.equal((await talent.reload()).cv_object_name, null);
    assert.equal(sent.length, 1); assert.match(sent[0].replacements.message, /has decided not to add you at this time/); assert.doesNotMatch(sent[0].replacements.message, /ignored/);
    assert.equal((await join('lumen', person, { consent: true, specialization: 'Carpentry' })).code, 'TALENT_POOL_DECLINED');
    assert.equal((await request(`${signups()}?status=declined`, { actor: lumenOwner })).data.signups.some((row) => row.talent_id === talent.talent_id), true);
    const reversed = await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: lumenOwner });
    assert.equal(reversed.data.signup.status, 'approved');
  });

  test('talent leave a pool: their role and membership end, the CV goes, applications stay, and joining again starts over', async () => {
    const { person, talent } = await pendingPerson('leaver');
    await request(`${signups()}/${talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: lumenOwner });
    const cv = (await talent.reload()).cv_object_name;
    const session = (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${person.token}` } }).then(r => r.json())).data;
    assert.equal(session.organizations.find(o => o.organization_id === lumen.organization_id).talent_pool.can_leave, true);
    const left = await request(`/organizations/${lumen.organization_id}/talent-pool/leave`, { body: {}, actor: person });
    assert.equal(left.status, 200, JSON.stringify(left));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await m.OrganizationMembership.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id } })).status, 'removed');
    assert.equal(await m.ProductAssignment.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id, status: 'active' } }), 0);
    await talent.reload();
    assert.equal(talent.pool_status, 'left'); assert.equal(talent.cv_object_name, null); assert.ok(talent.pool_left_at); assert.equal(stored.has(cv), false);
    assert.equal((await request(signups() + '?status=approved', { actor: lumenOwner })).data.signups.some((row) => row.talent_id === talent.talent_id), false, 'people who left are not listed');
    assert.equal((await request(`/organizations/${lumen.organization_id}/talent-pool/leave`, { body: {}, actor: person })).code, 'TALENT_POOL_NOT_MEMBER');
    const again = await join('lumen', person, { consent: true, specialization: 'Joinery' });
    assert.equal(again.status, 201, JSON.stringify(again)); assert.equal(again.data.pool_status, 'pending');
    await talent.reload();
    assert.equal(await m.Talent.count({ where: { organization_id: lumen.organization_id, user_id: person.user_id } }), 1, 'the same record is reused');
    assert.deepEqual(talent.specialization, ['Joinery']); assert.equal(talent.pool_left_at, null);
    assert.equal((await m.OrganizationMembership.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id } })).status, 'active');
  });

  test('people with another role cannot leave as talent, and the general leave route cleans up talent the same way', async () => {
    const { person, talent } = await pendingPerson('general');
    const left = await request(`/organizations/${lumen.organization_id}/leave`, { body: {}, actor: person });
    assert.equal(left.status, 200, JSON.stringify(left));
    assert.equal((await talent.reload()).pool_status, 'left');
    const staff = await pendingPerson('staffer');
    await request(`${signups()}/${staff.talent.talent_id}/decision`, { body: { decision: 'approve' }, actor: lumenOwner });
    await m.OrganizationMembership.update({ membership_role: 'admin' }, { where: { organization_id: lumen.organization_id, user_id: staff.person.user_id } });
    assert.equal((await request(`/organizations/${lumen.organization_id}/talent-pool/leave`, { body: {}, actor: staff.person })).code, 'TALENT_POOL_LEAVE_NOT_TALENT');
    const session = (await fetch(origin + '/api/auth/me', { headers: { Authorization: `Bearer ${staff.person.token}` } }).then(r => r.json())).data;
    assert.equal(session.organizations.find(o => o.organization_id === lumen.organization_id).talent_pool.can_leave, false);
  });

  // Slice 4b: email invites to the talent pool.
  const invites = (organizationId = lumen.organization_id) => page(organizationId) + '/invites';
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const codeOf = (mail) => new URL(mail.replacements.url).searchParams.get('invite');

  test('inviting by email: published page only, 20 at a time, managers only, and addresses that cannot be invited are skipped with a reason', async () => {
    await lumenPage();
    const inPool = await pendingPerson('pooled');
    const declined = await pendingPerson('refused');
    await request(`${signups()}/${declined.talent.talent_id}/decision`, { body: { decision: 'decline' }, actor: lumenOwner });
    sent.length = 0;
    const fresh = `fresh-${randomUUID()}@talentpage.example.test`;
    const result = await request(invites(), { body: { emails: [` ${fresh.toUpperCase()} `, fresh, 'not-an-email', inPool.person.email, declined.person.email, lumenOwner.email] }, actor: lumenOwner });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.data.results.map((row) => row.outcome), ['sent', 'duplicate', 'invalid', 'already_in_pool', 'declined', 'already_member']);
    assert.equal(result.data.results[0].email, fresh);
    await settle();
    assert.equal(sent.length, 1); assert.equal(sent[0].to, fresh);
    assert.match(sent[0].replacements.url, /\/talent\/lumen\?invite=[\w-]{20,}$/);
    assert.match(sent[0].replacements.message, /within 14 days/);
    const row = await m.TalentPoolInvite.findOne({ where: { organization_id: lumen.organization_id, email: fresh } });
    assert.notEqual(row.code_hash, codeOf(sent[0]), 'only a hash of the code is stored');
    assert.equal((await request(invites(), { body: { emails: [fresh] }, actor: lumenOwner })).data.results[0].outcome, 'already_invited');
    const listed = await request(invites(), { actor: lumenOwner });
    assert.equal(listed.data.invites[0].email, fresh); assert.equal(listed.data.invites[0].status, 'pending'); assert.equal(listed.data.invites[0].invited_by, 'owner');
    assert.equal(listed.data.limits.per_day, 100); assert.ok(listed.data.limits.sent_today >= 1);
    assert.equal(JSON.stringify(listed.data).includes('code_hash'), false);

    const many = Array.from({ length: 21 }, (_, n) => `many-${n}@talentpage.example.test`);
    assert.equal((await request(invites(), { body: { emails: many }, actor: lumenOwner })).code, 'TALENT_INVITES_TOO_MANY');
    assert.equal((await request(invites(), { body: { emails: [] }, actor: lumenOwner })).code, 'TALENT_INVITES_EMAILS_REQUIRED');
    assert.equal((await request(invites(), { body: { emails: ['x@talentpage.example.test'] }, actor: inPool.person })).status, 403);
    assert.equal((await request(invites(), { actor: owner })).status, 403, "another organization's owner");
  });

  test('an invited person who signs up with that email joins straight away, and the code then stops working', async () => {
    await lumenPage();
    const person = await identity(`invited-${randomUUID()}@talentpage.example.test`);
    sent.length = 0;
    await request(invites(), { body: { emails: [person.email] }, actor: lumenOwner }); await settle();
    const code = codeOf(sent[0]);
    const check = await request(`/public/talent-pages/lumen/invites/${code}`, { actor: null });
    assert.equal(check.status, 200, JSON.stringify(check)); assert.match(check.data.email_hint, /^i•+@talentpage\.example\.test$/);
    assert.equal((await request(`/public/talent-pages/kora-studio/invites/${code}`, { actor: null })).status, 404, "another organization's page");
    const joined = await join('lumen', person, { consent: true, specialization: 'Masonry' });
    assert.equal(joined.status, 201, JSON.stringify(joined)); assert.equal(joined.data.pool_status, 'approved', 'no wait, even though the page asks for approval');
    const talentRole = await m.Role.findOne({ where: { organization_id: lumen.organization_id, role_key: 'talent', is_system: true } });
    assert.equal((await m.ProductAssignment.findOne({ where: { organization_id: lumen.organization_id, user_id: person.user_id, status: 'active' } }))?.role_id, talentRole.role_id);
    const invite = await m.TalentPoolInvite.findOne({ where: { organization_id: lumen.organization_id, email: person.email } });
    assert.equal(invite.status, 'accepted'); assert.equal(invite.accepted_user_id, person.user_id); assert.equal(invite.code_hash, null);
    assert.equal((await request(`/public/talent-pages/lumen/invites/${code}`, { actor: null })).code, 'TALENT_INVITE_NOT_FOUND');
    assert.equal((await request(`${invites()}/${invite.invite_id}/resend`, { body: {}, actor: lumenOwner })).code, 'TALENT_INVITE_CLOSED');
    const audit = await m.AuditLog.findOne({ where: { organization_id: lumen.organization_id, action: 'talent_pool.joined', actor_user_id: person.user_id } });
    assert.equal(audit.changes.invited, true);
  });

  test('a resend gives a new code and 14 more days; a cancelled or expired invite no longer lets anyone skip approval', async () => {
    await lumenPage();
    const resent = await identity(`resent-${randomUUID()}@talentpage.example.test`);
    const revoked = await identity(`revoked-${randomUUID()}@talentpage.example.test`);
    const lapsed = await identity(`lapsed-${randomUUID()}@talentpage.example.test`);
    sent.length = 0;
    await request(invites(), { body: { emails: [resent.email, revoked.email, lapsed.email] }, actor: lumenOwner }); await settle();
    const rows = Object.fromEntries((await m.TalentPoolInvite.findAll({ where: { organization_id: lumen.organization_id, email: [resent.email, revoked.email, lapsed.email] } })).map((row) => [row.email, row]));
    const firstCode = codeOf(sent.find((mail) => mail.to === resent.email));
    sent.length = 0;
    const again = await request(`${invites()}/${rows[resent.email].invite_id}/resend`, { body: {}, actor: lumenOwner }); await settle();
    assert.equal(again.status, 200, JSON.stringify(again)); assert.equal(again.data.invite.send_count, 2);
    assert.notEqual(codeOf(sent[0]), firstCode);
    assert.equal((await request(`/public/talent-pages/lumen/invites/${firstCode}`, { actor: null })).status, 404, 'the old code stops working');
    assert.equal((await request(`/public/talent-pages/lumen/invites/${codeOf(sent[0])}`, { actor: null })).status, 200);

    const cancelled = await request(`${invites()}/${rows[revoked.email].invite_id}/revoke`, { body: {}, actor: lumenOwner });
    assert.equal(cancelled.data.invite.status, 'revoked');
    assert.equal((await join('lumen', revoked, { consent: true, specialization: 'Tiling' })).data.pool_status, 'pending');

    await rows[lapsed.email].update({ expires_at: new Date(Date.now() - 1000) });
    assert.equal((await request(invites(), { actor: lumenOwner })).data.invites.find((row) => row.email === lapsed.email).status, 'expired');
    assert.equal((await join('lumen', lapsed, { consent: true, specialization: 'Roofing' })).data.pool_status, 'pending');
    assert.equal((await request(invites(), { body: { emails: [`renew-${randomUUID()}@talentpage.example.test`] }, actor: lumenOwner })).status, 200);
  });

  test('an expired invite to the same address is renewed, and an organization sends at most 100 invite emails a day', async () => {
    const velaOwner = await identity(`owner-${randomUUID()}@vela.example.test`);
    const vela = await organization('Vela', 'vela', [[velaOwner, 'owner']]);
    await moveTo(vela.organization_id, await plan('studio_vela', { ...d.defaultFeatures(), 'hr.talent_page': { enabled: true } }));
    assert.equal((await request(page(vela.organization_id) + '/invites', { body: { emails: ['early@vela.example.test'] }, actor: velaOwner })).code, 'TALENT_PAGE_NOT_PUBLISHED');
    assert.equal((await request(page(vela.organization_id) + '/publish', { body: {}, actor: velaOwner })).status, 200);
    const target = 'renewed@vela.example.test';
    await request(page(vela.organization_id) + '/invites', { body: { emails: [target] }, actor: velaOwner });
    await m.TalentPoolInvite.update({ expires_at: new Date(Date.now() - 1000) }, { where: { organization_id: vela.organization_id, email: target } });
    const renewed = await request(page(vela.organization_id) + '/invites', { body: { emails: [target] }, actor: velaOwner });
    assert.equal(renewed.data.results[0].outcome, 'sent');
    assert.equal(await m.TalentPoolInvite.count({ where: { organization_id: vela.organization_id, email: target } }), 1, 'renewed, not duplicated');
    // 2 sent so far; fill the day up to 99.
    await m.AuditLog.bulkCreate(Array.from({ length: 97 }, () => ({ organization_id: vela.organization_id, actor_user_id: velaOwner.user_id, action: 'talent_pool.invite_sent', target_type: 'TalentPoolInvite', changes: {} })));
    const over = await request(page(vela.organization_id) + '/invites', { body: { emails: ['a@vela.example.test', 'b@vela.example.test'] }, actor: velaOwner });
    assert.equal(over.status, 429); assert.equal(over.code, 'TALENT_INVITES_DAILY_LIMIT'); assert.match(over.message, /1 left today/);
    assert.equal(await m.TalentPoolInvite.count({ where: { organization_id: vela.organization_id, email: ['a@vela.example.test', 'b@vela.example.test'] } }), 0, 'nothing is sent');
    const last = await request(page(vela.organization_id) + '/invites', { body: { emails: ['a@vela.example.test'] }, actor: velaOwner });
    assert.equal(last.status, 200); assert.equal(last.data.limits.left_today, 0);
  });

  test('a database past the tenancy cutover gets the talent pool same-organization constraints from a migration, so startup verifies', async () => {
    const qi = db.getQueryInterface();
    const migration = require('../migrations/20261213200000-talent-pool-same-organization');
    const verify = () => execute(process.execPath, ['scripts/migrate-tenancy.js', '--verify', '--database-url', url, '--schema', schema], { cwd: root }).then(() => null, (error) => error.stdout + error.stderr);
    // As on a database that ran 20261213150000 after the cutover: plain foreign keys only.
    await migration.down(qi, Sequelize);
    const failure = await verify();
    assert.match(failure, /talents\.pool_decided_by_user_id: missing same-organization constraint/);
    assert.match(failure, /talents\.interested_job_id: missing same-organization constraint/);
    await migration.up(qi, Sequelize);
    assert.equal(await verify(), null);
    await migration.up(qi, Sequelize); // running it again changes nothing
    assert.equal(await verify(), null);
  });
  test('removing the HR referral program drops its tables, balance and permission and keeps the referral code columns', async () => {
    const qi = db.getQueryInterface();
    const t = (name) => `"${schema}"."${name}"`;
    const run = async (sql) => (await db.query(sql))[0];
    const verify = () => execute(process.execPath, ['scripts/migrate-tenancy.js', '--verify', '--database-url', url, '--schema', schema], { cwd: root }).then(() => null, (error) => error.stdout + error.stderr);
    // As on a database from before the removal: the legacy tables, the balance and the key.
    await run(`CREATE TABLE ${t('rewards')} (reward_id uuid PRIMARY KEY, organization_id uuid)`);
    await run(`CREATE TABLE ${t('referrals')} (referral_id uuid PRIMARY KEY, organization_id uuid, referrer_id uuid REFERENCES ${t('users')} (user_id))`);
    await run(`CREATE TABLE ${t('user_rewards')} (user_reward_id uuid PRIMARY KEY, reward_id uuid REFERENCES ${t('rewards')} (reward_id), referral_id uuid REFERENCES ${t('referrals')} (referral_id))`);
    await run(`ALTER TABLE ${t('hr_profiles')} ADD COLUMN reward numeric(10,2) DEFAULT 0`);
    await run(`UPDATE ${t('roles')} SET permission_keys = permission_keys || '["hr.referrals.manage"]'::jsonb WHERE role_key = 'admin' AND organization_id = '${org.organization_id}'`);
    await run(`UPDATE ${t('product_role_templates')} SET roles = jsonb_set(roles, '{0,permission_keys}', (roles->0->'permission_keys') || '["hr.referrals.manage"]'::jsonb)`);
    assert.equal(await verify(), null, 'retired tables are known to tenancy, not unclassified');
    const migration = require('../migrations/20261213210000-remove-hr-referrals');
    await migration.up(qi, Sequelize);
    await migration.up(qi, Sequelize); // running it again changes nothing
    const tables = (await run(`SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' AND tablename IN ('referrals', 'rewards', 'user_rewards')`)).map((row) => row.tablename);
    assert.deepEqual(tables, []);
    const columns = (await run(`SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = '${schema}' AND column_name IN ('reward', 'referral_code', 'referred_by') ORDER BY 1`)).map((row) => row.name);
    assert.deepEqual(columns, ['users.referral_code', 'users.referred_by']);
    assert.equal((await run(`SELECT count(*)::int n FROM ${t('roles')} WHERE permission_keys ? 'hr.referrals.manage'`))[0].n, 0);
    assert.equal((await run(`SELECT count(*)::int n FROM ${t('product_role_templates')} WHERE roles::text LIKE '%hr.referrals.manage%'`))[0].n, 0);
    const admin = (await run(`SELECT permission_keys FROM ${t('roles')} WHERE role_key = 'admin' AND organization_id = '${org.organization_id}'`))[0].permission_keys;
    assert.ok(admin.includes('hr.recruitment'), 'other keys stay');
    assert.equal(await verify(), null);
    // The role stays editable: every key it holds is in the catalog.
    assert.deepEqual(require('../services/hrProductPermissions').normalizeProductPermissions(admin), [...new Set(admin)].sort());
  });
}
