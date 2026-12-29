const { OllamaClient } = require('../ollamaClient');

class OllamaProvider {
  constructor(options = {}) { this.fetch = options.fetch || globalThis.fetch; this.timeoutMs = Number(options.timeoutMs || process.env.OLLAMA_TIMEOUT_MS || 120000); }
  async request(url, init = {}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try { return await this.fetch(url, { ...init, signal: controller.signal }); }
    catch (error) { if (error?.name === 'AbortError') { const timeout = new Error(`Ollama request timed out after ${this.timeoutMs}ms.`); timeout.code = 'TIMEOUT'; throw timeout; } throw new Error('Ollama server connection failed. Check its URL and availability.'); }
    finally { clearTimeout(timer); }
  }
  async listModels(baseUrl) {
    if (!baseUrl) throw new Error('Ollama base URL is not configured.');
    const response = await this.request(`${baseUrl.replace(/\/+$/, '')}/api/tags`);
    if (!response.ok) throw new Error(`Ollama model listing failed with HTTP ${response.status}.`);
    const payload = await response.json(); return Array.isArray(payload.models) ? payload.models.map((item) => item.name).filter(Boolean) : [];
  }
  async checkAvailability(model) {
    if (!model.baseUrl) return { connectionStatus: 'not_configured', availabilityStatus: 'not_configured' };
    try { const models = await this.listModels(model.baseUrl); const installed = models.includes(model.modelName); return { connectionStatus: 'available', availabilityStatus: installed ? 'available' : 'model_not_installed', installedModels: models }; }
    catch (error) { return { connectionStatus: error.code === 'TIMEOUT' ? 'timeout' : 'unavailable', availabilityStatus: 'provider_unavailable', error: error.message }; }
  }
  async generate(model, prompt, options = {}) {
    const client = new OllamaClient({ baseUrl: model.baseUrl, model: model.modelName, timeoutMs: options.timeoutMs || this.timeoutMs, retries: options.retries ?? 0, fetch: this.fetch });
    const parsed = await client.generate(options.contents || prompt, options.toolDeclarations || [], options);
    return { response: parsed.text, toolCalls: parsed.functionCalls || [], usage: parsed.usage || { promptTokens: null, completionTokens: null, totalDuration: null } };
  }
  async test(model) { return this.checkAvailability(model); }
}
module.exports = { OllamaProvider };
