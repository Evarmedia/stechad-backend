const { providerError, postJson, parseJson } = require('./http');
const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION']);
module.exports = {
  key: 'gemini', name: 'Google Gemini', capabilities: ['text'],
  configured: () => Boolean(process.env.GEMINI_API_KEY),
  async generate({ model, system, prompt, schema }) {
    const payload = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': process.env.GEMINI_API_KEY }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
    });
    const candidate = payload.candidates?.[0];
    if (payload.promptFeedback?.blockReason || BLOCKED.has(candidate?.finishReason)) throw providerError('refused');
    if (candidate?.finishReason === 'MAX_TOKENS') throw providerError('invalid');
    const text = (candidate?.content?.parts || []).map((part) => part.text || '').join('');
    return { output: parseJson(text), input_tokens: payload.usageMetadata?.promptTokenCount || 0, output_tokens: payload.usageMetadata?.candidatesTokenCount || 0 };
  },
};
