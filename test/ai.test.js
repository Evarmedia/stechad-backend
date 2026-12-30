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

test('the free plan can include AI, but only with a monthly limit', () => {
  const d = require('../services/billing/domain'), { planLimit } = require('../services/billing/usage');
  const free = (ai) => d.planValues({ plan_key: 'free', version: 2, name: 'Free', currency: 'NGN', base_amount_minor: 0, seat_amount_minor: 0, included_seats: 5, features: { 'hr.core': { enabled: true }, 'hr.ai': ai } });
  for (const ai of [{ enabled: true }, { enabled: true, included_units: 0 }, { enabled: true, hard_limit: 20 }]) assert.throws(() => free(ai), { code: 'BILLING_FEATURE_INVALID', message: /monthly limit/ });
  const plan = free({ enabled: true, included_units: 20 });
  assert.equal(d.featureEnabled(plan, 'hr.ai'), true);
  assert.equal(planLimit({ effectivePlan: plan, subscription: { status: 'active' } }, 'hr.ai'), 20);
  assert.equal(d.featureEnabled(free({ enabled: false }), 'hr.ai'), false);
});

test('work summary input: long enough to improve, not too long, and only the text is passed on', () => {
  const { inputFrom, task } = require('../services/ai/tasks/workSummary');
  for (const text of [undefined, 7, '', 'fixed the printer', ` ${'x'.repeat(19)} `, 'x'.repeat(2001)]) assert.throws(() => inputFrom({ text }), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(inputFrom({ text: '  fixed d printer nd called 3 client  ', name: 'Ada' }), { note: 'fixed d printer nd called 3 client' });
  assert.match(task.system, /Never add tasks/);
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

const pdfFile = (text = 'fake CV') => ({ mimetype: 'application/pdf', buffer: Buffer.from(`%PDF-1.4 ${text}`) });
test('document input: only real PDF or image files, as base64; renamed files are refused', () => {
  const { documentFrom } = require('../services/ai/document');
  assert.deepEqual(documentFrom(pdfFile(), ['application/pdf']), { mime_type: 'application/pdf', data: Buffer.from('%PDF-1.4 fake CV').toString('base64') });
  const png = { mimetype: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]) };
  assert.equal(documentFrom(png, ['image/png', 'application/pdf']).mime_type, 'image/png');
  assert.throws(() => documentFrom(undefined, ['application/pdf']), { code: 'VALIDATION_ERROR', message: 'Choose a file first.' });
  assert.throws(() => documentFrom(png, ['application/pdf']), { code: 'VALIDATION_ERROR', message: /PDF file/ });
  assert.throws(() => documentFrom({ mimetype: 'application/pdf', buffer: png.buffer }, ['application/pdf']), { code: 'VALIDATION_ERROR' });
  assert.throws(() => documentFrom({ mimetype: 'image/heic', buffer: Buffer.from('xx') }, ['image/jpeg', 'image/png', 'application/pdf']), { message: 'AI can read a JPG, PNG or PDF file. Choose one of those.' });
});

test('document options: a JSON object of bounded, trimmed string lists; answers keep only allowed options', () => {
  const { optionsFrom, pick } = require('../services/ai/document');
  assert.deepEqual(optionsFrom(JSON.stringify({ languages: [' English ', 'English', ''], other: ['x'] }), ['languages', 'certifications']), { languages: ['English'], certifications: [] });
  assert.deepEqual(optionsFrom(undefined, ['languages']), { languages: [] });
  assert.throws(() => optionsFrom('{nope', ['languages']), { code: 'VALIDATION_ERROR' });
  assert.throws(() => optionsFrom('[]', ['languages']), { code: 'VALIDATION_ERROR' });
  assert.throws(() => optionsFrom(JSON.stringify({ languages: [1] }), ['languages']), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(pick(['english', 'Klingon', 'ENGLISH', 'French'], ['English', 'French']), ['English', 'French']);
});

test('document tasks are served by Gemini and Claude only; Groq is skipped', () => {
  const { registry } = require('../services/ai/providers');
  const real = registry();
  assert.deepEqual(['gemini', 'groq', 'anthropic'].filter((key) => real[key].capabilities.includes('document')), ['gemini', 'anthropic']);
  const chain = ai.chainFor(settings(), 'document', providers({ gemini: provider('gemini', { capabilities: ['text', 'document'] }), anthropic: provider('anthropic', { capabilities: ['text', 'document'] }) }));
  assert.deepEqual(chain, ['gemini', 'anthropic']);
});

test('Gemini sends the file inline before the prompt', async () => {
  const gemini = require('../services/ai/providers/gemini');
  const realFetch = global.fetch; let sent;
  global.fetch = async (url, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 }); };
  try { await gemini.generate({ model: 'm', system: 's', prompt: 'p', schema: {}, file: { mime_type: 'application/pdf', data: 'QUJD' } }); }
  finally { global.fetch = realFetch; }
  assert.deepEqual(sent.contents[0].parts, [{ inlineData: { mimeType: 'application/pdf', data: 'QUJD' } }, { text: 'p' }]);
});

test('receipt dates must be real and not in the future', () => {
  const { dateFrom } = require('../services/ai/tasks/receipt');
  const now = new Date('2026-12-21T12:00:00Z');
  assert.equal(dateFrom('2026-12-12', now), '2026-12-12');
  assert.equal(dateFrom('2026-12-22', now), '2026-12-22', 'tomorrow is allowed for time zones');
  assert.equal(dateFrom('2026-12-25', now), null);
  assert.equal(dateFrom('2026-02-30', now), null);
  assert.equal(dateFrom('12/12/2026', now), null);
  assert.equal(dateFrom('', now), null);
});

test('ask your data: plans are checked against the catalog and the organization\'s areas', () => {
  const { validatePlan, availableAreas } = require('../services/ai/tasks/askData/query');
  const all = availableAreas(() => true);
  const core = availableAreas((feature) => feature === 'hr.core');
  const now = new Date('2026-12-21T12:00:00Z');
  const base = { area: 'leave', metric: 'days', group_by: 'department', split_by: '', filters: [], period_from: '', period_to: '', chart: 'bar', title: '' };
  assert.deepEqual(validatePlan(base, all, now), { ...base, period_from: '2025-12', period_to: '2026-12', period_default: true, title: 'Leave days by department' }, 'default period: the last 12 full months and this one');
  assert.equal(validatePlan({ ...base, area: 'applications', metric: 'applications', group_by: 'job' }, core, now), null, 'areas outside the plan');
  assert.equal(validatePlan({ ...base, metric: 'headcount' }, all, now), null, 'a metric from another area');
  assert.equal(validatePlan({ ...base, group_by: 'employee' }, all, now), null, 'no grouping by person');
  assert.equal(validatePlan({ ...base, area: 'people', metric: 'headcount', group_by: 'month' }, all, now), null, 'snapshots have no trend');
  assert.equal(validatePlan({ ...base, area: 'people', metric: 'headcount' }, all, now).period_from, '', 'snapshots have no period');
  assert.equal(validatePlan({ ...base, period_from: '2020-01', period_to: '2026-12' }, all, now), null, 'at most five years');
  assert.equal(validatePlan({ ...base, period_from: '2026-01', period_to: '2027-06' }, all, now).period_to, '2026-12', 'never past this month');
  assert.deepEqual(validatePlan({ ...base, filters: [{ dimension: 'status', values: [' Approved ', 'Approved', '', 7] }] }, all, now).filters, [{ dimension: 'status', values: ['Approved'] }]);
  assert.equal(validatePlan({ ...base, filters: [{ dimension: 'salary', values: ['x'] }] }, all, now), null);
  assert.equal(validatePlan({ ...base, split_by: 'department' }, all, now).split_by, '', 'a split by the grouping itself is dropped');
});

test('ask your data: charts must fit the result', () => {
  const { chartFor } = require('../services/ai/tasks/askData/query');
  const plan = (extra) => ({ area: 'leave', metric: 'days', group_by: 'department', chart: 'pie', ...extra });
  const rows = (count, columns = 2) => ({ columns: Array(columns).fill('x'), rows: Array.from({ length: count }, (_, i) => [`g${i}`, i]) });
  assert.equal(chartFor(plan(), rows(4)), 'pie');
  assert.equal(chartFor(plan(), rows(7)), 'bar', 'too many slices');
  assert.equal(chartFor(plan(), rows(4, 3)), 'bar', 'several series');
  assert.equal(chartFor(plan({ area: 'performance', metric: 'average_score' }), rows(4)), 'bar', 'averages are not parts of a whole');
  assert.equal(chartFor(plan({ chart: 'line' }), rows(4)), 'bar', 'lines only over time');
  assert.equal(chartFor(plan({ group_by: 'month', chart: 'pie' }), rows(4)), 'line');
  assert.equal(chartFor(plan(), rows(1)), 'table');
  assert.equal(chartFor(plan({ chart: 'table' }), rows(3)), 'bar', 'the table always shows, so a chart joins it from two rows');
});

test('ask your data: the plan schema offers only the organization\'s areas, and no person grouping exists', () => {
  const { planTask } = require('../services/ai/tasks/askData');
  const { availableAreas } = require('../services/ai/tasks/askData/query');
  const { AREAS } = require('../services/ai/tasks/askData/catalog');
  const task = planTask(availableAreas((feature) => feature === 'hr.core'));
  assert.equal(task.slot, 'fast');
  assert.ok(!task.schema.properties.area.enum.includes('applications'));
  assert.ok(task.schema.properties.area.enum.includes('leave'));
  const groupings = Object.values(AREAS).flatMap((area) => Object.keys(area.dimensions));
  assert.deepEqual(groupings.filter((key) => /user|person|employee|name|email|talent_id/.test(key)), []);
});

test('talent search: filters are checked against the catalog and the pool\'s own values', () => {
  const { checkFilters, task } = require('../services/ai/tasks/talentSearch');
  const known = { specialization: ['Electrician', 'Plumber'], certifications: [], languages: ['German', 'English'], project_types: [], country: ['Germany'] };
  const { filters, notes } = checkFilters([
    { field: 'specialization', values: ['electrician', 'Welder'] },
    { field: 'specialization', values: ['Plumber'] },
    { field: 'skill_level', values: ['expert', 'advanced'] },
    { field: 'years_min', values: ['5'] },
    { field: 'years_max', values: ['ninety'] },
    { field: 'has_car', values: ['yes'] },
    { field: 'is_vetted', values: ['maybe'] },
    { field: 'availability', values: ['Available'] },
    { field: 'date_of_birth', values: ['1990'] },
  ], known);
  assert.deepEqual(filters, [
    { field: 'specialization', kind: 'list', values: ['Electrician'], label: 'Specialisation: Electrician' },
    { field: 'skill_level', kind: 'level', values: ['advanced', 'expert'], label: 'Skill level: advanced or above' },
    { field: 'years_min', kind: 'number', values: ['5'], label: 'At least 5 years of experience' },
    { field: 'has_car', kind: 'yesno', values: ['yes'], label: 'Has a car' },
    { field: 'availability', kind: 'choice', values: ['available'], label: 'Availability: available' },
  ], 'known values are matched case-insensitively; a level passes it and every level above; a field given twice keeps the first; nothing outside the catalog passes');
  assert.deepEqual(notes, ['No talent in your pool has specialisation Welder.', 'Couldn\'t use "ninety" for years of experience.', 'Couldn\'t use "maybe" for vetted.']);
  assert.ok(!task.schema.properties.filters.items.properties.field.enum.some((field) => /birth|gender|^age|national/.test(field)), 'no protected attribute can be filtered on');
});
