// Text placed into HTML. sendEmail escapes its replacements with this, so its callers must not.
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
module.exports = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ENTITIES[character]);
