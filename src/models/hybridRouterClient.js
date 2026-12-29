'use strict';

const defaultRouter = require('./hybridModelRouter');
const defaultManager = require('./modelManager');
const { convertContentsToMessages, convertToolDeclarations } = require('../ollamaClient');

function flattenContents(contents) {
  if (typeof contents === 'string') return contents;
  if (!Array.isArray(contents)) return '';
  return contents.flatMap((entry) => (entry?.parts || []).map((part) => {
    if (typeof part?.text === 'string') return part.text;
    if (part?.functionResponse) return JSON.stringify(part.functionResponse.response || {});
    if (part?.functionCall) return JSON.stringify(part.functionCall);
    return '';
  })).filter(Boolean).join('\n');
}

function lastUserText(contents) {
  if (!Array.isArray(contents)) return String(contents || '');
  for (let index = contents.length - 1; index >= 0; index -= 1) {
    if (contents[index]?.role !== 'user') continue;
    const text = (contents[index].parts || []).map((part) => part?.text || '').filter(Boolean).join('\n');
    if (text) return text;
  }
  return flattenContents(contents);
}

function localOnlyRequest(instruction) {
  return /\b(local[- ]only|offline|do not send to cloud|no cloud|keep (?:this|it) local)\b/i.test(String(instruction || ''));
}

class HybridRouterClient {
  constructor(options = {}) {
    this.router = options.router || defaultRouter;
    this.manager = options.manager || defaultManager;
    this.instruction = String(options.instruction || '');
    this.localOnly = options.localOnly ?? localOnlyRequest(this.instruction);
    this.provider = 'hybrid-router';
    this.providerLabel = 'Hybrid Model Router';
    this.model = 'selected per request';
    this.lastDecision = null;
  }

  assertConfigured() {
    if (!this.router || typeof this.router.executeWithFallback !== 'function') throw new Error('Hybrid Model Router is unavailable.');
  }

  async run(contents, tools = [], options = {}) {
    this.assertConfigured();
    const text = flattenContents(contents);
    const instruction = this.instruction || text;
    const expectedOutputFormat = options.expectedOutputFormat || (tools.length ? 'tool_calls_or_text' : 'json');
    const baseCapabilities = tools.length ? ['tool_calling'] : (Array.isArray(options.requiredCapabilities) ? options.requiredCapabilities : []);
    const requiredCapabilities = expectedOutputFormat === 'json' ? [...new Set([...baseCapabilities, 'structured_output'])] : baseCapabilities;
    const input = {
      instruction,
      text: instruction,
      prompt: lastUserText(contents).slice(0, 12000) || 'Continue the FlowPack conversation.',
      taskType: options.taskType,
      localOnly: options.localOnly ?? (this.localOnly || localOnlyRequest(instruction)),
      excludedModelIds: Array.isArray(options.excludedModelIds) ? options.excludedModelIds : [],
      requiredCapabilities,
      expectedOutputFormat
    };
    const routing = this.router.getRoutingDecision(input);
    const providerOptions = {
      contents,
      messages: convertContentsToMessages(contents),
      toolDeclarations: tools,
      tools: convertToolDeclarations(tools),
      temperature: options.temperature ?? 0.1,
      maxTokens: options.maxTokens || 1600
    };
    const result = await this.router.executeWithFallback(input, { ...providerOptions, maxAttempts: options.maxAttempts || 3 });
    const decision = {
      ...routing,
      selectedModel: result.success ? { id: result.modelId, provider: result.provider, name: result.modelName || routing.selectedModel?.name || result.modelId } : routing.selectedModel,
      attemptedModelIds: result.attemptedModelIds || [],
      fallback: Boolean(result.fallback),
      fallbackReason: result.fallbackReason || null,
      reason: result.success ? (result.fallback ? `Fallback succeeded after ${result.fallbackReason || 'an earlier provider failure'}.` : routing.reason) : (result.error?.message || 'All eligible models failed.'),
      available: Boolean(result.success)
    };
    this.lastDecision = { ...decision, outcome: result.success ? 'succeeded' : 'failed' };
    if (!result.success) {
      const error = new Error(result.error?.message || 'All eligible models failed.');
      error.code = result.error?.code || 'ALL_MODELS_FAILED';
      error.routingDecision = this.lastDecision;
      throw error;
    }
    const functionCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
    const parts = [];
    if (typeof result.response === 'string' && result.response) parts.push({ text: result.response });
    for (const call of functionCalls) parts.push({ functionCall: { name: call.name, args: call.args || {}, ...(call.id ? { id: call.id } : {}) } });
    if (!parts.length) parts.push({ text: '' });
    return { content: { role: 'model', parts }, text: result.response || '', functionCalls, routingDecision: this.lastDecision, modelId: result.modelId, provider: result.provider };
  }

  generate(contents, tools = [], options = {}) { return this.run(contents, tools, options); }

  async aiRequestJson(prompt, options = {}) {
    const maxAttempts = Number(options.maxAttempts || 3);
    const excludedModelIds = Array.isArray(options.excludedModelIds) ? [...options.excludedModelIds] : [];
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const result = await this.run([{ role: 'user', parts: [{ text: String(prompt || '') }] }], [], { taskType: 'AGENTIC_PLANNING', expectedOutputFormat: 'json', ...options, excludedModelIds });
      try { return JSON.parse(result.text); }
      catch {
        lastError = new Error('Hybrid model returned invalid JSON.');
        lastError.code = 'INVALID_RESPONSE';
        lastError.routingDecision = result.routingDecision;
        if (result.modelId && !excludedModelIds.includes(result.modelId)) excludedModelIds.push(result.modelId);
        if (attempt >= maxAttempts) throw lastError;
      }
    }
    throw lastError;
  }

  async generateText(prompt, options = {}) {
    const result = await this.run([{ role: 'user', parts: [{ text: String(prompt || '') }] }], [], options);
    return { text: result.text, modelId: result.modelId, provider: result.provider, routingDecision: result.routingDecision };
  }
}

module.exports = { HybridRouterClient, flattenContents, lastUserText, localOnlyRequest };
