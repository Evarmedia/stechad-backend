// The providers platform admin can choose from. The test provider exists only under NODE_ENV=test.
const REAL = { gemini: require('./gemini'), groq: require('./groq'), anthropic: require('./anthropic') };
const registry = () => (process.env.NODE_ENV === 'test' ? { ...REAL, fake: require('./fake') } : REAL);
// Each configured provider's model list, cached for 10 minutes; null when it can't be fetched,
// so the AI page falls back to typing a model name.
const cache = new Map();
async function modelsFor(provider) {
  if (!provider.configured() || !provider.models) return null;
  const hit = cache.get(provider.key);
  if (hit && hit.until > Date.now()) return hit.models;
  const models = await provider.models().catch((error) => { console.warn(`AI provider ${provider.key} model list failed: ${error.message}`); return null; });
  // A failed list is remembered for a minute, so a provider that's down doesn't slow every page load.
  cache.set(provider.key, { models, until: Date.now() + (models ? 10 * 60 : 60) * 1000 });
  return models;
}
module.exports = { registry, modelsFor, clearModelCache: () => cache.clear() };
