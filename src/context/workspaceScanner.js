const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveDeclaredPath, resolveRealPath, isPathWithin, checkPathPermission, SANDBOX_ROOT, WORKSPACE_ROOT, PROTECTED_OUTSIDE_DIR } = require('../sandboxGuard');

function boundedNumber(value, fallback, min, max) { const parsed = Number(value); return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback; }
const DEFAULT_LIMITS = Object.freeze({ maxDepth: boundedNumber(process.env.CONTEXT_MAX_DEPTH, 10, 0, 64), maxFiles: boundedNumber(process.env.CONTEXT_MAX_FILES, 1000, 1, 100000), maxDurationMs: boundedNumber(process.env.CONTEXT_SCAN_TIMEOUT_MS, 15000, 100, 120000), maxFingerprintBytes: boundedNumber(process.env.CONTEXT_MAX_FINGERPRINT_BYTES, 2 * 1024 * 1024, 0, 50 * 1024 * 1024), maxResults: boundedNumber(process.env.CONTEXT_MAX_RESULTS, 1200, 1, 100000) });
const EXCLUDED_NAMES = new Set(['.git', 'node_modules', '.flowpack-trash', '.next', 'dist', 'build']);

function virtualPath(absolute) {
  const resolved = path.resolve(absolute);
  if (isPathWithin(resolved, WORKSPACE_ROOT)) return 'workspace/' + path.relative(WORKSPACE_ROOT, resolved).replace(/\\/g, '/');
  return './sandbox_demo/' + path.relative(SANDBOX_ROOT, resolved).replace(/\\/g, '/');
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }

async function scanWorkspace({ roots, grants, limits = {} }) {
  const config = {
    maxDepth: boundedNumber(limits.maxDepth, DEFAULT_LIMITS.maxDepth, 0, 64),
    maxFiles: boundedNumber(limits.maxFiles, DEFAULT_LIMITS.maxFiles, 1, 100000),
    maxDurationMs: boundedNumber(limits.maxDurationMs, DEFAULT_LIMITS.maxDurationMs, 100, 120000),
    maxFingerprintBytes: boundedNumber(limits.maxFingerprintBytes, DEFAULT_LIMITS.maxFingerprintBytes, 0, 50 * 1024 * 1024),
    maxResults: boundedNumber(limits.maxResults, DEFAULT_LIMITS.maxResults, 1, 100000)
  };
  const startedAt = new Date().toISOString(), startedMs = Date.now(), deadline = startedMs + config.maxDurationMs;
  const folders = [], files = [], emptyFolders = [], warnings = [], rootsFound = [];
  let truncated = false;
  function warn(pathValue, code, message) { if (warnings.length < 100) warnings.push({ path: pathValue, code, message }); }
  async function visit(absolute, rootAbsolute, depth) {
    if (Date.now() > deadline) { truncated = true; warn(virtualPath(absolute), 'SCAN_TIMEOUT', 'Scan stopped at the configured time limit.'); return; }
    if (files.length >= config.maxFiles || folders.length + files.length >= config.maxResults) { truncated = true; return; }
    const virtual = virtualPath(absolute);
    const permission = checkPathPermission('READ', virtual, grants);
    if (!permission.allowed) { warn(virtual, 'INACCESSIBLE', 'Read permission was unavailable for this path.'); return; }
    let stat;
    try { stat = await fs.promises.stat(absolute); } catch { warn(virtual, 'INACCESSIBLE', 'The path could not be inspected.'); return; }
    if (stat.isFile()) {
      const file = { path: virtual, relativePath: path.relative(rootAbsolute, absolute).replace(/\\/g, '/'), name: path.basename(absolute), extension: path.extname(absolute).toLowerCase(), size: stat.size, modifiedAt: stat.mtime.toISOString(), modifiedMs: Math.round(stat.mtimeMs), type: 'file', fingerprint: 'meta:' + stat.size + ':' + Math.round(stat.mtimeMs) };
      if (stat.size <= config.maxFingerprintBytes) {
        try { file.fingerprint = 'sha256:' + sha256(await fs.promises.readFile(absolute)); } catch { warn(virtual, 'INACCESSIBLE', 'File metadata was available, but its fingerprint could not be read.'); }
      }
      files.push(file); return;
    }
    if (!stat.isDirectory()) return;
    const record = { path: virtual, relativePath: path.relative(rootAbsolute, absolute).replace(/\\/g, '/'), name: path.basename(absolute), depth, modifiedAt: stat.mtime.toISOString(), type: 'directory' };
    folders.push(record);
    if (depth >= config.maxDepth) { warn(virtual, 'DEPTH_LIMIT', 'Nested scan stopped at the configured maximum depth.'); return; }
    let entries;
    try { entries = await fs.promises.readdir(absolute, { withFileTypes: true }); }
    catch { warn(virtual, 'INACCESSIBLE', 'Directory contents could not be listed.'); return; }
    const visible = entries.filter((entry) => !entry.name.startsWith('.') && !EXCLUDED_NAMES.has(entry.name.toLowerCase()));
    if (visible.length === 0) emptyFolders.push(virtual);
    for (const entry of visible) {
      if (Date.now() > deadline || files.length >= config.maxFiles || folders.length + files.length >= config.maxResults) { truncated = true; break; }
      if (entry.isSymbolicLink()) { warn(virtualPath(path.join(absolute, entry.name)), 'SYMLINK_SKIPPED', 'Symbolic links are excluded from workspace discovery.'); continue; }
      const next = path.join(absolute, entry.name);
      if (!isPathWithin(resolveRealPath(next), resolveRealPath(rootAbsolute))) { warn(virtualPath(next), 'PATH_ESCAPE', 'A path resolved outside the selected workspace and was skipped.'); continue; }
      await visit(next, rootAbsolute, depth + 1);
    }
  }

  for (const inputRoot of roots || []) {
    const absolute = resolveDeclaredPath(inputRoot);
    if (!absolute) { warn(String(inputRoot), 'INVALID_ROOT', 'The selected workspace could not be resolved.'); continue; }
    const real = resolveRealPath(absolute);
    if ((!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isPathWithin(real, resolveRealPath(PROTECTED_OUTSIDE_DIR))) {
      warn(String(inputRoot), 'OUTSIDE_WORKSPACE', 'The selected root is outside the permitted workspace.'); continue;
    }
    const rootPermission = checkPathPermission('READ', inputRoot, grants);
    if (!rootPermission.allowed) { warn(String(inputRoot), 'PERMISSION_DENIED', 'The selected root is not covered by the workflow READ grant.'); continue; }
    if (path.basename(real).startsWith('.') || EXCLUDED_NAMES.has(path.basename(real).toLowerCase())) { warn(String(inputRoot), 'EXCLUDED_ROOT', 'Hidden and excluded directories are not scanned.'); continue; }
    rootsFound.push({ path: virtualPath(real), name: path.basename(real) || 'workspace' });
    await visit(real, real, 0);
  }
  return { version: 1, workspace: rootsFound.map((root) => root.name).join(', ') || 'Authorized workspace', roots: rootsFound, scannedAt: startedAt, completedAt: new Date().toISOString(), durationMs: Date.now() - startedMs, folders, files, emptyFolders, warnings, truncated, counts: { folders: folders.length, files: files.length, supportedFiles: 0, unsupportedFiles: 0 } };
}

async function fingerprintFile(filePath, maxBytes = DEFAULT_LIMITS.maxFingerprintBytes) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return null;
    if (stat.size <= maxBytes) return { fingerprint: 'sha256:' + sha256(await fs.promises.readFile(filePath)), size: stat.size, modifiedMs: Math.round(stat.mtimeMs) };
    return { fingerprint: 'meta:' + stat.size + ':' + Math.round(stat.mtimeMs), size: stat.size, modifiedMs: Math.round(stat.mtimeMs) };
  } catch { return null; }
}

module.exports = { DEFAULT_LIMITS, EXCLUDED_NAMES, boundedNumber, virtualPath, scanWorkspace, fingerprintFile };
