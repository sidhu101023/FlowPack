const registry = require('./modelRegistry');
const { OllamaProvider } = require('../providers/ollamaProvider');
const { OpenRouterProvider } = require('../providers/openRouterProvider');
const providers = { ollama: new OllamaProvider(), openrouter: new OpenRouterProvider() };
const TEST_PROMPT = 'Explain what FlowPack is in two sentences.';

function normalizeError(error) { return { code: error?.code || (error?.status === 429 ? 'RATE_LIMITED' : 'MODEL_REQUEST_FAILED'), message: String(error?.message || 'Model request failed.').replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]'), ...(error?.details ? { details: error.details } : {}) }; }
function statusFromError(error) {
  const code = error?.code || 'provider_unavailable';
  return {
    connectionStatus: code === 'TIMEOUT' ? 'timeout' : code === 'RATE_LIMITED' ? 'rate_limited' : code === 'NOT_CONFIGURED' ? 'not_configured' : 'unavailable',
    availabilityStatus: code === 'RATE_LIMITED' ? 'rate_limited' : code === 'NOT_CONFIGURED' ? 'not_configured' : 'provider_unavailable',
    error: normalizeError(error).message
  };
}
async function generate(modelId, prompt, options = {}) {
  const model = registry.getRawModel(modelId); const started = Date.now();
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12000) return { success: false, modelId, provider: model?.provider || null, response: null, latencyMs: 0, usage: null, error: { code: 'INVALID_PROMPT', message: 'Prompt must be a non-empty string of at most 12000 characters.' } };
  if (!model) return { success: false, modelId, provider: null, response: null, latencyMs: 0, usage: null, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } };
  const configuration = registry.checkModelConfiguration(model);
  if (!configuration.valid) return { success: false, modelId, provider: model.provider, response: null, latencyMs: 0, usage: null, error: { code: 'MODEL_NOT_CONFIGURED', message: configuration.reason } };
  try {
    const result = await providers[model.provider].generate(model, prompt, options);
    registry.setStatus(modelId, { connectionStatus: 'available', availabilityStatus: 'available', generationVerified: true, lastSuccessfulGeneration: new Date().toISOString() });
    return { success: true, modelId, provider: model.provider, response: result.response, toolCalls: result.toolCalls || [], modelName: model.name, httpStatus: result.httpStatus || 200, providerName: result.provider || null, latencyMs: Date.now() - started, usage: result.usage || null, ...(options.includeRawResponse ? { assistantMessage: result.message || null, reasoningDetails: result.reasoningDetails ?? null, finishReason: result.finishReason ?? null } : {}), error: null };
  } catch (error) {
    registry.setStatus(modelId, statusFromError(error));
    return { success: false, modelId, provider: model.provider, response: null, latencyMs: Date.now() - started, usage: null, error: normalizeError(error) };
  }
}
async function testModel(modelId, options = {}) {
  const model = registry.getRawModel(modelId); if (!model) return { success: false, modelId, provider: null, response: null, latencyMs: 0, usage: null, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } };
  const config = registry.checkModelConfiguration(model);
  if (!config.valid) { const outcome = { success: false, modelId, provider: model.provider, response: null, latencyMs: 0, usage: null, error: { code: 'MODEL_NOT_CONFIGURED', message: config.reason } }; registry.setStatus(modelId, { connectionStatus: 'not_configured', availabilityStatus: model.configured ? 'unavailable' : 'not_configured' }); return outcome; }
  try { const state = await providers[model.provider].checkAvailability(model); registry.setStatus(modelId, state); if (state.availabilityStatus === 'model_not_installed') return { success: false, modelId, provider: model.provider, response: null, latencyMs: 0, usage: null, error: { code: 'MODEL_NOT_INSTALLED', message: 'Configured model is not installed on the Ollama server.' } }; if (state.connectionStatus === 'unavailable' || state.connectionStatus === 'timeout') throw Object.assign(new Error(state.error || 'Provider unavailable.'), { code: 'PROVIDER_UNAVAILABLE' }); }
  catch (error) { registry.setStatus(modelId, statusFromError(error)); return { success: false, modelId, provider: model.provider, response: null, latencyMs: 0, usage: null, error: normalizeError(error) }; }
  return generate(modelId, options.prompt || TEST_PROMPT, options);
}
async function getAvailableModels() { return registry.getAllModels(); }
async function getModelStatus(modelId) { return registry.getModel(modelId); }
async function testAllModels(options = {}) { return Promise.all(registry.getAllModels().map((model) => testModel(model.id, options))); }
async function checkOpenRouterKey(modelId) {
  const model = registry.getRawModel(modelId);
  if (!model) return { success: false, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } };
  if (model.provider !== 'openrouter') return { success: false, error: { code: 'INVALID_PROVIDER', message: 'This model is not an OpenRouter model.' } };
  return providers.openrouter.checkKey(model);
}
module.exports = { getAvailableModels, getModel: registry.getModel, generate, testModel, testAllModels, getModelStatus, checkOpenRouterKey, TEST_PROMPT, providers };
