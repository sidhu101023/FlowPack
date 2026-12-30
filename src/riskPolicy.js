const fs = require('fs');
const { resolveDeclaredPath } = require('./sandboxGuard');

function boundedLimit(name, fallback, min, max) {
  const raw = process.env[name];
  const parsed = raw === undefined || raw === '' ? fallback : Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}
const LIMITS = Object.freeze({
  maxToolCalls: boundedLimit('AGENT_MAX_TOOL_CALLS', 40, 1, 1000),
  maxBatchOperations: boundedLimit('AGENT_MAX_BATCH_OPERATIONS', 100, 1, 1000),
  highRiskBatchCount: boundedLimit('AGENT_HIGH_RISK_BATCH_COUNT', 10, 2, 1000),
  criticalAffectedFiles: boundedLimit('AGENT_CRITICAL_AFFECTED_FILES', 25, 1, 100000),
  criticalTotalBytes: boundedLimit('AGENT_CRITICAL_TOTAL_BYTES', 100 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER)
});

function operationPaths(name, args = {}) {
  if (name === 'organize_files') return (args.operations || []).flatMap((item) => [item.source, item.destination]).filter(Boolean);
  return [args.source, args.path, args.destination].filter((value) => typeof value === 'string');
}

function affectedFileFacts(paths) {
  const seen = new Set(); let count = 0, totalBytes = 0;
  for (const value of paths) {
    const absolute = resolveDeclaredPath(value);
    if (!absolute || seen.has(absolute.toLowerCase())) continue;
    seen.add(absolute.toLowerCase());
    try { const stat = fs.statSync(absolute); if (stat.isFile()) { count += 1; totalBytes += stat.size; } } catch {}
  }
  return { count, totalBytes };
}

function classifyOperation(name, args = {}) {
  const operations = name === 'organize_files' ? args.operations || [] : [];
  const operationCount = operations.length || 1;
  const facts = affectedFileFacts(operationPaths(name, args));
  if (operationCount > LIMITS.maxBatchOperations) return { allowed: false, code: 'OPERATION_LIMIT', message: `The request contains ${operationCount} operations; limit is ${LIMITS.maxBatchOperations}.`, risk: 'critical', requiresApproval: true, operationCount, ...facts };
  let risk = 'low';
  if (['create_folder', 'copy_file', 'generate_report', 'create_spreadsheet', 'drive_download_file'].includes(name)) risk = 'medium';
  if (['move_file', 'rename_file', 'delete_file'].includes(name)) risk = 'high';
  if (name === 'organize_files') risk = operationCount > 1 ? 'high' : 'medium';
  const dest = resolveDeclaredPath(args.destination || args.path || '');
  try { if (dest && fs.statSync(dest).isFile() && ['copy_file', 'move_file', 'rename_file', 'generate_report', 'create_spreadsheet', 'drive_download_file'].includes(name)) risk = 'high'; } catch {}
  if (name === 'organize_files' && operationCount >= LIMITS.highRiskBatchCount) risk = 'critical';
  if (facts.count >= LIMITS.criticalAffectedFiles || facts.totalBytes >= LIMITS.criticalTotalBytes) risk = 'critical';
  return { allowed: true, risk, requiresApproval: risk === 'high' || risk === 'critical', operationCount, ...facts };
}

module.exports = { LIMITS, operationPaths, affectedFileFacts, classifyOperation };
