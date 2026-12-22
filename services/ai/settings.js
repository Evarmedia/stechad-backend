// Platform AI configuration: one record edited by platform super admins (platform.ai.manage).
// Until someone saves it, the defaults below apply. Prices are USD per million tokens and only
// feed the spend estimate; free development tiers are priced at 0.
const { registry } = require('./providers');
const fail = (status, code, message = code) => Object.assign(new Error(message), { status, code });
const slot = (model, input, output) => ({ model, input_usd_per_mtok: input, output_usd_per_mtok: output });
const DEFAULTS = Object.freeze({
  enabled: true,
  primary: 'gemini',
  fallback_enabled: true,
  fallback_order: ['groq', 'anthropic'],
  providers: {
    // Google retired 2.5 Flash for new keys (404), and Pro has no free quota, so both slots use 3.5 Flash models.
    gemini: { enabled: true, fast: slot('gemini-3.5-flash-lite', 0, 0), smart: slot('gemini-3.5-flash', 0, 0) },
    groq: { enabled: true, fast: slot('llama-3.1-8b-instant', 0, 0), smart: slot('llama-3.3-70b-versatile', 0, 0) },
    anthropic: { enabled: true, fast: slot('claude-haiku-5-5', 0.1, 0.5), smart: slot('claude-opus-5-5', 4, 20) },
  },
  spend_cap_usd: 50,
  legacy_cap: 50,
  default_cap: 50,
  assistant_daily_messages: 100, // per person, Stechad Assistant
});
const KEYS = Object.keys(DEFAULTS);

const invalid = (message) => fail(400, 'AI_SETTINGS_INVALID', message);
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys, name) => {
  if (!plainObject(value) || Object.keys(value).length !== keys.length || keys.some((key) => !(key in value))) throw invalid(`${name} must have exactly: ${keys.join(', ')}`);
};
const bool = (value, name) => { if (typeof value !== 'boolean') throw invalid(`${name} must be true or false`); return value; };
const number = (value, name, max) => { if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw invalid(`${name} must be a number from 0 to ${max}`); return value; };
const whole = (value, name) => { if (!Number.isSafeInteger(value) || value < 0 || value > 1000000) throw invalid(`${name} must be a whole number from 0 to 1000000`); return value; };

// A complete configuration, validated. The client sends the whole record back on save.
function validate(config) {
  const known = Object.keys(registry());
  exactKeys(config, KEYS, 'AI settings');
  bool(config.enabled, 'enabled'); bool(config.fallback_enabled, 'fallback_enabled');
  if (!known.includes(config.primary)) throw invalid('primary must be a known provider');
  if (!Array.isArray(config.fallback_order) || new Set(config.fallback_order).size !== config.fallback_order.length || config.fallback_order.some((key) => !known.includes(key))) throw invalid('fallback_order must list known providers once each');
  exactKeys(config.providers, known, 'providers');
  for (const key of known) {
    const provider = config.providers[key];
    exactKeys(provider, ['enabled', 'fast', 'smart'], `providers.${key}`);
    bool(provider.enabled, `providers.${key}.enabled`);
    for (const name of ['fast', 'smart']) {
      const value = provider[name];
      exactKeys(value, ['model', 'input_usd_per_mtok', 'output_usd_per_mtok'], `providers.${key}.${name}`);
      if (typeof value.model !== 'string' || !/^[\w.:/-]{1,100}$/.test(value.model)) throw invalid(`providers.${key}.${name}.model is not a valid model name`);
      number(value.input_usd_per_mtok, `providers.${key}.${name}.input_usd_per_mtok`, 1000);
      number(value.output_usd_per_mtok, `providers.${key}.${name}.output_usd_per_mtok`, 1000);
    }
  }
  number(config.spend_cap_usd, 'spend_cap_usd', 1000000);
  whole(config.legacy_cap, 'legacy_cap'); whole(config.default_cap, 'default_cap'); whole(config.assistant_daily_messages, 'assistant_daily_messages');
  return config;
}

// The stored record, with any provider added since it was saved taking its defaults.
function withDefaults(config) {
  const known = Object.keys(registry());
  const providers = Object.fromEntries(known.map((key) => [key, config.providers?.[key] || DEFAULTS.providers[key] || { enabled: true, fast: slot('fake-fast', 0, 0), smart: slot('fake-smart', 0, 0) }]));
  return { ...DEFAULTS, ...config, providers, fallback_order: (config.fallback_order || DEFAULTS.fallback_order).filter((key) => known.includes(key)) };
}
async function load(transaction) {
  const row = await require('../../models').AiSettings.findByPk('platform', { transaction });
  return withDefaults(row ? row.config : DEFAULTS);
}
module.exports = { DEFAULTS, validate, withDefaults, load, fail };
