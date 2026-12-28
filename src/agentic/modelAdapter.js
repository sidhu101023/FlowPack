'use strict';

const hybridRouter = require('../models/hybridModelRouter');

/**
 * Separates model selection and provider fallback from agentic planning logic.
 * Wraps the existing Hybrid Model Router without fabricating responses.
 */
function createModelAdapter(options = {}) {
  const router = options.router || hybridRouter;
  const maxAttempts = Number(options.maxModelAttempts || 3);
  const preferLocal = Boolean(options.localOnly);
  const decisions = [];

  async function invoke({ taskType = 'AGENTIC_PLANNING', prompt, localOnly = preferLocal, complexity, expectedOutputFormat = 'json' } = {}) {
    const startedAt = new Date().toISOString();
    const requestInput = {
      taskType,
      prompt,
      text: prompt,
      localOnly: Boolean(localOnly),
      complexity,
      expectedOutputFormat
    };

    if (typeof options.generate === 'function') {
      const attemptedModelIds = [];
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const result = await options.generate(requestInput, attempt);
        const modelId = result?.modelId || 'mock-model';
        attemptedModelIds.push(modelId);
        if (result?.success) {
          const decision = {
            at: startedAt,
            taskType,
            selectedModel: { id: modelId, provider: result.provider || 'mock', name: result.name || modelId },
            fallback: attempt > 1,
            fallbackReason: attempt > 1 ? (lastError?.code || 'prior_attempt_failed') : null,
            attemptedModelIds,
            available: true,
            reason: result.reason || 'injected model executor succeeded'
          };
          decisions.push(decision);
          return { success: true, available: true, response: result.response, modelId, decision, error: null };
        }
        lastError = result?.error || { code: 'MODEL_REQUEST_FAILED', message: 'Injected model attempt failed.' };
        if (result?.stopFallback) break;
      }
      const decision = {
        at: startedAt,
        taskType,
        selectedModel: null,
        fallback: attemptedModelIds.length > 1,
        fallbackReason: lastError?.code || 'ALL_ATTEMPTS_FAILED',
        attemptedModelIds,
        available: false,
        reason: lastError?.message || 'All model attempts failed.'
      };
      decisions.push(decision);
      return { success: false, available: false, response: null, modelId: null, decision, error: lastError };
    }

    let routing;
    try {
      routing = router.getRoutingDecision(requestInput);
    } catch (error) {
      const decision = {
        at: startedAt,
        taskType,
        selectedModel: null,
        fallback: false,
        fallbackReason: 'ROUTER_ERROR',
        attemptedModelIds: [],
        available: false,
        reason: String(error?.message || 'Hybrid Model Router failed.')
      };
      decisions.push(decision);
      return { success: false, available: false, response: null, modelId: null, decision, error: { code: 'ROUTER_ERROR', message: decision.reason } };
    }

    if (!routing?.selectedModel) {
      const decision = {
        at: startedAt,
        taskType: routing?.taskType || taskType,
        complexity: routing?.complexity || 'UNKNOWN',
        selectedModel: null,
        alternatives: [],
        fallback: false,
        fallbackReason: 'NO_MODEL_AVAILABLE',
        attemptedModelIds: [],
        available: false,
        reason: routing?.reason || 'No verified eligible model is available.'
      };
      decisions.push(decision);
      return {
        success: false,
        available: false,
        response: null,
        modelId: null,
        decision,
        error: { code: 'NO_MODEL_AVAILABLE', message: decision.reason }
      };
    }

    const result = await router.executeWithFallback(requestInput, { maxAttempts, temperature: 0.1, maxTokens: 1600 });
    const attemptedModelIds = result?.attemptedModelIds || [routing.selectedModel.id];
    const finalRouting = result?.routing || routing;
    const decision = {
      at: startedAt,
      taskType: finalRouting.taskType || taskType,
      complexity: finalRouting.complexity || routing.complexity,
      selectedModel: result?.success ? { id: result.modelId, provider: result.provider, name: finalRouting.selectedModel?.name || result.modelId } : finalRouting.selectedModel,
      alternatives: finalRouting.alternatives || [],
      fallback: Boolean(finalRouting.fallback || attemptedModelIds.length > 1),
      fallbackReason: result?.success ? (finalRouting.fallbackReason || (attemptedModelIds.length > 1 ? 'earlier_candidate_failed' : null)) : (result?.error?.code || 'ALL_MODELS_FAILED'),
      attemptedModelIds,
      available: Boolean(result?.success),
      reason: result?.success ? (finalRouting.reason || 'Hybrid router executed verified model.') : (result?.error?.message || 'All eligible models failed.')
    };
    decisions.push(decision);
    return {
      success: Boolean(result?.success),
      available: Boolean(result?.success),
      response: result?.response || null,
      modelId: result?.modelId || null,
      decision,
      error: result?.success ? null : (result?.error || { code: 'NO_MODEL_AVAILABLE', message: decision.reason })
    };
  }

  return {
    invoke,
    getDecisions: () => decisions.slice(),
    getStatus: () => (typeof router.getRouterStatus === 'function' ? router.getRouterStatus() : { models: [], decisions: [] })
  };
}

module.exports = { createModelAdapter };
