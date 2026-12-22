// The AI gateway: the only way features reach an AI provider. `run(task, input, ctx)` checks the
// platform switch, the organization's own switch, the spend cap, its plan and its monthly allowance;
// a platform task (ctx.platform, for platform staff) has no organization: only the switch and the cap apply;
// asks the primary provider, falling back to the next ones when allowed; validates the answer;
// logs the action (never its prompt or answer); and counts one request against the allowance.
//
// A task is { key, slot: 'fast'|'smart', capability: 'text'|'document', system, prompt(input) -> string,
// schema } where schema is the JSON Schema the answer must match. A 'document' task also passes
// ctx.file = { mime_type, data (base64) }: one PDF or image, sent with the prompt and never stored.
// A task may set timeout_ms when its answers take longer than AI_TIMEOUT_MS (30 seconds by default).
const path = require('node:path');
const { Op } = require('sequelize');
const db = require('../../config/database');
const settingsStore = require('./settings');
const { registry } = require('./providers');
const { providerError } = require('./providers/http');
const { fail } = settingsStore;
const models = () => require('../../models');
// Provider-side failures move on to the next provider; our own bad requests and unusable answers stop.
const FALLS_BACK = new Set(['unavailable', 'refused']);
const MAX_PROVIDERS = 3; // the primary and up to 2 more
const DAY = 86400000;

// Providers to try, in order: the primary, then the fallback order, keeping only providers that
// are enabled, have a key and can do the task. With fallback off, only the primary.
function chainFor(settings, capability, providers = registry()) {
  const order = [settings.primary, ...settings.fallback_order.filter((key) => key !== settings.primary)];
  const usable = order.filter((key) => providers[key] && settings.providers[key]?.enabled && providers[key].configured() && providers[key].capabilities.includes(capability));
  if (!settings.fallback_enabled) return usable[0] === settings.primary ? [settings.primary] : [];
  return usable.slice(0, MAX_PROVIDERS);
}
async function runChain(chain, call) {
  let attempts = 0, error;
  for (const key of chain) {
    attempts += 1;
    try { return { key, attempts, value: await call(key) }; }
    catch (caught) { error = caught; if (!FALLS_BACK.has(caught.kind)) break; }
  }
  throw Object.assign(error || providerError('unavailable', 'AI_NO_PROVIDER'), { attempts });
}
// Enough of JSON Schema to reject an answer that is not the shape the task asked for.
function matches(schema, value) {
  switch (schema?.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const properties = schema.properties || {};
      return (schema.required || []).every((key) => key in value)
        && Object.entries(properties).every(([key, inner]) => !(key in value) || matches(inner, value[key]))
        && (schema.additionalProperties !== false || Object.keys(value).every((key) => key in properties));
    }
    case 'array': return Array.isArray(value) && (!schema.items || value.every((item) => matches(schema.items, item)));
    case 'string': return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    default: return true;
  }
}
const costOf = (price, inputTokens, outputTokens) => (inputTokens * price.input_usd_per_mtok + outputTokens * price.output_usd_per_mtok) / 1e6;
const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const monthKey = (now = new Date()) => now.toISOString().slice(0, 7);
async function monthSpend(transaction) {
  return Number(await models().AiUsage.sum('cost_usd', { where: { created_at: { [Op.gte]: monthStart() } }, transaction }) || 0);
}

// The organization's AI allowance this billing period; null when billing is not enforced.
// Preserved legacy HR has its own cap; a plan with no AI cap of its own uses the default cap.
async function allowance(organizationId, settings, transaction) {
  const current = await require('../billing/subscriptions').requireAccess(organizationId, 'hr', { transaction, feature: 'hr.ai' });
  if (!current) return null;
  const usage = require('../billing/usage');
  const period = usage.periodFor(current.subscription);
  const used = (await usage.counts(current.subscription, period, transaction))['hr.ai'];
  return { ...capFor(current, settings), used, period_end: period.end };
}
function capFor(current, settings) {
  const legacy = current.effectivePlan.plan_id === require('../billing/domain').LEGACY_PLAN_ID;
  return { legacy, limit: legacy ? settings.legacy_cap : require('../billing/usage').planLimit(current, 'hr.ai') ?? settings.default_cap };
}
const day = (value) => new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
async function guard(organizationId, settings, charge = true, platform = false) {
  if (!settings.enabled) throw fail(503, 'AI_DISABLED', 'AI is turned off for now. Everything else works as usual.');
  if (platform) {
    if (await monthSpend() >= settings.spend_cap_usd) throw fail(503, 'AI_SPEND_CAP', 'AI is paused until next month. Everything else works as usual.');
    return null;
  }
  const organization = await models().Organization.findByPk(organizationId, { attributes: ['organization_id', 'status', 'settings'] });
  if (!organization || organization.status !== 'active') throw fail(403, 'ORGANIZATION_UNAVAILABLE');
  if (organization.settings?.ai_enabled === false) throw fail(403, 'AI_ORG_DISABLED', 'Your organization has turned AI off. An organization admin can turn it back on in Organization settings.');
  if (await monthSpend() >= settings.spend_cap_usd) throw fail(503, 'AI_SPEND_CAP', 'AI is paused until next month. Everything else works as usual.');
  if (!charge) return null;
  const current = await allowance(organizationId, settings);
  if (current && current.used >= current.limit) {
    const upgrade = current.legacy ? '' : ' Upgrade your plan for more.';
    throw Object.assign(fail(409, 'AI_QUOTA_EXHAUSTED', `Your organization has used this period's AI requests. They reset on ${day(current.period_end)}.${upgrade}`), { retry_at: current.period_end });
  }
  return current;
}

// Log the action and, when it succeeded, count it against the allowance in one transaction.
async function record(entry, current) {
  await db.transaction(async (transaction) => {
    if (current) await require('../productAccess').lockOrganization(entry.organization_id, transaction);
    const row = await models().AiUsage.create(entry, { transaction });
    if (!current || entry.error_code) return;
    try {
      await require('../billing/usage').record({ organizationId: entry.organization_id, feature: 'hr.ai', resourceId: row.usage_id, transaction, limit: current.limit });
    } catch (error) {
      // shortcut: two requests racing past the allowance check can both finish; the loser is logged but not
      // counted, so an organization can exceed its cap by its number of concurrent requests. Reserve the
      // request before calling the provider if that ever matters.
      if (error.code !== 'SUBSCRIPTION_USAGE_LIMIT') throw error;
    }
  });
}

// charge: false is for the second call of one user action (a summary after a plan): it is logged and
// priced, but neither checked against nor counted towards the allowance. platform: true runs a platform
// staff task: no organization and no allowance, logged with organization_id null, counted in the spend cap.
async function run(task, input, { organizationId, userId = null, file, charge = true, platform = false }) {
  if (platform) organizationId = null;
  const settings = await settingsStore.load();
  const current = await guard(organizationId, settings, charge, platform);
  const providers = registry();
  const chain = chainFor(settings, task.capability || 'text', providers);
  const request = { system: task.system, prompt: task.prompt(input), schema: task.schema, ...(file ? { file } : {}), ...(task.timeout_ms ? { timeout: task.timeout_ms } : {}) };
  const spent = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  let provider = null, model = null;
  const entry = (extra) => ({ organization_id: organizationId, user_id: userId, task_key: task.key, provider_key: provider, model, ...spent, ...extra });
  let result;
  try {
    result = await runChain(chain, async (key) => {
      const price = settings.providers[key][task.slot || 'fast'];
      provider = key; model = price.model;
      const answer = await providers[key].generate({ ...request, model: price.model });
      spent.input_tokens += answer.input_tokens; spent.output_tokens += answer.output_tokens;
      spent.cost_usd += costOf(price, answer.input_tokens, answer.output_tokens);
      if (!matches(task.schema, answer.output)) throw providerError('invalid', 'AI_OUTPUT_INVALID');
      return answer.output;
    });
  } catch (error) {
    try { await record(entry({ attempts: error.attempts || 1, fell_back: (error.attempts || 1) > 1, error_code: (error.code || 'AI_FAILED').slice(0, 40) }), current); }
    finally { spendAlerts(settings); }
    if (error.kind === 'invalid') throw fail(502, 'AI_OUTPUT_INVALID', 'The AI answer could not be used. Try again.');
    throw fail(503, 'AI_UNAVAILABLE', 'AI is unavailable right now. Try again in a moment; everything else works as usual.');
  }
  // Recorded outside the provider try: a failed log write must not turn a paid answer into a second, failed row.
  try { await record(entry({ attempts: result.attempts, fell_back: result.key !== chain[0] }), current); }
  finally { spendAlerts(settings); }
  return result.value;
}
// A failed answer can still cost tokens, so every attempt checks the spend alerts, in the background.
const spendAlerts = (settings) => checkSpend(settings).catch((error) => console.error('AI spend alert failed:', error.message));

// Platform super admins hear once a month when spend reaches 80% of the cap, and again at 100%
// (when AI pauses for everyone until the month ends or the cap is raised).
async function checkSpend(settings) {
  if (!settings.spend_cap_usd) return;
  const spent = await monthSpend();
  const level = spent >= settings.spend_cap_usd ? 100 : spent >= 0.8 * settings.spend_cap_usd ? 80 : 0;
  if (!level) return;
  const month = monthKey();
  const due = await db.transaction(async (transaction) => {
    const { AiSettings } = models();
    let row = await AiSettings.findByPk('platform', { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) row = await AiSettings.create({ settings_key: 'platform', config: {}, alerts: {} }, { transaction }); // {} keeps the defaults in force until an admin saves
    const sent = row.alerts?.[month] || [];
    if (sent.includes(level)) return false;
    await row.update({ alerts: { [month]: [...sent, level] } }, { transaction });
    return true;
  });
  if (due) await alertSuperAdmins(level, spent, settings.spend_cap_usd);
}
async function alertSuperAdmins(level, spent, cap) {
  const { PlatformRole, PlatformRoleGrant, User } = models();
  const role = await PlatformRole.findOne({ where: { role_key: 'platform_super_admin' } });
  const grants = role ? await PlatformRoleGrant.findAll({ where: { role_id: role.role_id, status: 'active' }, attributes: ['user_id'] }) : [];
  const users = await User.unscoped().findAll({ where: { user_id: grants.map((grant) => grant.user_id) }, attributes: ['email'] });
  const to = [...new Set(users.map((user) => user.email).filter(Boolean))];
  const money = (value) => `$${value.toFixed(2)}`;
  const subject = level === 100 ? 'AI is paused: the monthly spend cap is reached' : 'AI spend has reached 80% of the monthly cap';
  const message = level === 100
    ? `AI spend this month is ${money(spent)}, which reaches the ${money(cap)} cap. AI is paused for every organization until next month or until the cap is raised.`
    : `AI spend this month is ${money(spent)} of the ${money(cap)} cap. At 100% AI pauses for every organization until next month.`;
  if (!to.length) return;
  if (process.env.NODE_ENV !== 'production' && process.env.AI_EMAILS_ENABLED !== 'true') { console.log(`[AI email not sent outside production] ${subject} (${to.length} recipient${to.length === 1 ? '' : 's'})`); return; }
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const url = `${(process.env.FRONTEND_URL || '').replace(/\/$/, '')}/platform-admin.html?view=ai`;
  await require('../../utils/sendEmail')({ to, subject, htmlFilePath: path.join(__dirname, '../../templates/billingNotice.html'), replacements: { title: escape(subject), message: escape(message), cta_url: escape(url), cta_label: 'Open AI settings', cta_display: 'block', organization: 'STECHAD' } });
}

// Usage rows are kept for 12 months.
async function purgeUsage(now = new Date()) {
  return { deleted: await models().AiUsage.destroy({ where: { created_at: { [Op.lt]: new Date(+now - 365 * DAY) } } }) };
}
function startScheduler() {
  const runPurge = () => purgeUsage().catch((error) => console.error('AI usage clean-up failed:', error.message));
  runPurge();
  setInterval(runPurge, 6 * 3600000).unref();
}

module.exports = { run, chainFor, runChain, matches, costOf, capFor, allowance, monthSpend, monthStart, checkSpend, purgeUsage, startScheduler };
