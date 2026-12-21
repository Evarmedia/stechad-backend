const { providerError, postJson, getJson, parseJson } = require('./http');
// Text models only: speech, image, music, robotics and similar variants can't answer a task.
const NOT_TEXT = /tts|image|banana|lyria|transcribe|robotics|computer-use|customtools|embedding|aqa|deep-research|antigravity/;
const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION']);
module.exports = {
  key: 'gemini', name: 'Google Gemini', capabilities: ['text', 'document'],
  configured: () => Boolean(process.env.GEMINI_API_KEY),
  async models() {
    const payload = await getJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { 'x-goog-api-key': process.env.GEMINI_API_KEY });
    return (payload.models || []).filter((entry) => (entry.supportedGenerationMethods || []).includes('generateContent')).map((entry) => entry.name.replace(/^models\//, '')).filter((name) => name.startsWith('gemini-') && !NOT_TEXT.test(name));
  },
  async generate({ model, system, prompt, schema, file, timeout }) {
    const payload = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': process.env.GEMINI_API_KEY }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [...(file ? [{ inlineData: { mimeType: file.mime_type, data: file.data } }] : []), { text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
    }, timeout);
    const candidate = payload.candidates?.[0];
    if (payload.promptFeedback?.blockReason || BLOCKED.has(candidate?.finishReason)) throw providerError('refused');
    if (candidate?.finishReason === 'MAX_TOKENS') throw providerError('invalid');
    const text = (candidate?.content?.parts || []).map((part) => part.text || '').join('');
    return { output: parseJson(text), input_tokens: payload.usageMetadata?.promptTokenCount || 0, output_tokens: payload.usageMetadata?.candidatesTokenCount || 0 };
  },
};
