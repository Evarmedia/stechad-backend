process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../services/ai');
const settingsStore = require('../services/ai/settings');
const { providerError } = require('../services/ai/providers/http');
const { LEGACY_PLAN_ID } = require('../services/billing/domain');

const provider = (key, { configured = true, capabilities = ['text'] } = {}) => ({ key, capabilities, configured: () => configured });
const providers = (overrides = {}) => ({ gemini: provider('gemini'), groq: provider('groq'), anthropic: provider('anthropic'), ...overrides });
const settings = (overrides = {}) => ({ ...settingsStore.withDefaults(settingsStore.DEFAULTS), ...overrides });

test('the chain is the primary, then the fallback order, at most three providers', () => {
  assert.deepEqual(ai.chainFor(settings(), 'text', providers()), ['gemini', 'groq', 'anthropic']);
  assert.deepEqual(ai.chainFor(settings({ primary: 'anthropic' }), 'text', providers()), ['anthropic', 'groq']);
  const four = { ...providers(), fake: provider('fake') };
  assert.equal(ai.chainFor(settings({ fallback_order: ['groq', 'anthropic', 'fake'] }), 'text', four).length, 3);
});

test('the chain skips providers that are disabled, have no key, or cannot do the task', () => {
  const base = settings();
  const disabled = settings({ providers: { ...base.providers, groq: { ...base.providers.groq, enabled: false } } });
  assert.deepEqual(ai.chainFor(disabled, 'text', providers()), ['gemini', 'anthropic']);
  assert.deepEqual(ai.chainFor(base, 'text', providers({ gemini: provider('gemini', { configured: false }) })), ['groq', 'anthropic']);
  assert.deepEqual(ai.chainFor(base, 'vision', providers({ anthropic: provider('anthropic', { capabilities: ['text', 'vision'] }) })), ['anthropic']);
});

test('with fallback off only the primary is tried, and nothing when it cannot serve', () => {
  assert.deepEqual(ai.chainFor(settings({ fallback_enabled: false }), 'text', providers()), ['gemini']);
  assert.deepEqual(ai.chainFor(settings({ fallback_enabled: false }), 'text', providers({ gemini: provider('gemini', { configured: false }) })), []);
});

test('provider failures fall back; our own bad requests and unusable answers stop', async () => {
  const calls = [];
  const answer = await ai.runChain(['gemini', 'groq', 'anthropic'], async (key) => {
    calls.push(key);
    if (key === 'gemini') throw providerError('unavailable');
    if (key === 'groq') throw providerError('refused');
    return 'done';
  });
  assert.deepEqual(answer, { key: 'anthropic', attempts: 3, value: 'done' });
  assert.deepEqual(calls, ['gemini', 'groq', 'anthropic']);
  for (const kind of ['request', 'invalid']) {
    const tried = [];
    await assert.rejects(ai.runChain(['gemini', 'groq'], async (key) => { tried.push(key); throw providerError(kind); }), (error) => error.kind === kind && error.attempts === 1);
    assert.deepEqual(tried, ['gemini']);
  }
  await assert.rejects(ai.runChain([], async () => 'never'), (error) => error.code === 'AI_NO_PROVIDER');
});

test('answers must match the task schema', () => {
  const schema = { type: 'object', properties: { title: { type: 'string' }, skills: { type: 'array', items: { type: 'string' } }, level: { type: 'string', enum: ['junior', 'senior'] } }, required: ['title', 'skills'], additionalProperties: false };
  assert.equal(ai.matches(schema, { title: 'Engineer', skills: ['Go'], level: 'senior' }), true);
  assert.equal(ai.matches(schema, { title: 'Engineer' }), false);
  assert.equal(ai.matches(schema, { title: 'Engineer', skills: [3] }), false);
  assert.equal(ai.matches(schema, { title: 'Engineer', skills: [], level: 'mid' }), false);
  assert.equal(ai.matches(schema, { title: 'Engineer', skills: [], extra: true }), false);
  assert.equal(ai.matches(schema, 'Engineer'), false);
});

test('cost uses the slot price per million tokens', () => {
  assert.equal(ai.costOf({ input_usd_per_mtok: 4, output_usd_per_mtok: 20 }, 1000000, 500000), 14);
  assert.equal(ai.costOf({ input_usd_per_mtok: 0, output_usd_per_mtok: 0 }, 5000, 5000), 0);
});

test('caps: legacy has its own, a plan cap wins, and plans without one use the default', () => {
  const caps = settings({ legacy_cap: 50, default_cap: 30 });
  const current = (plan, status = 'active') => ({ subscription: { status }, effectivePlan: { base_amount_minor: 500000, seat_amount_minor: 0, features: {}, ...plan } });
  assert.deepEqual(ai.capFor(current({ plan_id: LEGACY_PLAN_ID, base_amount_minor: 0 }), caps), { legacy: true, limit: 50 });
  assert.deepEqual(ai.capFor(current({ plan_id: 'old-paid' }), caps), { legacy: false, limit: 30 });
  const capped = { 'hr.ai': { enabled: true, included_units: 200, hard_limit: null, unit_amount_minor: 0 } };
  assert.deepEqual(ai.capFor(current({ plan_id: 'new-paid', features: capped }), caps), { legacy: false, limit: 200 });
  const uncapped = { 'hr.ai': { enabled: true, included_units: null, hard_limit: null, unit_amount_minor: 0 } };
  assert.deepEqual(ai.capFor(current({ plan_id: 'new-paid', features: uncapped }), caps), { legacy: false, limit: 30 });
});

test('older plan versions include AI except the free plan', () => {
  const { featureEnabled } = require('../services/billing/domain');
  assert.equal(featureEnabled({ plan_key: 'pro', features: {} }, 'hr.ai'), true);
  assert.equal(featureEnabled({ plan_key: 'legacy', features: {} }, 'hr.ai'), true);
  assert.equal(featureEnabled({ plan_key: 'free', features: {} }, 'hr.ai'), false);
  assert.equal(featureEnabled({ plan_key: 'pro', features: { 'hr.ai': { enabled: false } } }, 'hr.ai'), false);
});

test('settings validation accepts the defaults and rejects bad values', () => {
  const valid = settings();
  assert.equal(settingsStore.validate(structuredClone(valid)).spend_cap_usd, 50);
  const reject = (change, pattern) => { const value = structuredClone(valid); change(value); assert.throws(() => settingsStore.validate(value), (error) => error.code === 'AI_SETTINGS_INVALID' && pattern.test(error.message)); };
  reject((value) => { value.primary = 'openai'; }, /primary/);
  reject((value) => { value.fallback_order = ['groq', 'groq']; }, /fallback_order/);
  reject((value) => { value.spend_cap_usd = -1; }, /spend_cap_usd/);
  reject((value) => { value.legacy_cap = 2.5; }, /legacy_cap/);
  reject((value) => { value.providers.groq.fast.model = 'bad model'; }, /model/);
  reject((value) => { value.extra = true; }, /exactly/);
  reject((value) => { delete value.providers.anthropic; }, /providers/);
});

test('only super admins can change AI settings; every platform role can view them', () => {
  const { ROLES } = require('../services/platformCatalog');
  const role = (key) => ROLES.find((entry) => entry.role_key === key).permission_keys;
  assert.ok(role('platform_super_admin').includes('platform.ai.manage'));
  for (const key of ['platform_operator', 'platform_viewer']) {
    assert.ok(role(key).includes('platform.ai.read'));
    assert.ok(!role(key).includes('platform.ai.manage'));
  }
});

test('the test provider follows its script', async () => {
  const fake = require('../services/ai/providers/fake');
  fake.script.push({ fail: 'unavailable' }, { output: { reply: 'pong' } });
  await assert.rejects(fake.generate({}), (error) => error.kind === 'unavailable');
  assert.deepEqual((await fake.generate({})).output, { reply: 'pong' });
  assert.deepEqual((await fake.generate({})).output, { ok: true });
});

test('a plan can cap AI requests but never price them', () => {
  const d = require('../services/billing/domain');
  const plan = (ai) => d.planValues({ plan_key: 'growth', version: 1, name: 'Growth', currency: 'NGN', base_amount_minor: 100, seat_amount_minor: 0, included_seats: 1, features: { 'hr.core': { enabled: true }, 'hr.ai': ai } });
  assert.equal(plan({ enabled: true, included_units: 200, hard_limit: null, unit_amount_minor: 0 }).features['hr.ai'].included_units, 200);
  assert.throws(() => plan({ enabled: true, included_units: 200, hard_limit: null, unit_amount_minor: 5 }), { code: 'BILLING_FEATURE_INVALID' });
});

test('the free plan cannot include AI', () => {
  const d = require('../services/billing/domain');
  assert.throws(() => d.planValues({ plan_key: 'free', version: 2, name: 'Free', currency: 'NGN', base_amount_minor: 0, seat_amount_minor: 0, included_seats: 5, features: { 'hr.core': { enabled: true }, 'hr.ai': { enabled: true } } }), { code: 'BILLING_FEATURE_INVALID' });
});

test('the seeded Free plan has no AI and the seeded legacy plan has it', () => {
  const d = require('../services/billing/domain');
  assert.equal(d.featureEnabled({ plan_key: 'free', features: d.defaultFeatures() }, 'hr.ai'), false);
  assert.equal(d.featureEnabled({ plan_key: 'legacy', features: d.defaultFeatures() }, 'hr.ai'), true);
});

test('job draft input: title required, fields trimmed and bounded, nothing unexpected passed on', () => {
  const { inputFrom, task } = require('../services/ai/tasks/jobDescription');
  assert.throws(() => inputFrom({ location: 'Lagos' }, 'Kora'), { code: 'VALIDATION_ERROR' });
  assert.throws(() => inputFrom({ title: 'x'.repeat(201) }, 'Kora'), { code: 'VALIDATION_ERROR' });
  assert.throws(() => inputFrom({ title: 'Engineer', skills: 'React' }, 'Kora'), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(inputFrom({ title: ' Backend engineer ', location: '', skills: ['Node.js', 'Node.js', ' '], skill_options: ['Node.js', 'Go'], salary: '9m', email: 'x@y.z' }, 'Kora'),
    { organization: 'Kora', title: 'Backend engineer', skills_already_chosen: ['Node.js'], allowed_skills: ['Node.js', 'Go'] });
  assert.equal(task.slot, 'fast');
  assert.match(task.system, /Never invent salary/);
});

test('a retired or unknown model falls back to the next provider, and its reason is logged, not shown', async () => {
  const { postJson } = require('../services/ai/providers/http');
  const realFetch = global.fetch, realWarn = console.warn, warned = [];
  global.fetch = async () => new Response(JSON.stringify({ error: { message: 'This model models/old is no longer available' } }), { status: 404 });
  console.warn = (line) => warned.push(line);
  try { await assert.rejects(postJson('https://generativelanguage.googleapis.com/x', {}, {}), { kind: 'unavailable', code: 'AI_PROVIDER_MODEL_NOT_FOUND' }); }
  finally { global.fetch = realFetch; console.warn = realWarn; }
  assert.match(warned[0], /generativelanguage\.googleapis\.com answered 404: This model models\/old is no longer available/);
});

test('the Gemini default models are ones Google still serves to new keys', () => {
  assert.deepEqual([settingsStore.DEFAULTS.providers.gemini.fast.model, settingsStore.DEFAULTS.providers.gemini.smart.model], ['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
});

test('model lists are cached; a failed list is remembered briefly and never throws', async () => {
  const { modelsFor, clearModelCache } = require('../services/ai/providers');
  clearModelCache();
  let calls = 0, fails = true;
  const provider = { key: 'listed', configured: () => true, models: async () => { calls += 1; if (fails) throw new Error('down'); return ['a']; } };
  const realWarn = console.warn; console.warn = () => {};
  try {
    assert.equal(await modelsFor(provider), null);
    fails = false;
    assert.equal(await modelsFor(provider), null, 'the failure is cached for a minute');
    assert.equal(calls, 1);
    clearModelCache();
    assert.deepEqual(await modelsFor(provider), ['a']);
    assert.deepEqual(await modelsFor(provider), ['a']);
    assert.equal(calls, 2);
    assert.equal(await modelsFor({ ...provider, key: 'nokey', configured: () => false }), null);
  } finally { console.warn = realWarn; clearModelCache(); }
});

test('a bad-request reason is not logged, since it can quote the request', async () => {
  const { postJson } = require('../services/ai/providers/http');
  const realFetch = global.fetch, realWarn = console.warn, warned = [];
  global.fetch = async () => new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'Bad value near "secret employee note"' } }), { status: 400 });
  console.warn = (line) => warned.push(line);
  try { await assert.rejects(postJson('https://generativelanguage.googleapis.com/x', {}, {}), { kind: 'request' }); }
  finally { global.fetch = realFetch; console.warn = realWarn; }
  assert.equal(warned[0], 'AI provider generativelanguage.googleapis.com answered 400: INVALID_ARGUMENT');
});
