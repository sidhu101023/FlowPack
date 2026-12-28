'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { TOOL_DECLARATIONS } = require('../agentSchemas');
const { createAgentTools, TOOL_INPUT_SCHEMAS, recordPendingAuditFailures } = require('../agentTools');
const { ToolRegistry } = require('../toolRegistry');
const { createTask, updateTask, getTask } = require('../agentMemory');
const { appendAuditLedger, appendRunSnapshotEntries, getWorkflows, getInstalled } = require('../storage');
const { resolveDeclaredPath } = require('../sandboxGuard');
const { validateContextToolCall } = require('../context/planValidator');
const { classifyOperation, operationPaths } = require('../riskPolicy');

const { resolveLimits, actionSignature, checkLimits } = require('./limits');
const { understandRequest } = require('./requestUnderstanding');
const { inspectEnvironment } = require('./environmentInspector');
const { validatePlan } = require('./actionSchema');
const { selectToolForAction } = require('./toolSelector');
const { createModelAdapter } = require('./modelAdapter');
const { generateDynamicPlan, replanAfterFailure } = require('./dynamicPlanner');
const { observeActionResult, verifyFilesystemState, verifyFinalOutcome } = require('./observationEngine');

const PHASES = Object.freeze({
  REQUEST_UNDERSTANDING: 'REQUEST_UNDERSTANDING',
  ENVIRONMENT_INSPECTION: 'ENVIRONMENT_INSPECTION',
  STATE_ANALYSIS: 'STATE_ANALYSIS',
  DYNAMIC_PLANNING: 'DYNAMIC_PLANNING',
  PLAN_VALIDATION: 'PLAN_VALIDATION',
  TOOL_SELECTION: 'TOOL_SELECTION',
  PERMISSION_CHECK: 'PERMISSION_CHECK',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  ACTION_EXECUTION: 'ACTION_EXECUTION',
  RESULT_OBSERVATION: 'RESULT_OBSERVATION',
  FAILURE_ANALYSIS: 'FAILURE_ANALYSIS',
  REPLANNING: 'REPLANNING',
  FINAL_VERIFICATION: 'FINAL_VERIFICATION',
  EXECUTION_SUMMARY: 'EXECUTION_SUMMARY',
  STOPPED: 'STOPPED'
});

function createDefaultRegistry(task, maxToolCalls) {
  const handlers = createAgentTools(task);
  const registry = new ToolRegistry();
  for (const declaration of TOOL_DECLARATIONS) {
    const name = declaration.name;
    const permissions = name === 'delete_file'
      ? ['read', 'delete']
      : ['move_file', 'rename_file', 'copy_file', 'organize_files'].includes(name)
        ? ['read', name === 'move_file' ? 'move' : name === 'rename_file' ? 'rename' : name === 'copy_file' ? 'copy' : 'move']
        : ['create_folder'].includes(name)
          ? ['create']
          : ['generate_report', 'create_spreadsheet'].includes(name)
            ? ['generate_document']
            : ['list_files', 'get_file_metadata', 'read_text_file', 'read_file', 'read_document', 'search_files'].includes(name)
              ? ['read']
              : [];
    registry.register({
      name,
      description: declaration.description,
      schema: TOOL_INPUT_SCHEMAS[name],
      handler: handlers[name],
      permissions,
      risk: 'low',
      approvalRequired: false,
      reversible: true,
      timeoutMs: name === 'read_document' || name === 'create_spreadsheet' ? 60000 : 30000,
      executionLimit: maxToolCalls
    });
  }
  return registry;
}

function scrubForLog(value, key = '') {
  if (/content|rows|values|text|cells/i.test(key)) return '[content omitted]';
  if (Array.isArray(value)) return value.map((item) => scrubForLog(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubForLog(v, k)]));
}

function safeAudit(event) {
  try { appendAuditLedger(event); } catch { /* preserve execution state even if ledger append throws */ }
}

function recordPhase(task, phase, description, details = {}) {
  task.phase = phase;
  task.updatedAt = new Date().toISOString();
  task.timeline.push({ id: crypto.randomUUID(), at: task.updatedAt, type: 'phase_changed', phase, description, ...details });
  safeAudit({ agentTaskId: task.id, workflowId: task.workflowId || null, event: 'AGENT_PHASE_CHANGED', phase, description, details });
  updateTask(task);
}

function recordEvent(task, type, auditEvent, description, details = {}) {
  const at = new Date().toISOString();
  task.updatedAt = at;
  task.timeline.push({ id: crypto.randomUUID(), at, type, description, ...details });
  safeAudit({ agentTaskId: task.id, workflowId: task.workflowId || null, event: auditEvent, description, details });
}

function persistSnapshot(task) {
  const from = Number(task.snapshotPersistedCount || 0);
  const entries = (task.snapshotEntries || []).slice(from);
  if (entries.length) appendRunSnapshotEntries(task.id, entries);
  task.snapshotPersistedCount = (task.snapshotEntries || []).length;
}

function conditionSatisfied(action, actionsById) {
  const cond = action.condition;
  if (!cond || cond.type === 'always') return true;
  if (cond.type === 'if_action_succeeded') {
    return actionsById.get(cond.actionId)?.status === 'completed';
  }
  if (cond.type === 'if_action_failed') {
    return actionsById.get(cond.actionId)?.status === 'failed';
  }
  if (cond.type === 'if_exists' && cond.path) {
    const abs = resolveDeclaredPath(cond.path);
    return Boolean(abs && fs.existsSync(abs));
  }
  if (cond.type === 'if_not_exists' && cond.path) {
    const abs = resolveDeclaredPath(cond.path);
    return Boolean(abs && !fs.existsSync(abs));
  }
  return true;
}

function findNextReadyAction(plan) {
  const actions = plan?.actions || [];
  const byId = new Map(actions.map((a) => [a.actionId, a]));
  for (const action of actions) {
    if (action.status !== 'pending') continue;
    const deps = action.dependencies || [];
    const depStatuses = deps.map((id) => byId.get(id)?.status);
    if (depStatuses.some((s) => s === 'failed' || s === 'blocked' || s === 'skipped')) {
      action.status = 'skipped';
      action.actualResult = { succeeded: false, verified: false, reason: 'Skipped because a dependency did not complete.' };
      continue;
    }
    if (deps.length && !depStatuses.every((s) => s === 'completed')) continue;
    if (!conditionSatisfied(action, byId)) {
      action.status = 'skipped';
      action.actualResult = { succeeded: true, verified: true, reason: `Condition ${action.condition.type} was not met.` };
      continue;
    }
    return action;
  }
  return null;
}

function buildExecutionSummary(task) {
  const plan = task.plan || { actions: [] };
  const actions = plan.actions || [];
  const completed = actions.filter((a) => a.status === 'completed');
  const failed = actions.filter((a) => a.status === 'failed' || a.status === 'blocked');
  const skipped = actions.filter((a) => a.status === 'skipped' || a.status === 'replanned');
  const pending = actions.filter((a) => a.status === 'pending' || a.status === 'awaiting_approval');
  return {
    executionId: task.id,
    workflowId: task.workflowId || null,
    status: task.status,
    phase: task.phase,
    objective: task.requestUnderstanding?.objective || task.instruction,
    planningSource: task.planningSource || null,
    modelSelected: task.modelDecisions?.at(-1)?.selectedModel || null,
    totalActions: actions.length,
    completedCount: completed.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    pendingCount: pending.length,
    replanAttempts: task.replanHistory?.length || 0,
    approvalStatus: task.pendingApproval ? 'waiting_approval' : (task.approvalHistory?.length ? 'reviewed' : 'not_required'),
    finalVerification: task.finalVerification || null,
    completedAt: task.completedAt || null,
    summaryText: `${task.status}: ${completed.length} completed, ${failed.length} failed, ${skipped.length} skipped, ${pending.length} pending. Replans: ${task.replanHistory?.length || 0}. Verification: ${task.finalVerification?.status || 'not_run'}.`
  };
}

function syncActionBuckets(task) {
  const actions = task.plan?.actions || [];
  task.completedActions = actions.filter((a) => a.status === 'completed').map((a) => a.actionId);
  task.failedActions = actions.filter((a) => a.status === 'failed' || a.status === 'blocked').map((a) => a.actionId);
  task.pendingActions = actions.filter((a) => a.status === 'pending' || a.status === 'awaiting_approval').map((a) => a.actionId);
  task.approvalRequirements = actions
    .filter((a) => a.requiresApproval && a.status !== 'completed' && a.status !== 'skipped' && a.status !== 'replanned')
    .map((a) => ({ actionId: a.actionId, toolName: a.toolName, riskLevel: a.riskLevel, description: a.description }));
}

async function executeActionWithGuardrails(task, registry, action, approved = false) {
  if (action.actionType === 'VERIFY_FILE' && action.toolName === 'verify_file_state') {
    const fsCheck = verifyFilesystemState(action);
    return {
      success: fsCheck.verified,
      tool: 'verify_file_state',
      data: fsCheck,
      error: fsCheck.verified ? null : { code: 'VERIFICATION_FAILED', message: fsCheck.checks.filter((c) => !c.passed).map((c) => c.detail).join('; ') },
      metadata: { risk: 'low', deterministic: true }
    };
  }

  if (task.workflowId) {
    const currentInstall = getInstalled().find((item) => item.workflowId === task.workflowId);
    if (!currentInstall) {
      return { success: false, tool: action.toolName, data: null, error: { code: 'WORKFLOW_UNINSTALLED', message: 'Workflow was uninstalled during execution.' }, metadata: {} };
    }
    task.grants = { ...currentInstall.approvedGrants };
  }

  const risk = classifyOperation(action.toolName, action.parameters);
  if (!risk.allowed) {
    return { success: false, tool: action.toolName, data: null, error: { code: risk.code || 'OPERATION_LIMIT', message: risk.message }, metadata: {} };
  }

  const contextCheck = await validateContextToolCall(task, action.toolName, action.parameters);
  if (!contextCheck.allowed) {
    return { success: false, tool: action.toolName, data: null, error: { code: contextCheck.code || 'PERMISSION_DENIED', message: contextCheck.message }, metadata: {} };
  }

  const effectiveApproval = Boolean(approved || (action.requiresApproval && action._approved === true));
  const result = await registry.execute(action.toolName, action.parameters, {
    approved: effectiveApproval,
    risk: risk.risk,
    requiresApproval: risk.requiresApproval || action.requiresApproval,
    affectedCount: risk.count || risk.operationCount,
    totalBytes: risk.totalBytes,
    paths: operationPaths(action.toolName, action.parameters),
    checkPermission: async () => contextCheck
  });
  if (!result.success) recordPendingAuditFailures(task, action.toolName, result.error);
  return result;
}

async function runActionLoop(task, { registry, modelAdapter, limits, autoApproveLowRisk = false }) {
  task.status = 'running';
  while (true) {
    const refreshed = getTask(task.id);
    if (refreshed?.controlRequested === 'pause' || refreshed?.controlRequested === 'cancel') {
      task.status = refreshed.controlRequested === 'pause' ? 'paused' : 'cancelled';
      recordPhase(task, PHASES.STOPPED, `Execution ${task.status} by user control.`);
      return task;
    }

    const limitStatus = checkLimits({
      startedAt: task.createdAt,
      planningIterations: task.planningIterations,
      replanAttempts: task.replanHistory.length,
      executedActionCount: task.toolCalls
    }, limits);

    if (limitStatus.exceeded) {
      task.status = 'limit_reached';
      task.finalResponse = limitStatus.message;
      task.completedAt = new Date().toISOString();
      recordEvent(task, 'limit_reached', 'AGENT_LIMIT_REACHED', limitStatus.message, { code: limitStatus.code });
      recordPhase(task, PHASES.STOPPED, limitStatus.message);
      task.executionSummary = buildExecutionSummary(task);
      updateTask(task);
      return task;
    }

    const action = findNextReadyAction(task.plan);
    if (!action) break;

    task.currentAction = { actionId: action.actionId, actionType: action.actionType, toolName: action.toolName, description: action.description, riskLevel: action.riskLevel };
    recordPhase(task, PHASES.TOOL_SELECTION, `Selecting tool for ${action.actionId} (${action.actionType}).`, { actionId: action.actionId });

    const selection = selectToolForAction({ action, registry, grants: task.grants });
    if (!selection.selected) {
      recordEvent(task, 'tool_error', 'AGENT_TOOL_SELECTED', selection.reason, { actionId: action.actionId, selected: false, code: selection.code });
      action.status = 'failed';
      action.actualResult = { succeeded: false, verified: false, reason: selection.reason, failureCategory: selection.code };
      task.failedSignatures[actionSignature(action)] = (task.failedSignatures[actionSignature(action)] || 0) + 1;
      syncActionBuckets(task);
      if (task.replanHistory.length < limits.maxReplanAttempts) {
        recordPhase(task, PHASES.REPLANNING, `Replanning after tool selection failure for ${action.actionId}.`);
        const replan = await replanAfterFailure({
          currentPlan: task.plan,
          failedAction: action,
          observation: { failureCategory: selection.code, reason: selection.reason },
          failedSignatures: task.failedSignatures,
          registry,
          grants: task.grants,
          limits,
          replanAttempt: task.replanHistory.length + 1
        });
        task.replanHistory.push({ at: new Date().toISOString(), failedActionId: action.actionId, strategy: replan.strategy, explanation: replan.explanation, replanned: replan.replanned, validationErrors: replan.validation?.errors || [] });
        recordEvent(task, 'replan', replan.replanned ? 'AGENT_REPLAN_VALIDATED' : 'AGENT_REPLAN_TRIGGERED', replan.explanation, { strategy: replan.strategy, replanned: replan.replanned });
        if (replan.replanned) { task.plan = replan.plan; task.planningIterations += 1; }
      }
      updateTask(task);
      continue;
    }

    action.toolName = selection.toolName;
    action.parameters = selection.parameters;
    task.currentTool = selection.toolName;
    recordEvent(task, 'tool_selected', 'AGENT_TOOL_SELECTED', selection.reason, { actionId: action.actionId, tool: selection.toolName, selected: true });

    recordPhase(task, PHASES.PERMISSION_CHECK, `Checking permissions and risk for ${action.actionId} (${selection.toolName}).`, { actionId: action.actionId, tool: selection.toolName });

    const requiresExplicitApproval = action.requiresApproval && !action._approved && !(autoApproveLowRisk && action.riskLevel === 'low');
    if (requiresExplicitApproval) {
      action.status = 'awaiting_approval';
      task.pendingApproval = {
        approvalId: crypto.randomUUID(),
        executionId: task.id,
        actionId: action.actionId,
        tool: action.toolName,
        args: scrubForLog(action.parameters),
        risk: action.riskLevel,
        status: 'pending',
        requestedAt: new Date().toISOString(),
        approval: {
          operation: action.toolName,
          risk: action.riskLevel,
          reason: `Action "${action.description}" (${action.riskLevel} risk) requires approval before execution.`
        }
      };
      task.status = 'waiting_approval';
      syncActionBuckets(task);
      recordPhase(task, PHASES.APPROVAL_REQUIRED, `Approval required for ${action.actionId} (${action.toolName}).`, { actionId: action.actionId, risk: action.riskLevel });
      updateTask(task);
      return task;
    }

    action.status = 'running';
    task.currentActionId = action.actionId;
    recordPhase(task, PHASES.ACTION_EXECUTION, `Executing ${action.actionId} via ${selection.toolName}.`, { actionId: action.actionId, tool: selection.toolName });
    task.toolCalls = (task.toolCalls || 0) + 1;

    const toolResult = await executeActionWithGuardrails(task, registry, action, Boolean(action._approved));
    persistSnapshot(task);

    recordPhase(task, PHASES.RESULT_OBSERVATION, `Observing result of ${action.actionId}.`, { actionId: action.actionId, tool: selection.toolName });
    const observation = observeActionResult({ action, toolResult });

    if (observation.awaitingApproval) {
      action.status = 'awaiting_approval';
      task.pendingApproval = {
        approvalId: crypto.randomUUID(),
        executionId: task.id,
        actionId: action.actionId,
        tool: action.toolName,
        args: scrubForLog(action.parameters),
        risk: action.riskLevel || 'high',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        approval: observation.approval
      };
      task.status = 'waiting_approval';
      syncActionBuckets(task);
      recordPhase(task, PHASES.APPROVAL_REQUIRED, observation.reason, { actionId: action.actionId, tool: action.toolName });
      updateTask(task);
      return task;
    }

    const safeResult = scrubForLog(toolResult);
    task.results.push({ actionId: action.actionId, tool: selection.toolName, args: scrubForLog(action.parameters), result: safeResult, observation, at: new Date().toISOString() });
    action.actualResult = { ...observation, toolSuccess: toolResult.success };

    if (observation.succeeded) {
      action.status = 'completed';
      if (toolResult.data?.path && !task.generatedPaths.includes(toolResult.data.path)) task.generatedPaths.push(toolResult.data.path);
      if (toolResult.data?.destination && !task.generatedPaths.includes(toolResult.data.destination)) task.generatedPaths.push(toolResult.data.destination);
      recordEvent(task, 'tool_result', 'AGENT_ACTION_OBSERVED', `${action.actionId} completed and verified.`, { actionId: action.actionId, tool: selection.toolName, verified: observation.verified });
    } else {
      action.status = 'failed';
      const sig = actionSignature(action);
      task.failedSignatures[sig] = (task.failedSignatures[sig] || 0) + 1;
      task.lastFailure = { actionId: action.actionId, tool: selection.toolName, category: observation.failureCategory, reason: observation.reason, discrepancy: observation.discrepancy, at: new Date().toISOString() };
      recordEvent(task, 'tool_error', 'AGENT_ACTION_FAILED', `${action.actionId} failed: ${observation.reason}`, { actionId: action.actionId, tool: selection.toolName, category: observation.failureCategory, discrepancy: observation.discrepancy });

      if (task.replanHistory.length < limits.maxReplanAttempts) {
        recordPhase(task, PHASES.FAILURE_ANALYSIS, `Analyzing failure for ${action.actionId} (${observation.failureCategory}).`, { actionId: action.actionId, category: observation.failureCategory });
        recordPhase(task, PHASES.REPLANNING, `Generating safe replan after ${action.actionId} failed.`, { actionId: action.actionId });
        const replan = await replanAfterFailure({
          currentPlan: task.plan,
          failedAction: action,
          observation,
          failedSignatures: task.failedSignatures,
          registry,
          grants: task.grants,
          limits,
          replanAttempt: task.replanHistory.length + 1
        });
        task.replanHistory.push({
          at: new Date().toISOString(),
          failedActionId: action.actionId,
          failureCategory: observation.failureCategory,
          strategy: replan.strategy,
          explanation: replan.explanation,
          replanned: replan.replanned,
          affectedDependents: replan.affectedDependents || [],
          insertedActions: replan.insertedActions || [],
          validationErrors: replan.validation?.errors || []
        });
        recordEvent(task, 'replan', replan.replanned ? 'AGENT_REPLAN_VALIDATED' : 'AGENT_REPLAN_TRIGGERED', replan.explanation, { actionId: action.actionId, strategy: replan.strategy, replanned: replan.replanned });
        if (replan.replanned) {
          task.plan = replan.plan;
          task.planningIterations += 1;
        }
      } else {
        recordEvent(task, 'limit_reached', 'AGENT_LIMIT_REACHED', `Maximum replanning attempts (${limits.maxReplanAttempts}) reached.`, { actionId: action.actionId });
      }
    }
    task.currentActionId = null;

    task.currentAction = null;
    task.currentTool = null;
    syncActionBuckets(task);
    updateTask(task);
  }

  // Final verification
  recordPhase(task, PHASES.FINAL_VERIFICATION, 'Verifying final filesystem outcome against request objectives.');
  task.finalVerification = verifyFinalOutcome({
    request: task.requestUnderstanding,
    plan: task.plan,
    actionResults: task.results,
    inspection: task._inspection || { files: [] }
  });
  recordEvent(task, 'verification', 'AGENT_FINAL_VERIFIED', task.finalVerification.summary, { verificationStatus: task.finalVerification.status, verifiedCount: task.finalVerification.verifiedCount, failedCount: task.finalVerification.failedCount });

  task.status = task.finalVerification.status === 'failed' ? 'failed' : 'completed';
  task.completedAt = new Date().toISOString();
  task.executionSummary = buildExecutionSummary(task);
  task.finalResponse = task.executionSummary.summaryText;
  syncActionBuckets(task);
  recordPhase(task, PHASES.EXECUTION_SUMMARY, task.executionSummary.summaryText);
  persistSnapshot(task);
  updateTask(task);
  return task;
}

async function runAgenticTask({
  instruction,
  readPaths = [],
  writePaths = [],
  deletePaths = [],
  workflowId = null,
  targetPath = null,
  modelAdapter = null,
  router = null,
  registry = null,
  limits: limitOverrides = {},
  allowDeterministicFallback = true,
  autoApproveLowRisk = true,
  localOnly = false
} = {}) {
  const limits = resolveLimits(limitOverrides);
  const workflow = workflowId ? getWorkflows().find((item) => item.id === workflowId) || null : null;
  const installRecord = workflowId ? getInstalled().find((item) => item.workflowId === workflowId) || null : null;

  const effectiveReadPaths = readPaths.length ? readPaths : (targetPath ? [targetPath] : (installRecord?.approvedGrants?.READ || workflow?.permissions?.READ || []));
  const effectiveWritePaths = writePaths.length ? writePaths : (installRecord?.approvedGrants?.WRITE || workflow?.permissions?.WRITE || []);
  const effectiveDeletePaths = deletePaths.length ? deletePaths : (installRecord?.approvedGrants?.ALLOWED_DELETE_PREFIXES || []);

  const grants = installRecord?.approvedGrants
    ? { ...installRecord.approvedGrants, READ: effectiveReadPaths, WRITE: effectiveWritePaths, ALLOWED_DELETE_PREFIXES: effectiveDeletePaths }
    : { READ: effectiveReadPaths, WRITE: effectiveWritePaths, ALLOWED_DELETE_PREFIXES: effectiveDeletePaths, requireApprovalForOverwrite: true, requireApprovalForDelete: true };

  const adapter = modelAdapter || createModelAdapter({ router, maxModelAttempts: limits.maxModelAttempts, localOnly });
  const taskId = `agentic-${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  const task = createTask({
    id: taskId,
    mode: 'agentic_v2',
    workflowId,
    workflowName: workflow?.name || null,
    instruction: String(instruction || '').trim(),
    targetPath: targetPath || effectiveReadPaths[0] || null,
    status: 'planning',
    phase: PHASES.REQUEST_UNDERSTANDING,
    createdAt: now,
    updatedAt: now,
    grants,
    limits,
    timeline: [],
    results: [],
    snapshotEntries: [],
    snapshotPersistedCount: 0,
    generatedPaths: [],
    planningIterations: 0,
    toolCalls: 0,
    replanHistory: [],
    modelDecisions: [],
    approvalHistory: [],
    failedSignatures: {},
    completedActions: [],
    failedActions: [],
    pendingActions: [],
    approvalRequirements: [],
    allowDeterministicFallback,
    autoApproveLowRisk
  });

  // 1. REQUEST UNDERSTANDING
  recordPhase(task, PHASES.REQUEST_UNDERSTANDING, 'Understanding natural-language request.');
  const understanding = await understandRequest({
    instruction,
    readPaths: effectiveReadPaths,
    writePaths: effectiveWritePaths,
    workflow,
    targetPath,
    modelAdapter: adapter,
    localOnly
  });
  task.requestUnderstanding = understanding;
  if (understanding.modelDecision) task.modelDecisions.push(understanding.modelDecision);
  recordEvent(task, 'request_understood', 'AGENT_REQUEST_UNDERSTOOD', `Parsed objective with ${understanding.requiredOperations.length} required operation(s).`, { requiredOperations: understanding.requiredOperations, needsClarification: understanding.needsClarification });

  if (understanding.needsClarification) {
    task.status = 'awaiting_clarification';
    task.pendingClarification = {
      questions: understanding.clarificationQuestions,
      ambiguities: understanding.ambiguities,
      missingInformation: understanding.missingInformation
    };
    task.finalResponse = `Clarification required: ${understanding.clarificationQuestions.join(' ')}`;
    task.executionSummary = buildExecutionSummary(task);
    updateTask(task);
    return task;
  }

  // 2. ENVIRONMENT INSPECTION & 3. STATE ANALYSIS
  recordPhase(task, PHASES.ENVIRONMENT_INSPECTION, 'Inspecting actual workspace environment.');
  const inspection = await inspectEnvironment(task, { readPaths: understanding.sourcePaths, writePaths: understanding.destinationPaths });
  task.contextSnapshot = inspection.contextSnapshot;
  task.environmentSummary = inspection.summary;
  task._inspection = inspection;
  recordEvent(task, 'context_discovered', 'AGENT_ENVIRONMENT_INSPECTED', `Inspected ${inspection.counts.files} file(s), ${inspection.counts.folders} folder(s), ${inspection.counts.emptyFiles} empty, ${inspection.counts.duplicateFilenameGroups} duplicate filename group(s).`, { counts: inspection.counts });

  recordPhase(task, PHASES.STATE_ANALYSIS, 'Analyzing discovered workspace state and constraints.', { stateAnalysis: inspection.stateAnalysis });

  // 4. DYNAMIC PLANNING
  task.planningIterations += 1;
  recordPhase(task, PHASES.DYNAMIC_PLANNING, 'Generating dynamic execution plan from discovered state.');
  const activeRegistry = registry || createDefaultRegistry(task, limits.maxActionCount);
  const planResult = await generateDynamicPlan({
    request: understanding,
    inspection,
    workflow,
    registry: activeRegistry,
    grants: task.grants,
    modelAdapter: adapter,
    limits,
    version: 1,
    allowDeterministicFallback
  });
  task.planningSource = planResult.planningSource;
  if (planResult.modelDecision) {
    task.modelDecisions.push(planResult.modelDecision);
    safeAudit({ agentTaskId: task.id, workflowId, event: 'AGENT_MODEL_DECISION', description: planResult.modelDecision.reason || 'Model routing decision recorded.', details: scrubForLog(planResult.modelDecision) });
  }

  // 5. PLAN VALIDATION
  recordPhase(task, PHASES.PLAN_VALIDATION, 'Validating generated plan schema, dependencies, tools, and permissions.');
  if (!planResult.plan || !planResult.validation?.valid) {
    task.plan = planResult.plan || null;
    task.status = 'failed';
    task.error = planResult.validation?.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || 'No valid plan could be generated.';
    task.finalResponse = `Stopped safely: ${task.error}`;
    task.completedAt = new Date().toISOString();
    recordEvent(task, 'plan_rejected', 'AGENT_PLAN_REJECTED', task.error, { errors: planResult.validation?.errors || [] });
    task.executionSummary = buildExecutionSummary(task);
    updateTask(task);
    return task;
  }

  task.plan = planResult.plan;
  syncActionBuckets(task);
  recordEvent(task, 'plan_validated', 'AGENT_PLAN_VALIDATED', `Validated plan with ${task.plan.actions.length} action(s) (source: ${task.planningSource}).`, { planId: task.plan.planId, actionCount: task.plan.actions.length, source: task.planningSource });

  // 6-12. EXECUTE, OBSERVE, REPLAN, VERIFY, SUMMARIZE
  return runActionLoop(task, { registry: activeRegistry, modelAdapter: adapter, limits, autoApproveLowRisk });
}

async function approveAgenticAction(taskId, { registry = null, modelAdapter = null, limits: limitOverrides = {} } = {}) {
  const task = getTask(taskId);
  if (!task) throw Object.assign(new Error('Agentic task not found.'), { statusCode: 404 });
  if (task.status !== 'waiting_approval' || !task.pendingApproval) throw Object.assign(new Error('Task is not waiting for approval.'), { statusCode: 409 });

  // Persisted executions created before approval history was introduced must
  // remain actionable after a restart.
  if (!Array.isArray(task.approvalHistory)) task.approvalHistory = [];

  const approvedActionId = task.pendingApproval.actionId;
  const action = (task.plan?.actions || []).find((a) => a.actionId === approvedActionId);
  if (!action) throw Object.assign(new Error('Approved action not found in plan.'), { statusCode: 409 });

  task.approvalHistory.push({ ...task.pendingApproval, status: 'approved', decisionAt: new Date().toISOString() });
  task.pendingApproval = null;
  action._approved = true;
  action.status = 'pending';
  recordEvent(task, 'approval_granted', 'AGENT_APPROVAL_GRANTED', `User approved action ${action.actionId} (${action.toolName}).`, { actionId: action.actionId });

  const limits = resolveLimits({ ...(task.limits || {}), ...limitOverrides });
  const activeRegistry = registry || createDefaultRegistry(task, limits.maxActionCount);
  return runActionLoop(task, { registry: activeRegistry, modelAdapter, limits, autoApproveLowRisk: task.autoApproveLowRisk !== false });
}

function denyAgenticAction(taskId) {
  const task = getTask(taskId);
  if (!task) throw Object.assign(new Error('Agentic task not found.'), { statusCode: 404 });
  if (task.status !== 'waiting_approval' || !task.pendingApproval) throw Object.assign(new Error('Task is not waiting for approval.'), { statusCode: 409 });

  // See approveAgenticAction: older persisted tasks may not have this array.
  if (!Array.isArray(task.approvalHistory)) task.approvalHistory = [];

  const deniedActionId = task.pendingApproval.actionId;
  const action = (task.plan?.actions || []).find((a) => a.actionId === deniedActionId);
  if (action) {
    action.status = 'skipped';
    action.actualResult = { succeeded: false, verified: false, reason: 'User denied approval for this action.' };
  }
  task.approvalHistory.push({ ...task.pendingApproval, status: 'denied', decisionAt: new Date().toISOString() });
  task.pendingApproval = null;
  task.status = 'denied';
  task.completedAt = new Date().toISOString();
  task.finalResponse = `User denied action ${deniedActionId}. No destructive operation was executed.`;
  syncActionBuckets(task);
  task.executionSummary = buildExecutionSummary(task);
  recordEvent(task, 'approval_denied', 'AGENT_APPROVAL_DENIED', task.finalResponse, { actionId: deniedActionId });
  recordPhase(task, PHASES.STOPPED, task.finalResponse);
  return task;
}

async function resumeAgenticTask(taskId, options = {}) {
  const task = getTask(taskId);
  if (!task) throw Object.assign(new Error('Agentic task not found.'), { statusCode: 404 });
  if (!['paused', 'running', 'planning'].includes(task.status)) throw Object.assign(new Error('Task cannot be resumed from its current status.'), { statusCode: 409 });
  task.controlRequested = null;
  const limits = resolveLimits({ ...(task.limits || {}), ...(options.limits || {}) });
  const activeRegistry = options.registry || createDefaultRegistry(task, limits.maxActionCount);
  updateTask(task, { allowControlClear: true });
  return runActionLoop(task, { registry: activeRegistry, modelAdapter: options.modelAdapter, limits, autoApproveLowRisk: task.autoApproveLowRisk !== false });
}

module.exports = {
  PHASES,
  createDefaultRegistry,
  runAgenticTask,
  approveAgenticAction,
  denyAgenticAction,
  resumeAgenticTask,
  buildExecutionSummary,
  findNextReadyAction
};
