const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const preview = require('../services/talentPreview');
const { trustProxy } = require('../utils/trustProxy');

const page = { organization: { name: 'Kora & Co', slug: 'kora' }, hide_from_search: false, content: { logo_url: '/api/public/talent-pages/kora/media/logo', sections: [{ type: 'hero', title: 'Work with Kora', body: 'We build **apps** in [Lagos](https://x.test).', image_url: '/api/public/talent-pages/kora/media/hero' }] } };
const job = { job: { title: 'Site engineer', description: 'Build <bridges>.' } };
const JOB_ID = '6f1c2b8e-1d2a-4c3b-9a8e-0f1e2d3c4b5a';
const gone = () => Promise.reject(Object.assign(new Error('missing'), { status: 404 }));
function pages({ view = () => page, jobView = () => job } = {}) {
  const calls = [];
  return { calls, publicView: async (slug) => { calls.push(['page', slug]); return view(slug); }, publicJob: async (slug, id) => { calls.push(['job', slug, id]); return jobView(slug, id); } };
}
const env = { BACKEND_PROD_URL: 'https://api.example.test/', FRONTEND_PROD_URL: 'https://app.example.test' };
const render = (input, service = pages()) => preview.render({ requestOrigin: 'https://forged.example.test', ...input }, service, env);

test('a talent page preview carries its title, hero text and image, and points at the app address', async () => {
  const service = pages();
  const { status, html, maxAge } = await render({ slug: 'kora' }, service);
  assert.equal(status, 200); assert.equal(maxAge, 300);
  assert.deepEqual(service.calls, [['page', 'kora']]);
  assert.match(html, /<title>Join Kora &amp; Co&#39;s talent pool<\/title>/);
  assert.match(html, /property="og:description" content="We build apps in Lagos\."/);
  assert.match(html, /property="og:image" content="https:\/\/api\.example\.test\/api\/public\/talent-pages\/kora\/media\/hero"/);
  assert.match(html, /property="og:url" content="https:\/\/app\.example\.test\/talent\/kora"/);
  assert.match(html, /twitter:card" content="summary_large_image"/);
  assert.doesNotMatch(html, /noindex/);
});

test('a job preview names the role; hidden pages ask not to be indexed; missing pages are 404', async () => {
  const { html } = await render({ slug: 'kora', jobId: JOB_ID }, pages({ view: () => ({ ...page, hide_from_search: true }) }));
  assert.match(html, /<title>Site engineer · Kora &amp; Co<\/title>/);
  assert.match(html, /content="Build &lt;bridges&gt;\."/);
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, new RegExp(`og:url" content="https://app\\.example\\.test/talent/kora/jobs/${JOB_ID}"`));
  assert.equal((await render({ slug: 'gone' }, pages({ view: gone }))).status, 404);
  const closed = await render({ slug: 'kora', jobId: JOB_ID }, pages({ jobView: gone }));
  assert.match(closed.html, /<title>Join Kora/, 'a closed role falls back to the page preview');
  const service = pages();
  const refused = await render({ slug: '../admin' }, service);
  assert.equal(refused.status, 404); assert.deepEqual(service.calls, [], 'a bad slug never reaches storage');
  assert.equal((await render({ slug: 'kora', jobId: 'not-an-id' }, service)).status, 404);
});

test('when storage fails the preview is plain and cached briefly', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { status, html, maxAge } = await render({ slug: 'kora' }, pages({ view: () => { throw new Error('database down'); } }));
  assert.equal(status, 200); assert.equal(maxAge, 30);
  assert.match(html, /<title>Talent pool \| STECHAD<\/title>/);
  assert.equal(preview.plain('a'.repeat(300)).length, 200);
});

test('addresses come from configuration: the app for the shared link, the backend for images, never a forged Host', async () => {
  assert.equal(preview.appOrigin({ FRONTEND_PROD_URL: 'https://app.stechad.com/', FRONTEND_URL: 'http://localhost:8080' }), 'https://app.stechad.com');
  assert.equal(preview.appOrigin({ FRONTEND_PROD_URL: 'not a url', FRONTEND_URL: 'http://localhost:8080/x' }), 'http://localhost:8080');
  assert.equal(preview.appOrigin({}), null);
  assert.equal(preview.backendOrigin({ BACKEND_PROD_URL: 'https://api.stechad.com/api' }, 'https://forged.example.test'), 'https://api.stechad.com');
  assert.equal(preview.backendOrigin({}, 'https://api.stechad.com'), 'https://api.stechad.com', 'the request only when nothing is configured');
  const { html } = await render({ slug: 'kora' });
  assert.doesNotMatch(html, /forged/);
});

test('a slow database gets the plain preview after the lookup time limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  const pending = render({ slug: 'kora' }, pages({ view: () => new Promise(() => {}) }));
  await Promise.resolve(); t.mock.timers.tick(preview.LOOKUP_TIMEOUT_MS);
  const { status, html, maxAge } = await pending;
  assert.equal(status, 200); assert.equal(maxAge, 30); assert.match(html, /<title>Talent pool \| STECHAD<\/title>/);
});

test('the route answers bots with HTML, cache and robots headers, and keeps invite codes out', async (t) => {
  t.mock.method(preview, 'render', async (input) => ({ status: 200, html: `<p>${input.slug}|${input.jobId}|${input.requestOrigin}</p>`, maxAge: 300, noindex: true }));
  const app = express();
  app.set('trust proxy', 1);
  app.use('/talent', require('../routes/talentPreviewRoutes'));
  const server = app.listen(0); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${base}/talent/kora?invite=secret`, { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('cache-control'), /max-age=300, s-maxage=300/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex');
  assert.equal(await page.text(), `<p>kora|undefined|https://127.0.0.1:${server.address().port}</p>`, 'https comes from the trusted proxy');
  assert.match(await (await fetch(`${base}/talent/kora/jobs/${JOB_ID}`)).text(), new RegExp(`kora\\|${JOB_ID}\\|`));
});

test('trust proxy: one hop in production, none elsewhere, and TRUST_PROXY overrides', () => {
  assert.equal(trustProxy(undefined, 'production'), 1);
  assert.equal(trustProxy('', 'production'), 1);
  assert.equal(trustProxy(undefined, 'development'), false);
  assert.equal(trustProxy('2', 'production'), 2);
  assert.equal(trustProxy('false', 'production'), false);
  assert.equal(trustProxy('true', 'development'), true);
  assert.equal(trustProxy('loopback, 10.0.0.0/8', 'production'), 'loopback, 10.0.0.0/8');
});
