// Behind a hosting proxy (Render), Express reads the client's IP and the https scheme from X-Forwarded-*
// headers only when it trusts the proxy. Without it, every request seems to come from the proxy, so all
// users share one rate-limit bucket. TRUST_PROXY is the number of proxy hops in front of the app; Express's
// other forms (true, false, or a list of addresses) also work. Production defaults to one hop; other
// environments trust none, so a client can't forge its address locally.
function trustProxy(value = process.env.TRUST_PROXY, env = process.env.NODE_ENV) {
  const setting = value === undefined || String(value).trim() === '' ? (env === 'production' ? '1' : 'false') : String(value).trim();
  if (setting === 'true') return true;
  if (setting === 'false') return false;
  if (/^\d+$/.test(setting)) return Number(setting);
  return setting;
}
module.exports = { trustProxy };
