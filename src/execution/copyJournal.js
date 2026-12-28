const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withPathLocks } = require('../pathLocks');

const JOURNAL_STATES = Object.freeze([
  'intent',
  'copying',
  'verified',
  'committed',
  'failed',
  'recovery_required',
]);

const TERMINAL_STATES = new Set(['committed', 'failed', 'recovery_required']);
const TEMP_FILE_MARKER = '.flowpack-copy-tmp';
const OWNED_TEMP_SUFFIX_RE = /\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.flowpack-copy-tmp$/i;

// In-process registry of currently executing safe-copy operations.
// Prevents concurrent recovery from removing active temp files or misclassifying live ops.
const activeOperations = new Map();

function normalizeKeyPart(value) {
  return String(value || '');
}

function makeOperationKey(executionId, operationId) {
  return `${normalizeKeyPart(executionId)}:${normalizeKeyPart(operationId)}`;
}

function normalizeCanonicalPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function registerActiveCopy(meta = {}) {
  const key = makeOperationKey(meta.executionId, meta.operationId);
  activeOperations.set(key, {
    key,
    executionId: meta.executionId || null,
    operationId: meta.operationId || null,
    journalPath: meta.journalPath ? normalizeCanonicalPath(meta.journalPath) : null,
    tempPath: meta.tempPath ? normalizeCanonicalPath(meta.tempPath) : null,
    destinationPath: meta.destinationPath ? normalizeCanonicalPath(meta.destinationPath) : null,
    startedAt: new Date().toISOString(),
  });
  return key;
}

function updateActiveCopyTempPath(key, tempPath) {
  const current = activeOperations.get(key);
  if (!current) return;
  current.tempPath = tempPath ? normalizeCanonicalPath(tempPath) : null;
}

function unregisterActiveCopy(key) {
  if (!key) return;
  activeOperations.delete(key);
}

function isOperationActive(record) {
  if (!record || !record.operationId) return false;
  const key = makeOperationKey(record.executionId, record.operationId);
  if (activeOperations.has(key)) return true;
  if (record.tempPath) {
    const targetTemp = normalizeCanonicalPath(record.tempPath);
    for (const active of activeOperations.values()) {
      if (active.tempPath && active.tempPath === targetTemp) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Single-process advisory lock over a journal path, designed with an optional
 * `options.lockProvider(journalPath, fn)` seam so a multi-process file lock
 * can be dropped in without rewriting journal logic.
 */
async function withJournalLock(journalPath, fn, options = {}) {
  if (typeof options.lockProvider === 'function') {
    return options.lockProvider(journalPath, fn);
  }
  return withPathLocks([journalPath], fn);
}

function appendJournalRecord(journalPath, entry, options = {}) {
  if (!journalPath || typeof journalPath !== 'string') {
    const err = new Error('Journal path is required.');
    err.code = 'JOURNAL_PERSISTENCE_FAILED';
    throw err;
  }
  const mkdirSyncFn = options.mkdirSync || fs.mkdirSync;
  const openSyncFn = options.openSync || fs.openSync;
  const writeSyncFn = options.writeSync || fs.writeSync;
  const fsyncSyncFn = options.fsyncSync || fs.fsyncSync;
  const closeSyncFn = options.closeSync || fs.closeSync;

  const record = {
    journalEntryId: crypto.randomUUID(),
    recordedAt: new Date().toISOString(),
    ...entry,
  };
  const line = `${JSON.stringify(record)}\n`;
  let fd = null;
  try {
    mkdirSyncFn(path.dirname(journalPath), { recursive: true });
    fd = openSyncFn(journalPath, 'a');
    writeSyncFn(fd, line, 'utf8');
    fsyncSyncFn(fd);
    return record;
  } catch (cause) {
    const err = new Error(`Durable copy journal write failed: ${cause?.message || 'write error'}`);
    err.code = 'JOURNAL_PERSISTENCE_FAILED';
    err.cause = cause;
    throw err;
  } finally {
    if (fd !== null) {
      try { closeSyncFn(fd); } catch {}
    }
  }
}

function readJournal(journalPath, options = {}) {
  if (!journalPath || !fs.existsSync(journalPath)) {
    return {
      entries: [],
      latestByOperation: new Map(),
      invalidLines: [],
      invalidLineDetails: [],
      integrityOk: true,
    };
  }
  const readFileSyncFn = options.readFileSync || fs.readFileSync;
  const raw = readFileSyncFn(journalPath, 'utf8');
  const endsWithNewline = raw.length === 0 || raw.endsWith('\n');
  const rawLines = raw.split(/\r?\n/);

  const entries = [];
  const invalidLines = [];
  const invalidLineDetails = [];
  const latestByOperation = new Map();

  rawLines.forEach((line, index) => {
    const isLastNonEmpty = index === rawLines.length - 1 && !endsWithNewline;
    if (!line.trim()) return;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || !parsed.operationId || !parsed.state) {
        invalidLines.push(index + 1);
        invalidLineDetails.push({
          lineNumber: index + 1,
          reason: 'Missing required operationId or state fields',
          truncated: isLastNonEmpty,
        });
        return;
      }
      if (isLastNonEmpty) {
        invalidLines.push(index + 1);
        invalidLineDetails.push({
          lineNumber: index + 1,
          reason: 'Final JSONL record is missing trailing newline terminator (possible truncated write)',
          truncated: true,
        });
        return;
      }
      entries.push(parsed);
      const key = makeOperationKey(parsed.executionId, parsed.operationId);
      const prior = latestByOperation.get(key) || { states: [] };
      latestByOperation.set(key, {
        ...prior,
        ...parsed,
        states: [...prior.states, parsed.state],
      });
    } catch (err) {
      invalidLines.push(index + 1);
      invalidLineDetails.push({
        lineNumber: index + 1,
        reason: err?.message || 'Malformed JSON line',
        truncated: index === rawLines.length - 1 && !endsWithNewline,
      });
    }
  });

  return {
    entries,
    latestByOperation,
    invalidLines,
    invalidLineDetails,
    integrityOk: invalidLines.length === 0,
  };
}

function streamHashFileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, 'r');
  let size = 0;
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest('hex'), size };
}

function isOwnedTempFilePath(tempPath, destinationPath) {
  if (!tempPath || !destinationPath || typeof tempPath !== 'string' || typeof destinationPath !== 'string') {
    return false;
  }
  const tempResolved = path.resolve(tempPath);
  const destResolved = path.resolve(destinationPath);
  if (normalizeCanonicalPath(path.dirname(tempResolved)) !== normalizeCanonicalPath(path.dirname(destResolved))) {
    return false;
  }
  const destBase = path.basename(destResolved);
  const tempBase = path.basename(tempResolved);
  const prefix = process.platform === 'win32' ? destBase.toLowerCase() : destBase;
  const candidate = process.platform === 'win32' ? tempBase.toLowerCase() : tempBase;
  return candidate.startsWith(`${prefix}.`) && OWNED_TEMP_SUFFIX_RE.test(tempBase);
}

function tryCleanupOwnedTemp(record, unlinkSyncFn, lstatSyncFn) {
  if (!record.tempPath) {
    return { attempted: false, tempRemoved: false, tempStillExists: false, ambiguousTempPreserved: false, cleanupError: null };
  }
  if (!isOwnedTempFilePath(record.tempPath, record.destinationPath)) {
    return {
      attempted: false,
      tempRemoved: false,
      tempStillExists: fs.existsSync(record.tempPath),
      ambiguousTempPreserved: true,
      cleanupError: 'Temp path ownership cannot be verified; preserved for manual review',
    };
  }
  let st;
  try {
    st = lstatSyncFn(record.tempPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { attempted: false, tempRemoved: false, tempStillExists: false, ambiguousTempPreserved: false, cleanupError: null };
    }
    return {
      attempted: true,
      tempRemoved: false,
      tempStillExists: true,
      ambiguousTempPreserved: false,
      cleanupError: err.message,
    };
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      attempted: false,
      tempRemoved: false,
      tempStillExists: true,
      ambiguousTempPreserved: true,
      cleanupError: 'Temp path is not a regular file (possible symlink); preserved for manual review',
    };
  }

  try {
    unlinkSyncFn(record.tempPath);
    return { attempted: true, tempRemoved: true, tempStillExists: false, ambiguousTempPreserved: false, cleanupError: null };
  } catch (err) {
    return {
      attempted: true,
      tempRemoved: false,
      tempStillExists: true,
      ambiguousTempPreserved: false,
      cleanupError: err?.message || 'Failed removing temp file',
    };
  }
}

function checkDestinationMatchesExpected(record, lstatSyncFn) {
  if (!record.destinationPath) {
    return { exists: false, matches: false, detail: 'Missing destinationPath' };
  }
  let st;
  try {
    st = lstatSyncFn(record.destinationPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, matches: false, detail: null };
    }
    return { exists: false, matches: false, detail: `lstat error: ${err.message}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { exists: true, matches: false, detail: 'Destination is a symlink or non-regular file' };
  }
  const expectedSize = record.expectedSourceSize ?? record.expectedSize;
  try {
    const hashed = streamHashFileSync(record.destinationPath);
    const matches = hashed.size === expectedSize && hashed.sha256 === record.expectedSourceSha256;
    return {
      exists: true,
      matches,
      actualSize: hashed.size,
      actualSha256: hashed.sha256,
      detail: matches ? null : 'Destination file hash/size differs from expected source',
    };
  } catch (err) {
    return { exists: true, matches: false, detail: `Failed hashing destination: ${err.message}` };
  }
}

function recoverIncompleteJournal(journalPath, options = {}) {
  const unlinkSyncFn = options.unlinkSync || fs.unlinkSync;
  const lstatSyncFn = options.lstatSync || fs.lstatSync;
  const journalState = readJournal(journalPath, options);
  const { latestByOperation, invalidLines, invalidLineDetails } = journalState;

  if (invalidLines.length > 0) {
    return {
      ok: false,
      code: 'JOURNAL_CORRUPTED',
      requiresManualRecovery: true,
      invalidLines,
      invalidLineDetails,
      recovered: [],
      skippedActive: [],
      reason: 'Malformed or truncated JSONL record(s) detected in journal; failing closed for manual recovery.',
    };
  }

  const recovered = [];
  const skippedActive = [];

  for (const record of latestByOperation.values()) {
    if (isOperationActive(record)) {
      skippedActive.push({
        executionId: record.executionId || null,
        operationId: record.operationId,
        state: record.state,
        reason: 'Operation is actively executing in current process',
      });
      continue;
    }

    // Terminal records (`committed` and `failed`) need no further transition or temp deletion.
    if (record.state === 'committed' || record.state === 'failed') {
      continue;
    }

    const tempCheck = tryCleanupOwnedTemp(record, unlinkSyncFn, lstatSyncFn);
    if (record.state === 'recovery_required') {
      const hadPendingTemp = Boolean(record.tempCleanupOutstanding || (record.tempPath && tempCheck.attempted));
      if (!hadPendingTemp || (!tempCheck.tempRemoved && !record.tempCleanupOutstanding)) {
        continue;
      }
      // If a post-link TEMP_CLEANUP_FAILED operation resolves its remaining temp file cleanly AND
      // committed destination verifies against expected source hash, resolve it to 'committed'.
      if (tempCheck.tempRemoved && record.committedViaLink) {
        const dstInfo = checkDestinationMatchesExpected(record, lstatSyncFn);
        if (dstInfo.matches) {
          const resolved = appendJournalRecord(journalPath, {
            executionId: record.executionId,
            approvedPlanId: record.approvedPlanId,
            operationId: record.operationId,
            sourcePath: record.sourcePath,
            sourceRelativePath: record.sourceRelativePath,
            destinationPath: record.destinationPath,
            expectedSourceSha256: record.expectedSourceSha256,
            expectedSourceSize: record.expectedSourceSize ?? record.expectedSize,
            destinationSha256: dstInfo.actualSha256,
            destinationSize: dstInfo.actualSize,
            tempPath: null,
            state: 'committed',
            recoveredFromState: 'recovery_required',
            tempRemoved: true,
            tempCleanupOutstanding: false,
            reconciliationRequired: false,
            destinationVerifiedOnRecovery: true,
            reason: 'Cleaned remaining temp file after link commit and verified destination SHA-256.',
          }, options);
          recovered.push(resolved);
          continue;
        }
      }
      // Otherwise record remaining state only if something changed (tempRemoved succeeded on non-post-link op);
      // avoid appending duplicate recovery_required rows on repeated recovery when cleanup is still blocked.
      if (!tempCheck.tempRemoved) {
        continue;
      }
      const updatedCleanup = appendJournalRecord(journalPath, {
        executionId: record.executionId,
        approvedPlanId: record.approvedPlanId,
        operationId: record.operationId,
        sourcePath: record.sourcePath,
        sourceRelativePath: record.sourceRelativePath,
        destinationPath: record.destinationPath,
        expectedSourceSha256: record.expectedSourceSha256,
        expectedSourceSize: record.expectedSourceSize ?? record.expectedSize,
        tempPath: tempCheck.tempStillExists ? record.tempPath : null,
        state: 'recovery_required',
        recoveredFromState: 'recovery_required',
        tempRemoved: tempCheck.tempRemoved,
        tempCleanupOutstanding: tempCheck.tempStillExists,
        ambiguousTempPreserved: tempCheck.ambiguousTempPreserved,
        reconciliationRequired: true,
        errorCode: record.errorCode || 'INTERRUPTED_COPY_OPERATION',
        reason: 'Orphaned temp file cleaned during recovery; manual reconciliation remains required.',
      }, options);
      recovered.push(updatedCleanup);
      continue;
    }

    const dstInfo = checkDestinationMatchesExpected(record, lstatSyncFn);

    // STRICT RULE (Finding 1): ONLY state === 'verified' (temp hashed & pre-link checks passed) may
    // automatically promote to 'committed' when destination matches expected SHA-256 AND no temp/ambiguous block remains.
    if (record.state === 'verified') {
      const canPromoteCommitted = dstInfo.matches && !tempCheck.ambiguousTempPreserved && !tempCheck.tempStillExists;
      const nextState = canPromoteCommitted ? 'committed' : 'recovery_required';
      const updated = appendJournalRecord(journalPath, {
        executionId: record.executionId,
        approvedPlanId: record.approvedPlanId,
        operationId: record.operationId,
        sourcePath: record.sourcePath,
        sourceRelativePath: record.sourceRelativePath,
        destinationPath: record.destinationPath,
        expectedSourceSha256: record.expectedSourceSha256,
        expectedSourceSize: record.expectedSourceSize ?? record.expectedSize,
        tempPath: tempCheck.tempStillExists ? record.tempPath : null,
        state: nextState,
        recoveredFromState: record.state,
        tempRemoved: tempCheck.tempRemoved,
        tempCleanupOutstanding: tempCheck.tempStillExists,
        ambiguousTempPreserved: tempCheck.ambiguousTempPreserved,
        committedViaLink: Boolean(dstInfo.matches),
        reconciliationRequired: nextState !== 'committed',
        destinationVerifiedOnRecovery: dstInfo.matches,
        errorCode: nextState === 'committed'
          ? null
          : (tempCheck.tempStillExists ? 'TEMP_CLEANUP_FAILED' : 'INTERRUPTED_VERIFIED_MISMATCH'),
        reason: nextState === 'committed'
          ? 'Destination file matches expected SHA-256 hash after interrupted verified commit.'
          : (dstInfo.detail || tempCheck.cleanupError || 'Verified operation interrupted without verified clean destination; manual recovery required.'),
      }, options);
      recovered.push(updated);
      continue;
    }

    // For pre-verification states ('intent' or 'copying'): NEVER auto-commit.
    const unexpectedWarning = dstInfo.exists
      ? 'Unexpected destination file exists for operation interrupted before verified stage; refusing automatic commit.'
      : null;

    const updated = appendJournalRecord(journalPath, {
      executionId: record.executionId,
      approvedPlanId: record.approvedPlanId,
      operationId: record.operationId,
      sourcePath: record.sourcePath,
      sourceRelativePath: record.sourceRelativePath,
      destinationPath: record.destinationPath,
      expectedSourceSha256: record.expectedSourceSha256,
      expectedSourceSize: record.expectedSourceSize ?? record.expectedSize,
      tempPath: tempCheck.tempStillExists ? record.tempPath : null,
      state: 'recovery_required',
      recoveredFromState: record.state,
      tempRemoved: tempCheck.tempRemoved,
      tempCleanupOutstanding: tempCheck.tempStillExists,
      ambiguousTempPreserved: tempCheck.ambiguousTempPreserved,
      reconciliationRequired: true,
      unexpectedDestinationExists: dstInfo.exists,
      unexpectedDestinationMatchesExpected: dstInfo.matches,
      warnings: unexpectedWarning ? [unexpectedWarning] : [],
      destinationVerifiedOnRecovery: false,
      errorCode: dstInfo.exists ? 'UNEXPECTED_DESTINATION_ON_RECOVERY' : 'INTERRUPTED_COPY_OPERATION',
      reason: unexpectedWarning
        || `Operation interrupted in pre-commit state "${record.state}"; manual recovery required.`,
    }, options);

    recovered.push(updated);
  }

  return {
    ok: true,
    code: 'OK',
    requiresManualRecovery: recovered.some((r) => r.state === 'recovery_required'),
    invalidLines,
    invalidLineDetails,
    recovered,
    skippedActive,
  };
}

async function recoverJournalSafely(journalPath, options = {}) {
  return withJournalLock(journalPath, async () => recoverIncompleteJournal(journalPath, options), options);
}

module.exports = {
  JOURNAL_STATES,
  TERMINAL_STATES,
  TEMP_FILE_MARKER,
  makeOperationKey,
  registerActiveCopy,
  updateActiveCopyTempPath,
  unregisterActiveCopy,
  isOperationActive,
  isOwnedTempFilePath,
  withJournalLock,
  appendJournalRecord,
  readJournal,
  recoverIncompleteJournal,
  recoverJournalSafely,
};
