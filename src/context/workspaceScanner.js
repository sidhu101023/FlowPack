const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveDeclaredPath, resolveRealPath, isPathWithin, checkPathPermission, SANDBOX_ROOT, WORKSPACE_ROOT, PROTECTED_OUTSIDE_DIR } = require('../sandboxGuard');

function boundedNumber(value, fallback, min, max) { const parsed = Number(value); return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback; }
const DEFAULT_LIMITS = Object.freeze({ maxDepth: boundedNumber(process.env.CONTEXT_MAX_DEPTH, 10, 0, 64), maxFiles: boundedNumber(process.env.CONTEXT_MAX_FILES, 1000, 1, 100000), maxDurationMs: boundedNumber(process.env.CONTEXT_SCAN_TIMEOUT_MS, 15000, 100, 120000), maxFingerprintBytes: boundedNumber(process.env.CONTEXT_MAX_FINGERPRINT_BYTES, 2 * 1024 * 1024, 0, 50 * 1024 * 1024), maxResults: boundedNumber(process.env.CONTEXT_MAX_RESULTS, 1200, 1, 100000) });
const EXCLUDED_NAMES = new Set(['.git', 'node_modules', '.flowpack-trash', '.next', 'dist', 'build']);
const COMPLETION_REASON_PRIORITY = Object.freeze([
  'SCAN_ERROR',
  'SCAN_TIMEOUT',
  'MAX_FILES_REACHED',
  'MAX_RESULTS_REACHED',
  'MAX_DEPTH_REACHED',
  'ROOT_INACCESSIBLE'
]);

function virtualPath(absolute) {
  const resolved = path.resolve(absolute);
  if (isPathWithin(resolved, WORKSPACE_ROOT)) return 'workspace/' + path.relative(WORKSPACE_ROOT, resolved).replace(/\\/g, '/');
  return './sandbox_demo/' + path.relative(SANDBOX_ROOT, resolved).replace(/\\/g, '/');
}

function statsMatch(before, after, bytesHashed) {
  if (!before || !after) return false;
  if (Number.isFinite(bytesHashed) && bytesHashed !== before.size) return false;
  if (before.size !== after.size) return false;
  if (Math.round(before.mtimeMs) !== Math.round(after.mtimeMs)) return false;
  if (before.ino && after.ino && before.ino !== after.ino) return false;
  return true;
}

async function streamSha256(filePath, options = {}) {
  const initialStat = options.initialStat || await fs.promises.stat(filePath);
  if (!initialStat.isFile()) {
    const err = new Error('Target is not a regular file.');
    err.code = 'NOT_A_FILE';
    throw err;
  }

  const hash = crypto.createHash('sha256');
  let bytesHashed = 0;

  if (initialStat.size > 0) {
    const highWaterMark = boundedNumber(options.highWaterMark, 64 * 1024, 1024, 1024 * 1024);
    const stream = fs.createReadStream(filePath, { highWaterMark });
    let chunkIndex = 0;
    for await (const chunk of stream) {
      hash.update(chunk);
      bytesHashed += chunk.length;
      if (typeof options.onChunk === 'function') {
        await options.onChunk({ chunkIndex, bytesHashed, chunkLength: chunk.length });
      }
      chunkIndex += 1;
    }
  }

  const finalStat = await fs.promises.stat(filePath);
  if (!statsMatch(initialStat, finalStat, bytesHashed)) {
    const err = new Error('File size or modification metadata changed while streaming SHA-256.');
    err.code = 'FILE_CHANGED_DURING_HASH';
    err.finalStat = finalStat;
    throw err;
  }

  return {
    sha256: hash.digest('hex'),
    size: finalStat.size,
    modifiedMs: Math.round(finalStat.mtimeMs)
  };
}

function pickCompletionReason(reasonsSet) {
  for (const reason of COMPLETION_REASON_PRIORITY) {
    if (reasonsSet.has(reason)) return reason;
  }
  return 'COMPLETE';
}

async function scanWorkspace({ roots, grants, limits = {} }) {
  const config = {
    maxDepth: boundedNumber(limits.maxDepth, DEFAULT_LIMITS.maxDepth, 0, 64),
    maxFiles: boundedNumber(limits.maxFiles, DEFAULT_LIMITS.maxFiles, 1, 100000),
    maxDurationMs: boundedNumber(limits.maxDurationMs, DEFAULT_LIMITS.maxDurationMs, 100, 120000),
    maxFingerprintBytes: boundedNumber(limits.maxFingerprintBytes, DEFAULT_LIMITS.maxFingerprintBytes, 0, 50 * 1024 * 1024),
    maxResults: boundedNumber(limits.maxResults, DEFAULT_LIMITS.maxResults, 1, 100000)
  };
  const startedAt = new Date().toISOString(), startedMs = Date.now(), deadline = startedMs + config.maxDurationMs;
  const folders = [], files = [], emptyFolders = [], warnings = [], scanWarnings = [], hashingIncompleteFiles = [], hashingWarnings = [], rootsFound = [];
  const completionReasons = new Set();
  let scanTruncated = false;

  function recordHashingIncomplete(pathValue, name, size, code, reason) {
    if (!hashingIncompleteFiles.some((item) => item.path === pathValue && item.code === code)) {
      hashingIncompleteFiles.push({ path: pathValue, name, size: size ?? null, code, reason });
    }
    if (!hashingWarnings.some((item) => item.path === pathValue && item.code === code)) {
      hashingWarnings.push({ path: pathValue, code, message: reason });
    }
  }

  function warn(pathValue, code, message, critical = false) {
    const entry = { path: pathValue, code, message };
    if (critical) {
      if (!scanWarnings.some((item) => item.code === code && item.path === pathValue)) {
        scanWarnings.push(entry);
      }
      if (!warnings.some((item) => item.code === code && item.path === pathValue)) {
        warnings.push(entry);
      }
      return;
    }
    if (warnings.length < 100) warnings.push(entry);
  }

  function markIncomplete(reason, pathValue, message) {
    scanTruncated = true;
    completionReasons.add(reason);
    warn(pathValue, reason, message, true);
  }

  function limitReachedBeforeEntry(pathValue) {
    if (Date.now() > deadline) {
      markIncomplete('SCAN_TIMEOUT', pathValue, 'Scan stopped at the configured time limit.');
      return true;
    }
    if (files.length >= config.maxFiles) {
      markIncomplete('MAX_FILES_REACHED', pathValue, `Scan stopped at the configured maximum file limit (${config.maxFiles}).`);
      return true;
    }
    if (folders.length + files.length >= config.maxResults) {
      markIncomplete('MAX_RESULTS_REACHED', pathValue, `Scan stopped at the configured maximum result limit (${config.maxResults}).`);
      return true;
    }
    return false;
  }

  async function visit(absolute, rootAbsolute, depth) {
    const virtual = virtualPath(absolute);
    if (limitReachedBeforeEntry(virtual)) return;

    const permission = checkPathPermission('READ', virtual, grants);
    if (!permission.allowed) {
      warn(virtual, 'INACCESSIBLE', 'Read permission was unavailable for this path.');
      return;
    }
    let stat;
    try {
      stat = await fs.promises.stat(absolute);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        warn(virtual, 'FILE_DISAPPEARED', 'Path disappeared during workspace scanning.');
        return;
      }
      completionReasons.add('SCAN_ERROR');
      warn(virtual, 'SCAN_ERROR', 'The path could not be inspected.', true);
      return;
    }

    if (stat.isFile()) {
      const file = {
        path: virtual,
        relativePath: path.relative(rootAbsolute, absolute).replace(/\\/g, '/'),
        name: path.basename(absolute),
        extension: path.extname(absolute).toLowerCase(),
        size: stat.size,
        empty: stat.size === 0,
        modifiedAt: stat.mtime.toISOString(),
        modifiedMs: Math.round(stat.mtimeMs),
        type: 'file',
        sha256: null,
        hashStatus: 'pending',
        changedDuringHash: false,
        fingerprint: 'meta:' + stat.size + ':' + Math.round(stat.mtimeMs)
      };
      try {
        const hashed = await streamSha256(absolute, { initialStat: stat });
        file.sha256 = hashed.sha256;
        file.hashStatus = 'hashed';
        file.fingerprint = 'sha256:' + hashed.sha256;
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const reason = 'File disappeared while streaming its SHA-256 content hash.';
          recordHashingIncomplete(virtual, path.basename(absolute), stat.size, 'FILE_DISAPPEARED_DURING_HASH', reason);
          warn(virtual, 'FILE_DISAPPEARED', reason, true);
          return;
        }
        if (error?.code === 'FILE_CHANGED_DURING_HASH') {
          file.changedDuringHash = true;
          file.hashStatus = 'changed_during_hash';
          if (error.finalStat) {
            file.size = error.finalStat.size;
            file.empty = error.finalStat.size === 0;
            file.modifiedAt = error.finalStat.mtime.toISOString();
            file.modifiedMs = Math.round(error.finalStat.mtimeMs);
            file.fingerprint = 'meta:' + error.finalStat.size + ':' + Math.round(error.finalStat.mtimeMs);
          }
          const reason = 'File changed during streaming SHA-256 hashing; metadata fingerprint retained instead of an exact hash.';
          recordHashingIncomplete(virtual, file.name, file.size, 'FILE_CHANGED_DURING_HASH', reason);
          warn(virtual, 'FILE_CHANGED_DURING_HASH', reason, true);
        } else {
          file.hashStatus = 'hash_failed';
          const reason = 'File metadata was available, but its SHA-256 hash could not be streamed.';
          recordHashingIncomplete(virtual, file.name, file.size, 'HASH_READ_FAILED', reason);
          warn(virtual, 'HASH_READ_FAILED', reason, true);
        }
      }
      files.push(file);
      return;
    }

    if (!stat.isDirectory()) return;
    if (depth > config.maxDepth) {
      markIncomplete('MAX_DEPTH_REACHED', virtual, `Nested scan stopped beyond configured maximum depth (${config.maxDepth}).`);
      return;
    }
    const record = { path: virtual, relativePath: path.relative(rootAbsolute, absolute).replace(/\\/g, '/'), name: path.basename(absolute), depth, modifiedAt: stat.mtime.toISOString(), type: 'directory' };
    folders.push(record);

    let entries;
    try {
      entries = await fs.promises.readdir(absolute, { withFileTypes: true });
    } catch {
      completionReasons.add('SCAN_ERROR');
      warn(virtual, 'SCAN_ERROR', 'Directory contents could not be listed.', true);
      return;
    }

    const visible = entries.filter((entry) => !entry.name.startsWith('.') && !EXCLUDED_NAMES.has(entry.name.toLowerCase()));
    if (visible.length === 0) emptyFolders.push(virtual);

    for (const entry of visible) {
      const next = path.join(absolute, entry.name);
      const nextVirtual = virtualPath(next);
      if (entry.isSymbolicLink()) {
        warn(nextVirtual, 'SYMLINK_SKIPPED', 'Symbolic links are excluded from workspace discovery.');
        continue;
      }
      if (!isPathWithin(resolveRealPath(next), resolveRealPath(rootAbsolute))) {
        warn(nextVirtual, 'PATH_ESCAPE', 'A path resolved outside the selected workspace and was skipped.');
        continue;
      }
      if (depth >= config.maxDepth) {
        if (entry.isDirectory()) {
          markIncomplete('MAX_DEPTH_REACHED', nextVirtual, `Traversal stopped before subdirectory at maximum depth (${config.maxDepth}).`);
          continue;
        }
        if (!entry.isFile()) {
          try {
            const childStat = await fs.promises.stat(next);
            if (childStat.isDirectory()) {
              markIncomplete('MAX_DEPTH_REACHED', nextVirtual, `Traversal stopped before subdirectory at maximum depth (${config.maxDepth}).`);
              continue;
            }
          } catch {
            continue;
          }
        }
      }
      if (limitReachedBeforeEntry(nextVirtual)) break;
      await visit(next, rootAbsolute, depth + 1);
    }
  }

  const rootList = Array.isArray(roots) ? roots : [];
  if (rootList.length === 0) {
    completionReasons.add('ROOT_INACCESSIBLE');
    warn('', 'ROOT_INACCESSIBLE', 'No workspace roots were provided for discovery.', true);
  }

  for (const inputRoot of rootList) {
    const rootLabel = String(inputRoot);
    if (limitReachedBeforeEntry(rootLabel)) break;

    const absolute = resolveDeclaredPath(inputRoot);
    if (!absolute) {
      completionReasons.add('ROOT_INACCESSIBLE');
      warn(rootLabel, 'INVALID_ROOT', 'The selected workspace could not be resolved.', true);
      continue;
    }
    const real = resolveRealPath(absolute);
    if ((!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isPathWithin(real, resolveRealPath(PROTECTED_OUTSIDE_DIR))) {
      completionReasons.add('ROOT_INACCESSIBLE');
      warn(rootLabel, 'OUTSIDE_WORKSPACE', 'The selected root is outside the permitted workspace.', true);
      continue;
    }
    const rootPermission = checkPathPermission('READ', inputRoot, grants);
    if (!rootPermission.allowed) {
      completionReasons.add('ROOT_INACCESSIBLE');
      warn(rootLabel, 'PERMISSION_DENIED', 'The selected root is not covered by the workflow READ grant.', true);
      continue;
    }
    if (!fs.existsSync(real)) {
      completionReasons.add('ROOT_INACCESSIBLE');
      warn(rootLabel, 'ROOT_INACCESSIBLE', 'The selected workspace root does not exist.', true);
      continue;
    }
    if (path.basename(real).startsWith('.') || EXCLUDED_NAMES.has(path.basename(real).toLowerCase())) {
      completionReasons.add('ROOT_INACCESSIBLE');
      warn(rootLabel, 'EXCLUDED_ROOT', 'Hidden and excluded directories are not scanned.', true);
      continue;
    }
    rootsFound.push({ path: virtualPath(real), name: path.basename(real) || 'workspace' });
    await visit(real, real, 0);
  }

  const scanCompletionReason = pickCompletionReason(completionReasons);
  const scanIncomplete = scanCompletionReason !== 'COMPLETE' || scanTruncated;
  const scanComplete = !scanIncomplete;
  const hashingComplete = hashingIncompleteFiles.length === 0;

  return {
    version: 1,
    workspace: rootsFound.map((root) => root.name).join(', ') || 'Authorized workspace',
    roots: rootsFound,
    scannedAt: startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    folders,
    files,
    emptyFolders,
    warnings,
    scanWarnings,
    hashingComplete,
    hashingIncompleteFiles,
    hashingWarnings,
    scanComplete,
    scanIncomplete,
    scanTruncated,
    scanCompletionReason,
    truncated: scanTruncated,
    counts: { folders: folders.length, files: files.length, supportedFiles: 0, unsupportedFiles: 0, hashingIncompleteFiles: hashingIncompleteFiles.length }
  };
}

async function fingerprintFile(filePath) {
  try {
    const hashed = await streamSha256(filePath);
    return { fingerprint: 'sha256:' + hashed.sha256, sha256: hashed.sha256, size: hashed.size, modifiedMs: hashed.modifiedMs };
  } catch (error) {
    if (error?.code === 'FILE_CHANGED_DURING_HASH' && error.finalStat) {
      return { fingerprint: 'meta:' + error.finalStat.size + ':' + Math.round(error.finalStat.mtimeMs), sha256: null, changedDuringHash: true, size: error.finalStat.size, modifiedMs: Math.round(error.finalStat.mtimeMs) };
    }
    return null;
  }
}

module.exports = { DEFAULT_LIMITS, EXCLUDED_NAMES, boundedNumber, virtualPath, streamSha256, scanWorkspace, fingerprintFile };
