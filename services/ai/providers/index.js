// The providers platform admin can choose from. The test provider exists only under NODE_ENV=test.
const REAL = { gemini: require('./gemini'), groq: require('./groq'), anthropic: require('./anthropic') };
const registry = () => (process.env.NODE_ENV === 'test' ? { ...REAL, fake: require('./fake') } : REAL);
module.exports = { registry };
