// Shared HTTP call and error shape for the REST adapters (Gemini, Groq).
// Every adapter error carries `kind`, which decides fallback in services/ai/index.js:
// unavailable (rate limit, 5xx, timeout, network, rejected key) and refused fall back;
// request (our own bad request) and invalid (unusable output) do not.
const providerError = (kind, code = `AI_PROVIDER_${kind.toUpperCase()}`) => Object.assign(new Error(code), { kind, code });
const timeoutMs = () => Number(process.env.AI_TIMEOUT_MS || 30000);
async function postJson(url, headers, body) {
  let response;
  try { response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs()), redirect: 'error' }); }
  catch { throw providerError('unavailable', 'AI_PROVIDER_TIMEOUT'); }
  const payload = await response.json().catch(() => null);
  if (response.status === 429) throw providerError('unavailable', 'AI_PROVIDER_RATE_LIMITED');
  if (response.status >= 500) throw providerError('unavailable');
  // A rejected key is our configuration, but another provider can still serve the request.
  if (response.status === 401 || response.status === 403) throw providerError('unavailable', 'AI_PROVIDER_AUTH');
  if (!response.ok || !payload) throw providerError('request');
  return payload;
}
function parseJson(text) {
  try { return JSON.parse(text); } catch { throw providerError('invalid'); }
}
module.exports = { providerError, postJson, parseJson, timeoutMs };
