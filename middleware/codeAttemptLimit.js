const { rateLimit } = require('express-rate-limit');
// Five wrong emailed codes per account every 15 minutes, shared by every route that checks one. Asking for a new code does not reset it.
// Runs after validateEmail, so every spelling of an address is one key.
// shortcut: counted in memory per server process, move to a shared store when the API runs on more than one.
module.exports = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: (req) => req.body.email, skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => !res.locals.wrongCode, handler: (req, res) => res.status(429).json({ success: false, code: 'CODE_ATTEMPTS_LIMITED', message: 'Too many wrong codes. Wait 15 minutes, then send a new code.' }) });
