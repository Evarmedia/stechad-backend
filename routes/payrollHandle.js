// How every payroll route answers. `organizationOf` says which organization a request is about; `allow` decides who
// may call; the handler gets the request, that organization and, on HR's pages, the person's payroll rights.
const { fail } = require('../services/billing/domain');

module.exports = (organizationOf) => (allow, action, reply = (res, data) => res.json({ success: true, data })) => async (req, res) => {
  try {
    const organizationId = organizationOf(req);
    if (!organizationId) throw fail(409, 'ORGANIZATION_REQUIRED', 'Select an organization first');
    const rights = await allow(req);
    const data = await action(req, organizationId, rights);
    reply(res.set('Cache-Control', 'no-store'), data);
  } catch (error) {
    // The name and message only: a database error also carries the values it was given.
    if (!error.status) console.error('Payroll request failed:', req.method, req.route?.path, error.name, error.message);
    res.status(error.status || 500).json({ success: false, code: error.code || 'PAYROLL_REQUEST_FAILED', message: error.status ? error.message : 'Payroll request failed. Try again.', ...Object.fromEntries(['problems', 'blockers', 'retry_at'].filter((key) => error[key]).map((key) => [key, error[key]])) });
  }
};
