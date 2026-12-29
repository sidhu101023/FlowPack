'use strict';

const assert = require('assert');
const registry = require('../src/models/modelRegistry');
const manager = require('../src/models/modelManager');
const router = require('../src/models/hybridModelRouter');
const { HybridRouterClient } = require('../src/models/hybridRouterClient');
const { OllamaClient } = require('../src/ollamaClient');
const { OllamaProvider } = require('../src/providers/ollamaProvider');

async function main() {
  const originalGenerate = manager.generate;
  const originalGetAll = registry.getAllModels;
  const originalEnv = {
    OPENROUTER_API_KEY_GEMMA: process.env.OPENROUTER_API_KEY_GEMMA,
    OPENROUTER_API_KEY_NEMOTRON_LIGHTNING: process.env.OPENROUTER_API_KEY_NEMOTRON_LIGHTNING
  };
  process.env.OPENROUTER_API_KEY_GEMMA = 'regression-test-key-gemma';
  process.env.OPENROUTER_API_KEY_NEMOTRON_LIGHTNING = 'regression-test-key-lightning';

  try {
    registry.resetRuntimeState();
    router.resetRouterState();

    // B10: Exact 5 approved models, consistent metadata & costTier
    const models = registry.getAllModels();
    assert.strictEqual(models.length, 5, 'Registry must contain exactly 5 approved models.');
    assert.deepStrictEqual(
      models.map((m) => m.id).sort(),
      ['cloud-gemma-26b', 'cloud-nemotron-lightning', 'local-llama-3.2-3b', 'local-qwen3-4b', 'local-qwen3-8b']
    );
    for (const m of models) {
      assert.ok(['local', 'free'].includes(m.costTier), `${m.id} must have a valid costTier`);
      if (m.supportedTaskTypes.includes('AGENTIC_PLANNING')) {
        assert.ok(m.capabilities.includes('agentic_planning'), `${m.id} must align agentic_planning capability`);
      }
      if (m.capabilities.includes('structured_output')) {
        assert.ok(m.supportedTaskTypes.includes('STRUCTURED_OUTPUT'), `${m.id} must align STRUCTURED_OUTPUT task type`);
      }
      if (m.capabilities.includes('report_generation')) {
        assert.ok(m.supportedTaskTypes.includes('REPORT_GENERATION'), `${m.id} must align REPORT_GENERATION task type`);
      }
    }

    // B6: classifyTask handles REPORT_GENERATION, DOCUMENT_ANALYSIS, TOOL_SELECTION
    assert.strictEqual(router.classifyTask({ text: 'Generate a report summarizing findings.' }).taskType, 'REPORT_GENERATION');
    assert.strictEqual(router.classifyTask({ text: 'Analyze this PDF document.' }).taskType, 'DOCUMENT_ANALYSIS');
    assert.strictEqual(router.classifyTask({ text: 'Select the tool for this step.' }).taskType, 'TOOL_SELECTION');
    assert.strictEqual(router.classifyTask({ text: 'Summarize this short paragraph.' }).taskType, 'SUMMARIZATION');
    assert.strictEqual(router.classifyTask({ text: 'Analyze these documents and summarize the findings.' }).taskType, 'DOCUMENT_ANALYSIS');
    assert.strictEqual(router.classifyTask({ text: 'Classify these PDF documents by subject.' }).taskType, 'FILE_CLASSIFICATION');
    assert.strictEqual(router.classifyTask({ text: 'Summarize the classified information.' }).taskType, 'SUMMARIZATION');
    assert.strictEqual(router.classifyTask({ text: 'Analyze multiple documents, classify them, and summarize the results.' }).taskType, 'FILE_CLASSIFICATION');

    // B1: getRoutingDecision() matches executeWithFallback() first attempted model for ALL task types
    for (const taskType of ['INTENT_CLASSIFICATION', 'LOCAL_REASONING', 'SUMMARIZATION', 'DOCUMENT_ANALYSIS', 'REPORT_GENERATION', 'AGENTIC_PLANNING', 'COMPLEX_REASONING']) {
      router.resetRouterState();
      registry.resetRuntimeState();
      const decision = router.getRoutingDecision({ taskType });
      const attempts = [];
      manager.generate = async (id) => {
        attempts.push(id);
        return { success: true, modelId: id, provider: id.startsWith('cloud') ? 'openrouter' : 'ollama', response: 'ok', latencyMs: 5 };
      };
      const result = await router.executeWithFallback({ taskType, text: 'test' });
      assert.strictEqual(result.success, true);
      assert.strictEqual(attempts[0], decision.selectedModel.id, `executeWithFallback first model must match getRoutingDecision for ${taskType}`);
      // B5: decisions recorded
      assert.strictEqual(router.getRouterStatus().decisions.length, 1, `router.decisions must record execution for ${taskType}`);
    }

    // B2: Retry-After header duration honored on RATE_LIMITED
    router.resetRouterState();
    registry.resetRuntimeState();
    manager.generate = async (id) => {
      if (id === 'local-qwen3-8b') return { success: false, modelId: id, provider: 'ollama', error: { code: 'PROVIDER_UNAVAILABLE', message: 'down' } };
      if (id === 'cloud-nemotron-lightning') return { success: false, modelId: id, provider: 'openrouter', error: { code: 'RATE_LIMITED', message: '429', details: { retryAfter: '12' } } };
      return { success: true, modelId: id, provider: 'openrouter', response: 'ok', latencyMs: 10 };
    };
    const rateLimitedRes = await router.executeWithFallback({ taskType: 'COMPLEX_REASONING', requiredCapabilities: ['complex_reasoning'] });
    assert.strictEqual(rateLimitedRes.success, true);
    assert.strictEqual(rateLimitedRes.modelId, 'cloud-gemma-26b');
    const rlState = router.checkModelAvailability('cloud-nemotron-lightning');
    assert.strictEqual(rlState.available, false);
    const remaining = rlState.cooldownUntil - Date.now();
    assert.ok(remaining > 8000 && remaining <= 12500, `Retry-After 12s cooldown expected (~12000ms), got ${remaining}ms`);
    const now = Date.now();
    assert.ok(router.parseRetryAfterMs('3', 999) >= 2999 && router.parseRetryAfterMs('3', 999) <= 3001);
    assert.ok(router.parseRetryAfterMs(new Date(now + 5000).toUTCString(), 999) > 3500);
    assert.strictEqual(router.parseRetryAfterMs(new Date(now - 5000).toUTCString(), 999), 999);
    assert.strictEqual(router.parseRetryAfterMs('', 999), 999);
    assert.strictEqual(router.parseRetryAfterMs('not-a-date', 999), 999);
    assert.strictEqual(router.parseRetryAfterMs('1000000000', 999), 1000000000000);

    // B3: AUTHENTICATION_FAILED marks persistent authFailed & clears generationVerified
    router.resetRouterState();
    registry.resetRuntimeState();
    manager.generate = async (id) => ({ success: true, modelId: id, provider: 'openrouter', response: 'ok', latencyMs: 5 });
    await router.executeWithFallback({ taskType: 'COMPLEX_REASONING', requiredCapabilities: ['complex_reasoning'], excludedModelIds: ['local-qwen3-8b', 'cloud-gemma-26b'] });
    assert.strictEqual(router.checkModelAvailability('cloud-nemotron-lightning').generationVerified, true);
    manager.generate = async (id) => {
      if (id === 'local-qwen3-8b') return { success: false, modelId: id, provider: 'ollama', error: { code: 'PROVIDER_UNAVAILABLE', message: 'down' } };
      if (id === 'cloud-nemotron-lightning') return { success: false, modelId: id, provider: 'openrouter', error: { code: 'AUTHENTICATION_FAILED', message: '401' } };
      return { success: true, modelId: id, provider: 'openrouter', response: 'gemma ok', latencyMs: 5 };
    };
    const authRes = await router.executeWithFallback({ taskType: 'COMPLEX_REASONING', requiredCapabilities: ['complex_reasoning'] });
    assert.strictEqual(authRes.success, true);
    assert.strictEqual(authRes.modelId, 'cloud-gemma-26b');
    const authState = router.checkModelAvailability('cloud-nemotron-lightning');
    assert.strictEqual(authState.available, false);
    assert.strictEqual(authState.authFailed, true);
    assert.strictEqual(authState.generationVerified, false);
    assert.strictEqual(authState.cooldownUntil, null);
    assert.ok(!router.getEligibleModels({ taskType: 'COMPLEX_REASONING' }).some((m) => m.id === 'cloud-nemotron-lightning'));

    // B4: fallbackEligible: false excludes non-preferred models from fallback order
    router.resetRouterState();
    registry.resetRuntimeState();
    registry.getAllModels = () => originalGetAll().map((m) => m.id === 'local-qwen3-4b' ? { ...m, fallbackEligible: false } : m);
    const fbDecision = router.getRoutingDecision({ taskType: 'SUMMARIZATION', localOnly: true });
    assert.strictEqual(fbDecision.selectedModel.id, 'local-llama-3.2-3b');
    assert.ok(!fbDecision.alternatives.includes('local-qwen3-4b'), 'fallbackEligible=false model must be excluded from fallback alternatives.');
    registry.getAllModels = originalGetAll;

    // B9: HybridRouterClient adds structured_output for json format & falls back on invalid JSON
    router.resetRouterState();
    registry.resetRuntimeState();
    const jsonCalls = [];
    manager.generate = async (id) => {
      jsonCalls.push(id);
      if (id === 'local-qwen3-8b') return { success: true, modelId: id, provider: 'ollama', response: 'not valid json {{{', latencyMs: 5 };
      return { success: true, modelId: id, provider: 'openrouter', response: '{"ok":true}', latencyMs: 5 };
    };
    const client = new HybridRouterClient();
    const parsedJson = await client.aiRequestJson('Return JSON.');
    assert.deepStrictEqual(parsedJson, { ok: true });
    assert.deepStrictEqual(jsonCalls.slice(0, 2), ['local-qwen3-8b', 'cloud-nemotron-lightning']);

    // Verify excludedModelIds is honored and requiredCapabilities includes structured_output
    const seenInput = [];
    const mockClient = new HybridRouterClient({
      router: {
        getRoutingDecision: (inp) => { seenInput.push(inp); return { selectedModel: { id: 'm1', provider: 'ollama', name: 'M1' }, reason: 'ok' }; },
        executeWithFallback: async () => ({ success: true, modelId: 'm1', provider: 'ollama', response: '{"a":1}', attemptedModelIds: ['m1'], fallback: false })
      }
    });
    const mockJson = await mockClient.aiRequestJson('Return JSON');
    assert.deepStrictEqual(mockJson, { a: 1 });
    assert.ok(seenInput[0].requiredCapabilities.includes('structured_output'), 'HybridRouterClient must require structured_output for JSON requests.');

    // B8: OllamaClient preserves TIMEOUT code and forwards usage counts through OllamaProvider
    const timeoutClient = new OllamaClient({
      baseUrl: 'http://localhost:11434',
      model: 'qwen3:4b',
      timeoutMs: 25,
      retries: 0,
      fetch: async (_url, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    });
    await assert.rejects(() => timeoutClient.generate('hi'), (err) => err.code === 'TIMEOUT');

    const usageProvider = new OllamaProvider({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ message: { content: 'hello' }, prompt_eval_count: 14, eval_count: 6, total_duration: 12345678 })
      })
    });
    const usageResult = await usageProvider.generate({ baseUrl: 'http://localhost:11434', modelName: 'qwen3:4b' }, 'hi');
    assert.deepStrictEqual(usageResult.usage, { promptTokens: 14, completionTokens: 6, totalDuration: 12345678 });

    console.log('Hybrid router regression verification passed (B1-B10 verified).');
  } finally {
    manager.generate = originalGenerate;
    registry.getAllModels = originalGetAll;
    registry.resetRuntimeState();
    router.resetRouterState();
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
