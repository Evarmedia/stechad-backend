// Handlers put the caught error's text in `error`, next to a message written for people. That text can name
// tables, hosts or files, so it goes to the log and never to the client.
module.exports = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body?.success !== false || body.error === undefined) return json(body);
    const { error, ...rest } = body;
    if (res.statusCode >= 500) console.error(`${req.method} ${req.baseUrl}${req.path} failed:`, error);
    return json(rest);
  };
  next();
};
