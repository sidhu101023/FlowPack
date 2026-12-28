'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { resolveDeclaredPath, resolveRealPath, isPathWithin, SANDBOX_ROOT, WORKSPACE_ROOT, PROTECTED_OUTSIDE_DIR } = require('../sandboxGuard');

function sha256File(absPath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch { return null; }
}

function safeStat(absPath) {
  try { return fs.statSync(absPath); } catch { return null; }
}

function classifyFailureCategory(error) {
  const code = String(error?.code || '').toUpperCase();
  const msg = String(error?.message || '').toLowerCase();
  if (code === 'TOOL_UNAVAILABLE' || code === 'UNKNOWN_TOOL' || code === 'FORBIDDEN_TOOL') return 'TOOL_UNAVAILABLE';
  if (code === 'PERMISSION_DENIED' || code === 'BLOCKED' || code === 'BLOCKED_ACTION_PERMISSION' || /protected|outside|grant|permission/.test(msg)) return 'PERMISSION_DENIED';
  if (code === 'DESTINATION_EXISTS' || /already exists|collision|overwrite/.test(msg)) return 'DESTINATION_EXISTS';
  if (code === 'EACCES' || code === 'EPERM' || /inaccessible|not permitted/.test(msg)) return 'FILE_INACCESSIBLE';
  if (code === 'ENOENT' || /does not exist|not found|missing/.test(msg)) return 'FILE_MISSING';
  if (/duplicate/.test(msg)) return 'DUPLICATE_FILENAME';
  if (/unsupported|binary/.test(msg)) return 'UNSUPPORTED_FORMAT';
  if (/timeout/.test(msg)) return 'TOOL_TIMEOUT';
  if (/move|rename/.test(msg)) return 'MOVE_FAILED';
  return 'EXECUTION_ERROR';
}

function verifyFilesystemState(action) {
  const params = action.parameters || {};
  const checks = [];
  const checkReadable = (relPath) => {
    const abs = resolveDeclaredPath(relPath);
    if (!abs) return { exists: false, reason: 'Unresolvable path' };
    const real = resolveRealPath(abs);
    if ((!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isPathWithin(real, resolveRealPath(PROTECTED_OUTSIDE_DIR))) {
      return { exists: false, reason: 'Path outside permitted workspace' };
    }
    const stat = safeStat(abs);
    return stat ? { exists: true, isFile: stat.isFile(), isDirectory: stat.isDirectory(), size: stat.size, abs } : { exists: false, reason: 'Not found on disk' };
  };

  if (action.actionType === 'CREATE_FOLDER' || action.toolName === 'create_folder') {
    const target = checkReadable(params.path);
    checks.push({ check: 'folder_exists', path: params.path, passed: Boolean(target.exists && target.isDirectory), detail: target.exists && target.isDirectory ? 'Directory verified on disk.' : (target.reason || 'Path is not a directory.') });
    return { verified: checks.every((c) => c.passed), checks, filesystemState: target };
  }

  if (action.actionType === 'COPY_FILE' || action.toolName === 'copy_file') {
    const src = checkReadable(params.source);
    const dest = checkReadable(params.destination);
    const exists = Boolean(dest.exists && dest.isFile);
    const sizeMatch = exists && src.exists && dest.size === src.size;
    const hashMatch = sizeMatch && (dest.size <= 5 * 1024 * 1024 ? sha256File(src.abs) === sha256File(dest.abs) : true);
    checks.push({ check: 'destination_exists', path: params.destination, passed: exists, detail: exists ? 'Copied file exists.' : 'Copied file missing.' });
    checks.push({ check: 'content_matches_source', path: params.destination, passed: Boolean(hashMatch), detail: hashMatch ? 'Copied file matches source.' : 'Copied file size/hash differs from source.' });
    return { verified: checks.every((c) => c.passed), checks, filesystemState: { sourceExists: src.exists, destinationExists: exists, destinationSize: dest.size ?? null } };
  }

  if (action.actionType === 'MOVE_FILE' || action.actionType === 'RENAME_FILE' || ['move_file', 'rename_file'].includes(action.toolName)) {
    const src = checkReadable(params.source);
    const dest = checkReadable(params.destination);
    const destOk = Boolean(dest.exists && dest.isFile);
    const srcRemoved = !src.exists;
    checks.push({ check: 'destination_exists', path: params.destination, passed: destOk, detail: destOk ? 'Destination file exists.' : 'Destination file missing.' });
    checks.push({ check: 'source_removed', path: params.source, passed: srcRemoved, detail: srcRemoved ? 'Original source removed.' : 'Original source still exists.' });
    return { verified: checks.every((c) => c.passed), checks, filesystemState: { sourceExists: src.exists, destinationExists: destOk } };
  }

  if (action.actionType === 'DELETE_FILE' || action.toolName === 'delete_file') {
    const target = checkReadable(params.path);
    checks.push({ check: 'source_removed_to_trash', path: params.path, passed: !target.exists, detail: !target.exists ? 'File moved out of original location.' : 'File still exists at original path.' });
    return { verified: checks.every((c) => c.passed), checks, filesystemState: { exists: target.exists } };
  }

  if (action.actionType === 'GENERATE_REPORT' || ['generate_report', 'create_spreadsheet'].includes(action.toolName)) {
    const target = checkReadable(params.path);
    const ok = Boolean(target.exists && target.isFile && target.size > 0);
    checks.push({ check: 'report_exists_non_empty', path: params.path, passed: ok, detail: ok ? `Output verified (${target.size} bytes).` : 'Report file missing or empty.' });
    return { verified: checks.every((c) => c.passed), checks, filesystemState: { exists: target.exists, size: target.size ?? null } };
  }

  if (action.actionType === 'VERIFY_FILE') {
    const target = checkReadable(params.path);
    const expectType = params.expectType || 'any';
    const typeOk = expectType === 'directory' ? target.isDirectory : expectType === 'file' ? target.isFile : target.exists;
    const existsOk = params.expectExists === false ? !target.exists : Boolean(target.exists && typeOk);
    checks.push({ check: 'verify_path_state', path: params.path, passed: existsOk, detail: existsOk ? 'Verified expected filesystem state.' : `Unexpected state for ${params.path}.` });
    if (params.expectedSize !== undefined && target.exists) {
      const sizeOk = target.size === params.expectedSize;
      checks.push({ check: 'verify_size', path: params.path, passed: sizeOk, detail: sizeOk ? `Size matches (${target.size} bytes).` : `Expected ${params.expectedSize} bytes, got ${target.size}.` });
    }
    if (params.nonEmpty && target.exists) {
      const nonEmptyOk = target.size > 0;
      checks.push({ check: 'verify_non_empty', path: params.path, passed: nonEmptyOk, detail: nonEmptyOk ? 'File is non-empty.' : 'File is empty.' });
    }
    return { verified: checks.every((c) => c.passed), checks, filesystemState: { exists: target.exists, isFile: target.isFile, isDirectory: target.isDirectory, size: target.size ?? null } };
  }

  return { verified: true, checks: [], filesystemState: null };
}

function observeActionResult({ action, toolResult }) {
  if (!toolResult || toolResult.success !== true) {
    const category = classifyFailureCategory(toolResult?.error);
    return {
      succeeded: false,
      verified: false,
      reason: toolResult?.error?.message || `Action ${action.actionId} failed.`,
      discrepancy: `Tool ${action.toolName} did not succeed (${toolResult?.error?.code || 'TOOL_FAILED'}).`,
      failureCategory: category,
      recoverable: ['DESTINATION_EXISTS', 'TOOL_UNAVAILABLE', 'UNSUPPORTED_FORMAT', 'DUPLICATE_FILENAME', 'PERMISSION_DENIED', 'FILE_INACCESSIBLE', 'FILE_MISSING', 'MOVE_FAILED'].includes(category),
      checks: [],
      filesystemState: null
    };
  }

  if (toolResult.data?.approval) {
    return {
      succeeded: false,
      verified: false,
      awaitingApproval: true,
      approval: toolResult.data.approval,
      reason: toolResult.data.approval.reason || 'Approval required before executing action.',
      discrepancy: null,
      failureCategory: null,
      recoverable: true,
      checks: [],
      filesystemState: null
    };
  }

  const fsVerification = verifyFilesystemState(action);
  if (!fsVerification.verified) {
    return {
      succeeded: false,
      verified: false,
      reason: 'Tool returned without error, but independent filesystem verification failed.',
      discrepancy: fsVerification.checks.filter((c) => !c.passed).map((c) => `${c.check}: ${c.detail}`).join('; '),
      failureCategory: 'VERIFICATION_FAILED',
      recoverable: true,
      checks: fsVerification.checks,
      filesystemState: fsVerification.filesystemState
    };
  }

  return {
    succeeded: true,
    verified: true,
    reason: 'Action succeeded and matched expected result.',
    discrepancy: null,
    failureCategory: null,
    recoverable: false,
    checks: fsVerification.checks,
    filesystemState: fsVerification.filesystemState
  };
}

function verifyFinalOutcome({ request, plan, actionResults = [], inspection }) {
  const checks = [];
  const actions = plan?.actions || [];
  let verifiedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const action of actions) {
    if (action.status === 'skipped' || action.status === 'replanned') {
      skippedCount += 1;
      continue;
    }
    if (action.status === 'failed' || action.status === 'blocked') {
      failedCount += 1;
      checks.push({ actionId: action.actionId, actionType: action.actionType, passed: false, detail: action.actualResult?.reason || `Action ended in status ${action.status}.` });
      continue;
    }
    const fsCheck = verifyFilesystemState(action);
    const passed = action.status === 'completed' && fsCheck.verified;
    if (passed) verifiedCount += 1;
    else failedCount += 1;
    checks.push({
      actionId: action.actionId,
      actionType: action.actionType,
      passed,
      detail: passed ? 'Verified on disk.' : (fsCheck.checks.filter((c) => !c.passed).map((c) => c.detail).join('; ') || `Action status was ${action.status}.`)
    });
  }

  // If originals must be preserved, confirm inspected source files still exist.
  if (request?.restrictions?.includes('preserve_originals') && inspection?.files?.length) {
    let missingOriginals = 0;
    for (const file of inspection.files) {
      const abs = resolveDeclaredPath(file.path);
      if (!abs || !fs.existsSync(abs)) missingOriginals += 1;
    }
    checks.push({
      actionId: 'invariant-preserve-originals',
      actionType: 'INVARIANT',
      passed: missingOriginals === 0,
      detail: missingOriginals === 0 ? `All ${inspection.files.length} original source file(s) preserved.` : `${missingOriginals} original source file(s) missing!`
    });
    if (missingOriginals > 0) failedCount += 1;
  }

  const status = failedCount === 0 && verifiedCount >= 0 && (actions.length === 0 || verifiedCount > 0 || skippedCount === actions.length)
    ? (skippedCount > 0 && verifiedCount === 0 && actions.length > 0 ? 'partial' : (skippedCount > 0 ? 'verified' : 'verified'))
    : (verifiedCount > 0 ? 'partial' : 'failed');

  return {
    status,
    verifiedAt: new Date().toISOString(),
    verifiedCount,
    failedCount,
    skippedCount,
    totalActions: actions.length,
    checks,
    recordedResults: actionResults.length,
    summary: `Final verification ${status}: ${verifiedCount} verified, ${failedCount} failed, ${skippedCount} skipped.`
  };
}

module.exports = {
  classifyFailureCategory,
  verifyFilesystemState,
  observeActionResult,
  verifyFinalOutcome
};
