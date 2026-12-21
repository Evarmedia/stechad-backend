// Shared HTTP call and error shape for the REST adapters (Gemini, Groq).
// Every adapter error carries `kind`, which decides fallback in services/ai/index.js:
// unavailable (rate limit, 5xx, timeout, network, rejected key) and refused fall back;
// request (our own bad request) and invalid (unusable output) do not.
const providerError = (kind, code = `AI_PROVIDER_${kind.toUpperCase()}`) => Object.assign(new Error(code), { kind, code });
const timeoutMs = () => Number(process.env.AI_TIMEOUT_MS || 30000);
async function postJson(url, headers, body, timeout = timeoutMs()) {
  let response;
  try { response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect: 'error' }); }
  catch { throw providerError('unavailable', 'AI_PROVIDER_TIMEOUT'); }
  const payload = await response.json().catch(() => null);
  // The provider's reason, for the server log only. Bad-request messages can quote the request, so for
  // those only the provider's error code is logged; never the prompt.
  if (!response.ok) {
    const safe = [404, 429, 401, 403].includes(response.status) || response.status >= 500;
    console.warn(`AI provider ${new URL(url).hostname} answered ${response.status}: ${safe ? String(payload?.error?.message || '').slice(0, 300) : String(payload?.error?.status || payload?.error?.code || payload?.error?.type || '')}`);
  }
  if (response.status === 429) throw providerError('unavailable', 'AI_PROVIDER_RATE_LIMITED');
  // An unknown or retired model is our configuration, but another provider can still serve the request.
  if (response.status === 404) throw providerError('unavailable', 'AI_PROVIDER_MODEL_NOT_FOUND');
  if (response.status >= 500) throw providerError('unavailable');
  // A rejected key is our configuration, but another provider can still serve the request.
  if (response.status === 401 || response.status === 403) throw providerError('unavailable', 'AI_PROVIDER_AUTH');
  if (!response.ok || !payload) throw providerError('request');
  return payload;
}
// A provider's model list, for the platform AI page's dropdowns.
async function getJson(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!response.ok) throw providerError('unavailable');
  return response.json();
}
function parseJson(text) {
  try { return JSON.parse(text); } catch { throw providerError('invalid'); }
}
module.exports = { providerError, postJson, getJson, parseJson, timeoutMs };
