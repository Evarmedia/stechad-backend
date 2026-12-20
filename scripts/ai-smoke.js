#!/usr/bin/env node
// Manual check that each AI provider with a key answers, using the default fast and smart models.
// The only code that calls real providers; automated tests use the test provider.
// It touches no database. Send fake text only.
//   node scripts/ai-smoke.js            every provider with a key
//   node scripts/ai-smoke.js groq       one provider
require('dotenv').config();
const { DEFAULTS } = require('../services/ai/settings');
const { registry } = require('../services/ai/providers');

const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false };
const request = { system: 'You are a connectivity check. Answer in JSON.', prompt: 'Reply with the word "pong" in the reply field.', schema };

(async () => {
  const only = process.argv[2];
  let failed = false;
  for (const provider of Object.values(registry())) {
    if (only && provider.key !== only) continue;
    if (!provider.configured()) { console.log(`${provider.key}: skipped (no API key)`); continue; }
    for (const slot of ['fast', 'smart']) {
      const { model } = DEFAULTS.providers[provider.key][slot];
      const started = Date.now();
      try {
        const answer = await provider.generate({ ...request, model });
        console.log(`${provider.key} ${slot} ${model}: ok in ${Date.now() - started} ms, ${answer.input_tokens}+${answer.output_tokens} tokens, reply ${JSON.stringify(answer.output.reply)}`);
      } catch (error) {
        failed = true;
        console.log(`${provider.key} ${slot} ${model}: ${error.code || error.message} (${error.kind || 'unexpected'})`);
      }
    }
  }
  process.exitCode = failed ? 1 : 0;
})();
