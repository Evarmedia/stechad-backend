// The Terms and Conditions and Privacy Policy a new account agrees to.
// Raise TERMS_VERSION when either document changes in a way people must accept again;
// the frontend sends the version it showed, so a stale page cannot accept old terms.
// 2: the Privacy Policy lists the AI providers that process data (subprocessors).
const TERMS_VERSION = 2;

const acceptance = (at = new Date()) => ({ terms_version: TERMS_VERSION, terms_accepted_at: at });

module.exports = { TERMS_VERSION, acceptance };
