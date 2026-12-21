const Anthropic = require('@anthropic-ai/sdk');
const { jsonSchemaOutputFormat } = require('@anthropic-ai/sdk/helpers/json-schema');
const { providerError, timeoutMs } = require('./http');
let client;
// The gateway falls back to other providers itself, so the SDK retries once at most.
const claude = () => (client ||= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: timeoutMs() }));
module.exports = {
  key: 'anthropic', name: 'Anthropic Claude', capabilities: ['text', 'document'],
  configured: () => Boolean(process.env.ANTHROPIC_API_KEY),
  async models() {
    const ids = [];
    for await (const entry of claude().models.list({ limit: 100 }, { timeout: 10000, maxRetries: 0 })) ids.push(entry.id);
    return ids;
  },
  async generate({ model, system, prompt, schema, file, timeout }) {
    const content = file
      ? [{ type: file.mime_type === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: file.mime_type, data: file.data } }, { type: 'text', text: prompt }]
      : prompt;
    let response;
    try {
      response = await claude().messages.parse({ model, max_tokens: 16000, system, messages: [{ role: 'user', content }], output_config: { format: jsonSchemaOutputFormat(schema) } }, timeout ? { timeout } : undefined);
    } catch (error) {
      if (error instanceof Anthropic.APIError) console.warn(`AI provider anthropic answered ${error.status}: ${error.status === 400 ? error.error?.error?.type || '' : String(error.message).slice(0, 300)}`);
      if (error instanceof Anthropic.RateLimitError) throw providerError('unavailable', 'AI_PROVIDER_RATE_LIMITED');
      if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) throw providerError('unavailable', 'AI_PROVIDER_AUTH');
      if (error instanceof Anthropic.APIConnectionError) throw providerError('unavailable', 'AI_PROVIDER_TIMEOUT');
      if (error instanceof Anthropic.NotFoundError) throw providerError('unavailable', 'AI_PROVIDER_MODEL_NOT_FOUND');
      if (error instanceof Anthropic.APIError && (error.status ?? 0) >= 500) throw providerError('unavailable');
      if (error instanceof Anthropic.APIError) throw providerError('request');
      throw providerError('invalid');
    }
    if (response.stop_reason === 'refusal') throw providerError('refused');
    if (response.stop_reason === 'max_tokens' || !response.parsed_output) throw providerError('invalid');
    return { output: response.parsed_output, input_tokens: response.usage?.input_tokens || 0, output_tokens: response.usage?.output_tokens || 0 };
  },
};
