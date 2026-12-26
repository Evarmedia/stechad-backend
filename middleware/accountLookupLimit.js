const { rateLimit } = require('express-rate-limit');
// Looking up the names of bank accounts is guessable, so each person gets 10 a minute across every route that does it.
module.exports = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: (req) => req.user.user_id, handler: (req, res) => res.status(429).json({ success: false, code: 'PAYROLL_LOOKUP_LIMITED', message: 'Too many account checks. Try again in a minute.' }) });
