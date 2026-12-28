'use strict';

const { z } = require('zod');
const { checkPathPermission, resolveDeclaredPath } = require('../sandboxGuard');
const { classifyOperation } = require('../riskPolicy');

const ACTION_TYPES = Object.freeze([
  'CREATE_FOLDER',
  'READ_FILE',
  'SEARCH_FILES',
  'COPY_FILE',
  'MOVE_FILE',
  'RENAME_FILE',
  'DELETE_FILE',
  'GENERATE_REPORT',
  'VERIFY_FILE',
  'CUSTOM_REGISTERED_TOOL'
]);

const ACTION_TYPE_SET = new Set(ACTION_TYPES);
const RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);
const RISK_RANK = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });
const ACTION_STATUSES = Object.freeze(['pending', 'blocked', 'awaiting_approval', 'running', 'completed', 'failed', 'skipped', 'replanned']);

const FORBIDDEN_TOOL_PATTERNS = [
  /^(bash|sh|zsh|cmd|powershell|pwsh|eval|exec|spawn|shell|node|python|script|system|run_command|execute_code)$/i,
  /[;&|`$<>]/,
  /\s/
];

const ConditionSchema = z.object({
  type: z.enum(['always', 'if_exists', 'if_not_exists', 'if_action_succeeded', 'if_action_failed']),
  actionId: z.string().min(1).max(120).optional(),
  path: z.string().min(1).max(1024).optional()
}).strict();

const PlanActionSchema = z.object({
  actionId: z.string().min(1).max(120),
  actionType: z.enum(ACTION_TYPES),
  description: z.string().min(1).max(500),
  toolName: z.string().min(1).max(80),
  parameters: z.record(z.string(), z.any()).default({}),
  dependencies: z.array(z.string().min(1).max(120)).max(50).default([]),
  expectedResult: z.union([z.string().min(1).max(500), z.record(z.string(), z.any())]),
  riskLevel: z.enum(RISK_LEVELS).default('low'),
  requiresApproval: z.boolean().default(false),
  status: z.enum(ACTION_STATUSES).default('pending'),
  condition: ConditionSchema.optional(),
  rationale: z.string().max(500).optional()
}).passthrough();

const PlanSchema = z.object({
  planId: z.string().min(1).max(120),
  version: z.number().int().min(1).default(1),
  objective: z.string().min(1).max(1000),
  source: z.enum(['model', 'deterministic_adaptive', 'replan']).default('deterministic_adaptive'),
  createdAt: z.string(),
  actions: z.array(PlanActionSchema)
}).passthrough();

function isForbiddenToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return true;
  return FORBIDDEN_TOOL_PATTERNS.some((pattern) => pattern.test(name.trim()));
}

function containsShellOrCodePayload(value) {
  if (typeof value === 'string') {
    return /\b(child_process|require\s*\(|eval\s*\(|new\s+Function)\b/i.test(value);
  }
  return false;
}

function detectDependencyCycle(actions) {
  const byId = new Map(actions.map((action) => [action.actionId, action]));
  const visiting = new Set();
  const visited = new Set();
  function dfs(id) {
    if (visiting.has(id)) return id;
    if (visited.has(id)) return null;
    visiting.add(id);
    const node = byId.get(id);
    for (const dep of node?.dependencies || []) {
      const cycle = dfs(dep);
      if (cycle) return cycle;
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  }
  for (const action of actions) {
    const cycle = dfs(action.actionId);
    if (cycle) return cycle;
  }
  return null;
}

function maxRisk(a, b) {
  return (RISK_RANK[a] || 1) >= (RISK_RANK[b] || 1) ? a : b;
}

function checkActionPaths(action, grants) {
  const params = action.parameters || {};
  const readCandidates = [];
  const writeCandidates = [];
  const deleteCandidates = [];

  if (['READ_FILE', 'SEARCH_FILES', 'VERIFY_FILE'].includes(action.actionType) || ['list_files', 'get_file_metadata', 'read_text_file', 'read_file', 'read_document', 'search_files'].includes(action.toolName)) {
    if (params.path) readCandidates.push(params.path);
  }
  if (action.actionType === 'CREATE_FOLDER' || action.toolName === 'create_folder') {
    if (params.path) writeCandidates.push(params.path);
  }
  if (['COPY_FILE', 'MOVE_FILE', 'RENAME_FILE'].includes(action.actionType) || ['copy_file', 'move_file', 'rename_file'].includes(action.toolName)) {
    if (params.source) readCandidates.push(params.source);
    if (params.destination) writeCandidates.push(params.destination);
  }
  if (action.actionType === 'DELETE_FILE' || action.toolName === 'delete_file') {
    if (params.path) deleteCandidates.push(params.path);
  }
  if (action.actionType === 'GENERATE_REPORT' || ['generate_report', 'create_spreadsheet'].includes(action.toolName)) {
    if (params.path) writeCandidates.push(params.path);
  }
  if (action.toolName === 'organize_files' && Array.isArray(params.operations)) {
    for (const op of params.operations) {
      if (op?.source) readCandidates.push(op.source);
      if (op?.destination) writeCandidates.push(op.destination);
    }
  }

  for (const candidate of readCandidates) {
    if (!resolveDeclaredPath(candidate)) return { allowed: false, code: 'INVALID_PATH', reason: `Invalid read path: ${candidate}` };
    const check = checkPathPermission('READ', candidate, grants);
    if (!check.allowed) return { allowed: false, code: check.guardCode || 'PERMISSION_DENIED', reason: check.reasonEn || `Read blocked for ${candidate}` };
  }
  for (const candidate of writeCandidates) {
    if (!resolveDeclaredPath(candidate)) return { allowed: false, code: 'INVALID_PATH', reason: `Invalid write path: ${candidate}` };
    const actionPermission = action.actionType === 'CREATE_FOLDER' ? 'create'
      : action.actionType === 'COPY_FILE' ? 'copy'
        : action.actionType === 'MOVE_FILE' ? 'move'
          : action.actionType === 'RENAME_FILE' ? 'rename'
            : action.actionType === 'GENERATE_REPORT' ? 'generate_document'
              : 'write';
    const check = checkPathPermission('WRITE', candidate, grants, { allowExistingDir: true, actionPermission });
    if (!check.allowed && !check.requiresApproval) {
      return { allowed: false, code: check.guardCode || 'PERMISSION_DENIED', reason: check.reasonEn || `Write blocked for ${candidate}` };
    }
    if (check.requiresApproval) return { allowed: true, requiresApproval: true, approvalReason: check.reasonEn || 'Overwrite or write requires approval.' };
  }
  for (const candidate of deleteCandidates) {
    if (!resolveDeclaredPath(candidate)) return { allowed: false, code: 'INVALID_PATH', reason: `Invalid delete path: ${candidate}` };
    const check = checkPathPermission('DELETE', candidate, grants, { actionPermission: 'delete' });
    if (!check.allowed && !check.requiresApproval) {
      return { allowed: false, code: check.guardCode || 'PERMISSION_DENIED', reason: check.reasonEn || `Delete blocked for ${candidate}` };
    }
    return { allowed: true, requiresApproval: true, approvalReason: check.reasonEn || 'Delete requires explicit user approval.' };
  }

  return { allowed: true, requiresApproval: false, approvalReason: null };
}

function validatePlan(plan, { registry, grants, limits } = {}) {
  const errors = [];
  const warnings = [];
  const parsed = PlanSchema.safeParse(plan);
  if (!parsed.success) {
    return {
      valid: false,
      plan: null,
      errors: parsed.error.issues.map((issue) => ({ code: 'INVALID_PLAN_SCHEMA', message: `${issue.path.join('.')}: ${issue.message}` })),
      warnings
    };
  }
  const normalized = parsed.data;
  const maxActions = limits?.maxActionCount || 40;
  if (normalized.actions.length > maxActions) {
    errors.push({ code: 'MAX_ACTION_COUNT', message: `Plan has ${normalized.actions.length} actions, exceeding limit ${maxActions}.` });
  }

  const ids = new Set();
  for (const action of normalized.actions) {
    if (ids.has(action.actionId)) {
      errors.push({ code: 'DUPLICATE_ACTION_ID', actionId: action.actionId, message: `Duplicate actionId "${action.actionId}".` });
    }
    ids.add(action.actionId);
  }

  const validatedActions = [];
  for (const action of normalized.actions) {
    const actionErrors = [];
    if (isForbiddenToolName(action.toolName)) {
      actionErrors.push({ code: 'FORBIDDEN_TOOL', actionId: action.actionId, message: `Executable/shell tool "${action.toolName}" is forbidden.` });
    }
    if (action.toolName !== 'verify_file_state' && containsShellOrCodePayload(action.description)) {
      warnings.push({ code: 'SUSPICIOUS_DESCRIPTION', actionId: action.actionId, message: 'Action description contained code-like text and was treated as inert text.' });
    }

    for (const depId of action.dependencies) {
      if (!ids.has(depId)) {
        actionErrors.push({ code: 'MISSING_DEPENDENCY', actionId: action.actionId, message: `Dependency "${depId}" does not exist in plan.` });
      }
      if (depId === action.actionId) {
        actionErrors.push({ code: 'SELF_DEPENDENCY', actionId: action.actionId, message: `Action "${action.actionId}" cannot depend on itself.` });
      }
    }

    let resolvedRisk = action.riskLevel;
    let resolvedApproval = Boolean(action.requiresApproval);

    if (action.actionType === 'VERIFY_FILE' && action.toolName === 'verify_file_state') {
      if (!action.parameters || typeof action.parameters.path !== 'string' || !action.parameters.path.trim()) {
        actionErrors.push({ code: 'INVALID_ARGUMENTS', actionId: action.actionId, message: 'VERIFY_FILE requires a relative path parameter.' });
      }
    } else if (registry) {
      const toolDef = registry.get(action.toolName);
      if (!toolDef) {
        actionErrors.push({ code: 'UNKNOWN_TOOL', actionId: action.actionId, message: `Tool "${action.toolName}" is not registered in ToolRegistry.` });
      } else {
        const argCheck = toolDef.schema.safeParse(action.parameters);
        if (!argCheck.success) {
          actionErrors.push({
            code: 'INVALID_ARGUMENTS',
            actionId: action.actionId,
            message: `Invalid arguments for "${action.toolName}": ${argCheck.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`
          });
        }
        const riskInfo = classifyOperation(action.toolName, action.parameters);
        if (!riskInfo.allowed) {
          actionErrors.push({ code: riskInfo.code || 'OPERATION_LIMIT', actionId: action.actionId, message: riskInfo.message });
        } else {
          resolvedRisk = maxRisk(resolvedRisk, riskInfo.risk);
          resolvedApproval = resolvedApproval || Boolean(riskInfo.requiresApproval) || resolvedRisk === 'high' || resolvedRisk === 'critical';
        }
      }
    }

    if (grants && !actionErrors.length) {
      const permCheck = checkActionPaths(action, grants);
      if (!permCheck.allowed) {
        actionErrors.push({ code: permCheck.code, actionId: action.actionId, message: permCheck.reason });
      } else if (permCheck.requiresApproval) {
        resolvedApproval = true;
        resolvedRisk = maxRisk(resolvedRisk, 'high');
      }
    }

    if (action.actionType === 'DELETE_FILE') {
      resolvedApproval = true;
      resolvedRisk = maxRisk(resolvedRisk, 'high');
    }

    if (actionErrors.length) errors.push(...actionErrors);
    validatedActions.push({
      ...action,
      riskLevel: resolvedRisk,
      requiresApproval: resolvedApproval
    });
  }

  const cycleNode = detectDependencyCycle(validatedActions);
  if (cycleNode) {
    errors.push({ code: 'DEPENDENCY_CYCLE', actionId: cycleNode, message: `Circular dependency detected involving "${cycleNode}".` });
  }

  return {
    valid: errors.length === 0,
    plan: { ...normalized, actions: validatedActions },
    errors,
    warnings
  };
}

module.exports = {
  ACTION_TYPES,
  ACTION_TYPE_SET,
  RISK_LEVELS,
  ACTION_STATUSES,
  ConditionSchema,
  PlanActionSchema,
  PlanSchema,
  isForbiddenToolName,
  detectDependencyCycle,
  checkActionPaths,
  validatePlan
};
