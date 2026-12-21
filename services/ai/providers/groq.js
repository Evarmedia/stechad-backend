const { providerError, postJson, getJson, parseJson } = require('./http');
module.exports = {
  key: 'groq', name: 'Groq', capabilities: ['text'],
  configured: () => Boolean(process.env.GROQ_API_KEY),
  async models() {
    const payload = await getJson('https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${process.env.GROQ_API_KEY}` });
    return (payload.data || []).filter((entry) => entry.active !== false && !/whisper|tts|guard|orpheus|playai/.test(entry.id)).map((entry) => entry.id).sort();
  },
  async generate({ model, system, prompt, schema, timeout }) {
    // JSON mode works on every Groq model; strict schema mode only on some, so the schema rides in the prompt
    // and services/ai/index.js validates the reply.
    const payload = await postJson('https://api.groq.com/openai/v1/chat/completions', { Authorization: `Bearer ${process.env.GROQ_API_KEY}` }, {
      model,
      messages: [{ role: 'system', content: `${system}\n\nReply with one JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}` }, { role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    }, timeout);
    const choice = payload.choices?.[0];
    if (choice?.finish_reason === 'content_filter') throw providerError('refused');
    if (choice?.finish_reason === 'length') throw providerError('invalid');
    return { output: parseJson(choice?.message?.content || ''), input_tokens: payload.usage?.prompt_tokens || 0, output_tokens: payload.usage?.completion_tokens || 0 };
  },
};
