// Test provider: answers from a script, so automated tests never call a real provider or need a key.
// Push { output } or { fail: '<kind>' } onto `script`; an empty script answers { ok: true }.
const { providerError } = require('./http');
const fake = {
  key: 'fake', name: 'Test provider', capabilities: ['text', 'document'], script: [], calls: [],
  configured: () => true,
  models: async () => ['fake-fast', 'fake-smart'],
  async generate(request) {
    fake.calls.push(request);
    const step = fake.script.shift() || { output: { ok: true } };
    if (step.fail) throw providerError(step.fail);
    return { output: step.output, input_tokens: step.input_tokens ?? 10, output_tokens: step.output_tokens ?? 5 };
  },
};
module.exports = fake;
