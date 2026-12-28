'use strict';

function boundedPositiveInt(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

const DEFAULT_AGENTIC_LIMITS = Object.freeze({
  maxPlanningIterations: boundedPositiveInt(process.env.AGENT_MAX_PLANNING_ITERATIONS, 8, 1, 100),
  maxReplanAttempts: boundedPositiveInt(process.env.AGENT_MAX_REPLAN_ATTEMPTS, 3, 0, 20),
  maxActionCount: boundedPositiveInt(process.env.AGENT_MAX_ACTIONS || process.env.AGENT_MAX_TOOL_CALLS, 40, 1, 500),
  maxModelAttempts: boundedPositiveInt(process.env.AGENT_MAX_MODEL_ATTEMPTS, 3, 1, 10),
  maxExecutionDurationMs: boundedPositiveInt(process.env.AGENT_MAX_EXECUTION_TIME, 10 * 60 * 1000, 1000, 60 * 60 * 1000),
  maxRepeatedActionFailures: boundedPositiveInt(process.env.AGENT_MAX_REPEATED_FAILURES, 1, 1, 5)
});

function resolveLimits(overrides = {}) {
  return Object.freeze({
    maxPlanningIterations: boundedPositiveInt(overrides.maxPlanningIterations, DEFAULT_AGENTIC_LIMITS.maxPlanningIterations, 1, 100),
    maxReplanAttempts: boundedPositiveInt(overrides.maxReplanAttempts, DEFAULT_AGENTIC_LIMITS.maxReplanAttempts, 0, 20),
    maxActionCount: boundedPositiveInt(overrides.maxActionCount, DEFAULT_AGENTIC_LIMITS.maxActionCount, 1, 500),
    maxModelAttempts: boundedPositiveInt(overrides.maxModelAttempts, DEFAULT_AGENTIC_LIMITS.maxModelAttempts, 1, 10),
    maxExecutionDurationMs: boundedPositiveInt(overrides.maxExecutionDurationMs, DEFAULT_AGENTIC_LIMITS.maxExecutionDurationMs, 1000, 60 * 60 * 1000),
    maxRepeatedActionFailures: boundedPositiveInt(overrides.maxRepeatedActionFailures, DEFAULT_AGENTIC_LIMITS.maxRepeatedActionFailures, 1, 5)
  });
}

function actionSignature(action = {}) {
  const canonicalParams = {};
  const params = action.parameters && typeof action.parameters === 'object' ? action.parameters : {};
  for (const key of Object.keys(params).sort()) {
    const val = params[key];
    if (key === 'content' || key === 'sheets') canonicalParams[key] = typeof val === 'string' ? `len:${val.length}` : 'structured';
    else canonicalParams[key] = val;
  }
  return JSON.stringify({
    actionType: action.actionType || '',
    toolName: action.toolName || '',
    parameters: canonicalParams
  });
}

function checkLimits(state, limits, nowMs = Date.now()) {
  const startedMs = state.startedAt ? new Date(state.startedAt).getTime() : nowMs;
  if (nowMs - startedMs > limits.maxExecutionDurationMs) {
    return { exceeded: true, code: 'EXECUTION_TIMEOUT', message: `Execution exceeded maximum duration of ${limits.maxExecutionDurationMs}ms.` };
  }
  if ((state.planningIterations || 0) > limits.maxPlanningIterations) {
    return { exceeded: true, code: 'MAX_PLANNING_ITERATIONS', message: `Execution reached maximum planning iterations (${limits.maxPlanningIterations}).` };
  }
  if ((state.replanAttempts || 0) > limits.maxReplanAttempts) {
    return { exceeded: true, code: 'MAX_REPLAN_ATTEMPTS', message: `Execution reached maximum replanning attempts (${limits.maxReplanAttempts}).` };
  }
  if ((state.executedActionCount || 0) >= limits.maxActionCount) {
    return { exceeded: true, code: 'MAX_ACTION_COUNT', message: `Execution reached maximum action count (${limits.maxActionCount}).` };
  }
  return { exceeded: false, code: null, message: null };
}

function isRepeatedFailure(failedSignatures = {}, action, limits) {
  const sig = actionSignature(action);
  return Number(failedSignatures[sig] || 0) >= limits.maxRepeatedActionFailures;
}

module.exports = {
  DEFAULT_AGENTIC_LIMITS,
  resolveLimits,
  actionSignature,
  checkLimits,
  isRepeatedFailure
};
