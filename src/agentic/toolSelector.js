'use strict';

const path = require('path');
const { isForbiddenToolName, checkActionPaths } = require('./actionSchema');

const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.xlsm']);
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.log', '.js', '.ts', '.py', '.java', '.cpp', '.c', '.h', '.html', '.css', '.xml', '.yml', '.yaml']);

const ACTION_TOOL_CANDIDATES = Object.freeze({
  CREATE_FOLDER: ['create_folder'],
  READ_FILE: ['read_document', 'read_text_file', 'read_file', 'get_file_metadata'],
  SEARCH_FILES: ['search_files', 'list_files'],
  COPY_FILE: ['copy_file'],
  MOVE_FILE: ['move_file', 'organize_files'],
  RENAME_FILE: ['rename_file'],
  DELETE_FILE: ['delete_file'],
  GENERATE_REPORT: ['generate_report', 'create_spreadsheet'],
  VERIFY_FILE: ['verify_file_state', 'get_file_metadata', 'list_files'],
  CUSTOM_REGISTERED_TOOL: []
});

function selectReadTool(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (DOCUMENT_EXTENSIONS.has(ext)) return ['read_document', 'get_file_metadata'];
  if (TEXT_EXTENSIONS.has(ext)) return ['read_text_file', 'read_file', 'read_document', 'get_file_metadata'];
  return ['get_file_metadata'];
}

function selectReportTool(filePath, params = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.xlsx' || Array.isArray(params.sheets)) return ['create_spreadsheet'];
  return ['generate_report'];
}

function hasRequiredActionPermission(permissions, grants) {
  const actionPerms = grants?.actionPermissions;
  if (!actionPerms || typeof actionPerms !== 'object') return true;
  for (const perm of permissions || []) {
    if (perm in actionPerms && actionPerms[perm] === false) return false;
  }
  return true;
}

/**
 * Selects the best registered tool for a structured plan action.
 * Never allows AI-generated tool names or parameters to bypass ToolRegistry validation or permissions.
 */
function selectToolForAction({ action, registry, grants, excludedTools = [] }) {
  if (!action || !registry) {
    return { selected: false, code: 'INVALID_SELECTION_CONTEXT', reason: 'Action and ToolRegistry are required.' };
  }

  const excluded = new Set(excludedTools || []);

  if (action.actionType === 'VERIFY_FILE' && action.toolName === 'verify_file_state') {
    return {
      selected: true,
      toolName: 'verify_file_state',
      parameters: action.parameters || {},
      permissionsRequired: ['read'],
      alternatives: ['get_file_metadata'],
      reason: 'Deterministic filesystem verification selected for VERIFY_FILE action.'
    };
  }

  let candidates = [];
  if (action.toolName && !isForbiddenToolName(action.toolName)) {
    candidates.push(action.toolName);
  }
  if (action.actionType === 'READ_FILE') {
    candidates = [...new Set([...candidates, ...selectReadTool(action.parameters?.path)])];
  } else if (action.actionType === 'GENERATE_REPORT') {
    candidates = [...new Set([...candidates, ...selectReportTool(action.parameters?.path, action.parameters)])];
  } else {
    const defaults = ACTION_TOOL_CANDIDATES[action.actionType] || [];
    candidates = [...new Set([...candidates, ...defaults])];
  }

  // Filter out forbidden and excluded tools.
  candidates = candidates.filter((name) => !isForbiddenToolName(name) && !excluded.has(name));

  // If the AI requested a specific forbidden tool and nothing else was valid, fail closed.
  if (!candidates.length) {
    return {
      selected: false,
      code: isForbiddenToolName(action.toolName) ? 'FORBIDDEN_TOOL' : 'TOOL_UNAVAILABLE',
      reason: isForbiddenToolName(action.toolName)
        ? `Tool "${action.toolName}" is forbidden.`
        : `No permitted registered tool is available for action type ${action.actionType}.`
    };
  }

  const rejectionReasons = [];
  for (const name of candidates) {
    const tool = registry.get(name);
    if (!tool) {
      rejectionReasons.push(`${name}: not registered`);
      continue;
    }
    if (!hasRequiredActionPermission(tool.permissions, grants)) {
      rejectionReasons.push(`${name}: action permission denied`);
      continue;
    }
    const candidateParams = { ...(action.parameters || {}) };
    if (name === 'read_document' && !candidateParams.max_chars) {
      // leave optional max_chars undefined so strict schema passes cleanly
    }
    const argCheck = tool.schema.safeParse(candidateParams);
    if (!argCheck.success) {
      rejectionReasons.push(`${name}: invalid arguments (${argCheck.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')})`);
      continue;
    }
    if (grants) {
      const pathCheck = checkActionPaths({ ...action, toolName: name, parameters: argCheck.data }, grants);
      if (!pathCheck.allowed) {
        rejectionReasons.push(`${name}: ${pathCheck.reason}`);
        continue;
      }
    }
    return {
      selected: true,
      toolName: name,
      parameters: argCheck.data,
      permissionsRequired: tool.permissions || [],
      alternatives: candidates.filter((other) => other !== name && Boolean(registry.get(other))),
      reason: name === action.toolName
        ? `Selected registered tool "${name}" after schema and permission validation.`
        : `Selected compatible registered tool "${name}" (preferred over "${action.toolName || 'unspecified'}").`
    };
  }

  return {
    selected: false,
    code: 'TOOL_VALIDATION_FAILED',
    reason: `No candidate tool passed validation for ${action.actionType}: ${rejectionReasons.join(' | ')}`
  };
}

module.exports = {
  ACTION_TOOL_CANDIDATES,
  selectReadTool,
  selectReportTool,
  selectToolForAction
};
