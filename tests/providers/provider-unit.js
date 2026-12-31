const assert = require('assert');
const { OllamaProvider } = require('../../src/providers/ollamaProvider');
const { OpenRouterProvider } = require('../../src/providers/openRouterProvider');
const registry = require('../../src/models/modelRegistry');
const manager = require('../../src/models/modelManager');
const { convertContentsToMessages } = require('../../src/ollamaClient');

function response(status, payload, headers = {}) { return { ok: status >= 200 && status < 300, status, json: async () => payload, headers: { get: (name) => headers[name.toLowerCase()] || null } }; }
async function main() {
  const model = { id: 'unit-model', name: 'Unit', provider: 'ollama', modelName: 'qwen3:8b', baseUrl: 'http://ollama' };
  let captured;
  const ollama = new OllamaProvider({ fetch: async (url, init) => { captured = { url, body: JSON.parse(init.body) }; return response(200, { message: { content: 'hello' } }); } });
  const local = await ollama.generate(model, 'test', { temperature: 0.2, maxTokens: 80 });
  assert.strictEqual(local.response, 'hello'); assert.strictEqual(captured.body.options.temperature, 0.2); assert.strictEqual(captured.body.options.num_predict, 80);
  const laptopUrls = ['http://192.168.1.11:11434', 'http://192.168.1.12:11434', 'http://192.168.1.13:11434'];
  for (const [index, baseUrl] of laptopUrls.entries()) {
    const laptopModel = { ...model, baseUrl, modelName: ['qwen3:8b', 'qwen3:4b', 'llama3.2:3b'][index] };
    const routed = new OllamaProvider({ fetch: async (url) => { captured = { url }; return response(200, { message: { content: `laptop ${index + 1}` } }); } });
    const result = await routed.generate(laptopModel, 'ping');
    assert.strictEqual(result.response, `laptop ${index + 1}`);
    assert.strictEqual(captured.url, `${baseUrl}/api/chat`);
  }
  assert.strictEqual(registry.resolveOllamaBaseUrl({ baseUrl: 'http://laptop:11434' }, {}, { OLLAMA_BASE_URL: 'http://fallback:11434' }), 'http://laptop:11434');
  assert.strictEqual(registry.resolveOllamaBaseUrl({ baseUrl: '' }, {}, { OLLAMA_BASE_URL: 'http://fallback:11434' }), 'http://fallback:11434');
  const listing = new OllamaProvider({ fetch: async () => response(200, { models: [{ name: 'qwen3:8b' }] }) });
  assert.deepStrictEqual(await listing.listModels('http://ollama'), ['qwen3:8b']);
  const routerModel = { ...model, provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', modelName: 'vendor/model' };
  const cloud = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async (_url, init) => { captured = { headers: init.headers, body: JSON.parse(init.body) }; return response(200, { choices: [{ message: { content: 'cloud hello' }, finish_reason: 'stop' }], usage: { total_tokens: 7 } }); } });
  const remote = await cloud.generate(routerModel, 'test', { temperature: 0.4, maxTokens: 20 });
  assert.strictEqual(remote.response, 'cloud hello'); assert.strictEqual(remote.usage.total_tokens, 7); assert.strictEqual(captured.body.max_tokens, 20); assert.strictEqual(captured.headers.Authorization, 'Bearer unit-secret');
  const invalidFinal = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content: null }, finish_reason: 'length' }] }) });
  await assert.rejects(() => invalidFinal.generate(routerModel, 'test'), (error) => error.code === 'INVALID_RESPONSE' && error.details.httpStatus === 200);
  const keyCheck = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async (url, init) => { captured = { url, headers: init.headers }; return response(200, { data: { label: 'secret-fragment', usage: 0, is_free_tier: true } }); } });
  const keyStatus = await keyCheck.checkKey(routerModel);
  assert.strictEqual(captured.url, 'https://openrouter.ai/api/v1/key'); assert.strictEqual(captured.headers.Authorization, 'Bearer unit-secret');
  assert.strictEqual(keyStatus.success, true); assert.strictEqual(keyStatus.keyInfo.is_free_tier, true); assert.ok(!JSON.stringify(keyStatus).includes('secret-fragment'));
  const preservedReasoning = [{ type: 'reasoning.text', text: 'opaque reasoning payload', signature: 'opaque-signature' }];
  const assistantMessage = { role: 'assistant', content: 'A response.', reasoning_details: preservedReasoning };
  const conversation = [{ role: 'user', content: 'First prompt.' }, assistantMessage, { role: 'user', content: 'Follow up.' }];
  const reasoningProvider = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async (_url, init) => { captured = JSON.parse(init.body); return response(200, { choices: [{ message: assistantMessage, finish_reason: 'stop' }] }); } });
  const reasoningResult = await reasoningProvider.generate(routerModel, 'Follow up.', { messages: conversation, reasoning: { enabled: true }, maxTokens: 512 });
  assert.deepStrictEqual(captured.messages, conversation); assert.deepStrictEqual(captured.reasoning, { enabled: true }); assert.strictEqual(captured.max_tokens, 512);
  assert.deepStrictEqual(reasoningResult.reasoningDetails, preservedReasoning); assert.strictEqual(reasoningResult.finishReason, 'stop');
  for (const content of [null, '', '   ']) {
    const empty = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content }, finish_reason: 'stop' }] }) });
    await assert.rejects(() => empty.generate(routerModel, 'test'), (error) => error.code === 'INVALID_RESPONSE');
  }
  const missingFinish = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content: 'text' } }] }) });
  await assert.rejects(() => missingFinish.generate(routerModel, 'test'), (error) => error.code === 'INVALID_RESPONSE');
  const reasoningOnly = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content: null, reasoning: 'internal reasoning' }, finish_reason: 'stop' }] }) });
  await assert.rejects(() => reasoningOnly.generate(routerModel, 'test'), (error) => error.code === 'INVALID_RESPONSE');
  const truncated = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }) });
  await assert.rejects(() => truncated.generate(routerModel, 'test'), (error) => error.code === 'INVALID_RESPONSE');
  const successfulReasoning = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(200, { choices: [{ message: { content: 'final answer', reasoning: 'internal reasoning' }, finish_reason: 'stop' }] }) });
  const successfulReasoningResult = await successfulReasoning.generate(routerModel, 'test');
  assert.strictEqual(successfulReasoningResult.response, 'final answer'); assert.strictEqual(successfulReasoningResult.finishReason, 'stop');
  const lightningModel = { ...routerModel, id: 'cloud-nemotron-lightning' };
  const lightningRequest = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async (_url, init) => { captured = JSON.parse(init.body); return response(200, { choices: [{ message: { content: 'FlowPack test successful' }, finish_reason: 'stop' }] }); } });
  await lightningRequest.generate(lightningModel, 'Reply with exactly: FlowPack test successful', { maxTokens: 2048 });
  assert.deepStrictEqual(captured.reasoning, { effort: 'none' }); assert.strictEqual(captured.max_tokens, 2048);
  const toolCallProvider = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async (_url, init) => { captured = JSON.parse(init.body); return response(200, { choices: [{ message: { content: null, tool_calls: [{ id: 'call-123', type: 'function', function: { name: 'list_files', arguments: '{"path":"workspace/input"}' } }] }, finish_reason: 'tool_calls' }] }); } });
  const toolCallResult = await toolCallProvider.generate(routerModel, 'Continue.', { messages: [{ role: 'user', content: 'List files.' }], tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object' } } }] });
  assert.strictEqual(captured.tool_choice, 'auto'); assert.strictEqual(toolCallResult.toolCalls[0].id, 'call-123'); assert.strictEqual(toolCallResult.toolCalls[0].name, 'list_files');
  const toolHistory = convertContentsToMessages([
    { role: 'model', parts: [{ functionCall: { name: 'list_files', id: 'call-123', args: { path: 'workspace/input' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'list_files', response: { success: true } } }] }
  ]);
  assert.strictEqual(toolHistory[0].tool_calls[0].id, 'call-123'); assert.strictEqual(toolHistory[1].tool_call_id, 'call-123');
  for (const [status, code] of [[401, 'AUTHENTICATION_FAILED'], [402, 'PAYMENT_REQUIRED'], [403, 'PROVIDER_RESTRICTION'], [404, 'MODEL_NOT_FOUND'], [429, 'RATE_LIMITED'], [503, 'PROVIDER_UNAVAILABLE']]) {
    const provider = new OpenRouterProvider({ apiKey: 'unit-secret', fetch: async () => response(status, { error: { message: `safe provider detail ${status}`, metadata: { provider_name: 'provider-test', api_key: 'should-not-leak' } } }, { 'retry-after': status === 429 ? '19' : undefined }) });
    await assert.rejects(() => provider.generate(routerModel, 'test'), (error) => error.code === code && !JSON.stringify(error).includes('unit-secret') && !JSON.stringify(error).includes('should-not-leak') && (status !== 429 || (error.details.retryAfter === '19' && error.details.provider === 'provider-test')));
  }
  const envNames = ['OPENROUTER_API_KEY_GEMMA', 'OPENROUTER_API_KEY_NEMOTRON_LIGHTNING'];
  const original = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const observedKeys = [];
  try {
    envNames.forEach((name, index) => { process.env[name] = `private-test-key-${index}`; });
    const isolated = new OpenRouterProvider({ apiKey: 'legacy-fallback-must-not-be-used', fetch: async (_url, init) => { observedKeys.push(init.headers.Authorization); return response(200, { choices: [{ message: { content: 'isolated' }, finish_reason: 'stop' }] }); } });
    for (const [index, apiKeyEnv] of envNames.entries()) await isolated.generate({ ...routerModel, apiKeyEnv }, 'test');
    assert.deepStrictEqual(observedKeys, envNames.map((_name, index) => `Bearer private-test-key-${index}`));
    await assert.rejects(() => isolated.generate({ ...routerModel, apiKeyEnv: 'OPENROUTER_API_KEY_MISSING' }, 'test'), (error) => error.code === 'NOT_CONFIGURED');
    const publicModels = registry.getAllModels();
    assert.ok(publicModels.every((entry) => !Object.hasOwn(entry, 'apiKey') && !Object.hasOwn(entry, 'baseUrl')));
    assert.ok(!JSON.stringify(publicModels).includes('private-test-key'));
  } finally { envNames.forEach((name) => { if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name]; }); }
  const before = process.env.OPENROUTER_API_KEY; delete process.env.OPENROUTER_API_KEY;
  try { await assert.rejects(() => new OpenRouterProvider({ apiKey: '' }).generate(routerModel, 'test'), (error) => error.code === 'NOT_CONFIGURED'); }
  finally { if (before !== undefined) process.env.OPENROUTER_API_KEY = before; }
  assert.deepStrictEqual(
    registry.getAllModels().map((entry) => entry.id).sort(),
    ['cloud-gemma-26b', 'cloud-nemotron-lightning', 'cloud-nemotron-ultra', 'local-llama-3.2-3b', 'local-qwen3-4b', 'local-qwen3-8b'].sort(),
    'The model registry should expose all six configured local and cloud models.'
  );
  assert.strictEqual(manager.TEST_PROMPT, 'Explain what FlowPack is in two sentences.');
  console.log('Model provider unit verification passed (mocked HTTP only).');
}
main().catch((error) => { console.error(error); process.exit(1); });
