// Which websites may call the API from a browser: exactly the configured origins. Requests without an
// Origin header (servers, curl, same-origin pages) are allowed.
module.exports = (urls) => {
  const allowed = new Set(urls.filter(Boolean).flatMap((url) => { try { return [new URL(url.trim()).origin]; } catch { return []; } }));
  return (origin, callback) => (!origin || allowed.has(origin) ? callback(null, true) : callback(new Error(`Origin ${origin} not allowed by CORS`)));
};
