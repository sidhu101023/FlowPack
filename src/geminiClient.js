const { GoogleGenAI } = require('@google/genai');

class GeminiClient {
  constructor(options = {}) {
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.model = options.model ?? process.env.GEMINI_MODEL;
    this.timeoutMs = Number(options.timeoutMs || process.env.GEMINI_TIMEOUT_MS || 45000);
    this.retries = Number(options.retries ?? process.env.GEMINI_RETRIES ?? 2);
    this.ai = options.ai || null;
  }

  assertConfigured() {
    if (!this.apiKey && !this.ai) throw new Error('Gemini API key is missing. Set GEMINI_API_KEY in your .env file and restart FlowPack.');
    if (!this.model) throw new Error('Gemini model is not configured. Set GEMINI_MODEL to a model available to your Google AI Studio key.');
  }

  async generate(contents, tools) {
    this.assertConfigured();
    if (!this.ai) this.ai = new GoogleGenAI({ apiKey: this.apiKey, httpOptions: { timeout: this.timeoutMs } });
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents,
          config: { tools: [{ functionDeclarations: tools }] }
        });
        if (!response || !Array.isArray(response.candidates) || !response.candidates[0]?.content) {
          throw new Error('Gemini returned an empty or invalid response.');
        }
        return { content: response.candidates[0].content, text: response.text || '', functionCalls: response.functionCalls || [] };
      } catch (error) {
        lastError = error;
        const status = Number(error.status || error.statusCode || 0);
        const retryable = status === 429 || status >= 500 || /timeout|timed out|fetch failed/i.test(error.message || '');
        if (!retryable || attempt >= this.retries) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * (2 ** attempt), 4000)));
      }
    }
    const status = Number(lastError?.status || lastError?.statusCode || 0);
    const detail = status === 429 ? 'Gemini rate limit reached.' : status === 401 || status === 403 ? 'Gemini rejected the API key or model access.' : lastError?.message || 'Unknown Gemini API error.';
    throw new Error(`Gemini request failed: ${detail}`);
  }

  async aiRequestJson(prompt) {
    this.assertConfigured();
    if (!this.ai) this.ai = new GoogleGenAI({ apiKey: this.apiKey, httpOptions: { timeout: this.timeoutMs } });
    const response = await this.ai.models.generateContent({ model: this.model, contents: prompt, config: { responseMimeType: 'application/json' } });
    const text = response.text;
    if (!text) throw new Error('Gemini returned an empty structured response.');
    try { return JSON.parse(text); } catch { throw new Error('Gemini returned invalid JSON.'); }
  }
}

module.exports = { GeminiClient };
