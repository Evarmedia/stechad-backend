const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
// Limits on guessing passwords and on asking for emailed codes. They run after validation, so every spelling of an address is one key.
// shortcut: counted in memory per server process, move to a shared store when the API runs on more than one.
const limit = (max, key, code, message, options) => rateLimit({ windowMs: 15 * 60 * 1000, limit: max, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: key, handler: (req, res) => res.status(429).json({ success: false, code, message }), ...options });
// One IPv6 connection owns a whole block of addresses, so ipKeyGenerator counts the block.
const email = (req) => req.body.email, address = (req) => ipKeyGenerator(req.ip);

const signIn = (max, key, options) => limit(max, key, 'SIGN_IN_LIMITED', 'Too many sign-in attempts. Wait 15 minutes, or reset your password.', options);
const wrongOnly = { skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.statusCode !== 401 };
const signInLimits = [
  signIn(10, (req) => `${address(req)} ${req.body.email}`, wrongOnly),
  signIn(100, address, wrongOnly), // an office or mobile network shares one address
  signIn(50, email), // guesses spread over many addresses; high, so one attacker can't lock the owner out
];

const codeEmail = (max, key) => limit(max, key, 'CODE_EMAILS_LIMITED', 'Too many codes requested. Wait 15 minutes, then try again.');
const codeEmailLimits = [codeEmail(30, address), codeEmail(5, email)];

module.exports = { signInLimits, codeEmailLimits };
