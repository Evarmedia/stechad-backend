// Text placed into an HTML email template. sendEmail substitutes values as-is, so anything a
// customer typed (organization or person names) is escaped first.
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
module.exports = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ENTITIES[character]);
