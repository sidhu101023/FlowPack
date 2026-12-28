const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SANDBOX_ROOT,
  WORKSPACE_ROOT,
  isPathWithin,
  isProtectedResource,
  validatePathComponents,
  checkPathPermission,
} = require('../sandboxGuard');
const {
  appendJournalRecord,
  readJournal,
  withJournalLock,
  registerActiveCopy,
  updateActiveCopyTempPath,
  unregisterActiveCopy,
} = require('./copyJournal');

const DEFAULT_CHUNK_BYTES = 64 * 1024;
const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const UNSUPPORTED_LINK_ERRNOS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

function makeFailure(code, message, extra = {}) {
  return {
    ok: false,
    verified: false,
    state: extra.state || 'failed',
    code,
    message,
    ...extra,
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSha256Hex(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value.trim());
}

function validateWindowsSafeRelativeSegments(relPath) {
  if (!isNonEmptyString(relPath)) {
    return { valid: false, code: 'INVALID_REQUEST', reason: 'Relative path must be a non-empty string' };
  }
  if (relPath.includes('\0')) {
    return { valid: false, code: 'PATH_TRAVERSAL', reason: 'Path contains null byte' };
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    return { valid: false, code: 'PATH_TRAVERSAL', reason: 'Relative path must not be absolute or drive-prefixed' };
  }
  const normalized = String(relPath).replace(/\\/g, '/');
  const rawSegments = normalized.split('/');
  for (const segment of rawSegments) {
    if (!segment || segment === '.' || segment === '..') {
      return { valid: false, code: 'PATH_TRAVERSAL', reason: `Unsafe relative path segment "${segment}"` };
    }
    if (/[<>:"|?*\x00-\x1f]/.test(segment)) {
      return { valid: false, code: 'INVALID_DESTINATION_NAME', reason: `Illegal character in filename segment "${segment}"` };
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return { valid: false, code: 'INVALID_DESTINATION_NAME', reason: `Segment "${segment}" ends with forbidden trailing dot or space` };
    }
    const baseWithoutExt = segment.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_BASENAMES.has(baseWithoutExt)) {
      return { valid: false, code: 'RESERVED_WINDOWS_FILENAME', reason: `Reserved Windows filename "${segment}" is forbidden` };
    }
  }
  return { valid: true, segments: rawSegments };
}

function validateAbsoluteTargetFilename(absPath) {
  const parsed = path.parse(absPath);
  const remainder = absPath.slice(parsed.root.length);
  const segments = remainder.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return { valid: false, code: 'PATH_TRAVERSAL', reason: `Path contains traversal segment "${segment}"` };
    }
    if (/[<>:"|?*\x00-\x1f]/.test(segment)) {
      return { valid: false, code: 'INVALID_DESTINATION_NAME', reason: `Illegal character in segment "${segment}"` };
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return { valid: false, code: 'INVALID_DESTINATION_NAME', reason: `Segment "${segment}" ends with trailing dot or space` };
    }
    const baseWithoutExt = segment.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_BASENAMES.has(baseWithoutExt)) {
      return { valid: false, code: 'RESERVED_WINDOWS_FILENAME', reason: `Reserved Windows filename "${segment}" is forbidden` };
    }
  }
  return { valid: true };
}

function validateCopyRequest(request) {
  if (!request || typeof request !== 'object') {
    return makeFailure('INVALID_REQUEST', 'Copy request must be an object');
  }
  const requiredStrings = [
    'executionId',
    'approvedPlanId',
    'approvalFingerprint',
    'operationId',
    'sourceAbsolutePath',
    'sourceRelativePath',
    'expectedSourceSha256',
    'calculatedDestinationPath',
    'approvedDestinationRoot',
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(request[field])) {
      return makeFailure('INVALID_REQUEST', `Missing or invalid required field: ${field}`);
    }
    if (request[field].includes('\0')) {
      return makeFailure('PATH_TRAVERSAL', `Null byte detected in ${field}`);
    }
  }
  if (!isSha256Hex(request.approvalFingerprint)) {
    return makeFailure('INVALID_REQUEST', 'approvalFingerprint must be a valid 64-character SHA-256 hex digest');
  }
  if (!isSha256Hex(request.expectedSourceSha256)) {
    return makeFailure('INVALID_REQUEST', 'expectedSourceSha256 must be a valid 64-character SHA-256 hex digest');
  }
  if (!Number.isInteger(request.expectedSourceSize) || request.expectedSourceSize < 0) {
    return makeFailure('INVALID_REQUEST', 'expectedSourceSize must be a non-negative integer');
  }
  if (!request.grants || typeof request.grants !== 'object') {
    return makeFailure('MISSING_GRANTS', 'Trusted server grants are required for copy execution');
  }
  // Explicit permission enforcement only (no legacy fallback): fail closed if actionPermissions.copy !== true.
  const actionPerms = request.grants.actionPermissions;
  if (!actionPerms || typeof actionPerms !== 'object' || Array.isArray(actionPerms)) {
    return makeFailure('COPY_PERMISSION_DENIED', 'Explicit grants.actionPermissions object with copy=true is required');
  }
  if (actionPerms.copy !== true) {
    return makeFailure('COPY_PERMISSION_DENIED', 'The installed workspace policy does not explicitly allow copy');
  }
  const relCheck = validateWindowsSafeRelativeSegments(request.sourceRelativePath);
  if (!relCheck.valid) {
    return makeFailure(relCheck.code, relCheck.reason);
  }
  return null;
}

async function inspectExistingComponentsWithLstat(targetAbs, lstatFn, roleLabel) {
  const parsed = path.parse(targetAbs);
  const segments = targetAbs.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  let deepestExistingStat = null;
  let missingIndex = -1;

  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let st;
    try {
      st = await lstatFn(cursor);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        missingIndex = i;
        break;
      }
      return {
        ok: false,
        code: err && (err.code === 'EACCES' || err.code === 'EPERM') ? 'PERMISSION_DENIED' : 'LSTAT_FAILED',
        message: `Failed to inspect ${roleLabel} path component "${cursor}": ${err.message}`,
      };
    }

    if (st.isSymbolicLink()) {
      const code = roleLabel === 'source'
        ? 'SOURCE_SYMLINK_NOT_ALLOWED'
        : (roleLabel === 'journal' ? 'INVALID_JOURNAL_PATH' : 'DESTINATION_SYMLINK_NOT_ALLOWED');
      return {
        ok: false,
        code,
        message: `${roleLabel} path component is a symlink or reparse point: ${cursor}`,
        componentPath: cursor,
      };
    }

    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return {
        ok: false,
        code: roleLabel === 'journal' ? 'INVALID_JOURNAL_PATH' : 'INVALID_PARENT_TYPE',
        message: `${roleLabel} parent component is not a directory: ${cursor}`,
        componentPath: cursor,
      };
    }
    deepestExistingStat = st;
  }

  return {
    ok: true,
    exists: missingIndex === -1,
    missingIndex,
    segments,
    root: parsed.root,
    stat: deepestExistingStat,
  };
}

function isWithinAllowedSandboxOrWorkspace(absPath) {
  return isPathWithin(absPath, SANDBOX_ROOT) || isPathWithin(absPath, WORKSPACE_ROOT);
}

async function validateJournalPathSafety(rawJournalPath, grants, lstatFn) {
  if (!isNonEmptyString(rawJournalPath) || rawJournalPath.includes('\0')) {
    return makeFailure('INVALID_JOURNAL_PATH', 'journalPath must be a non-empty valid path');
  }
  if (!path.isAbsolute(rawJournalPath)) {
    return makeFailure('INVALID_JOURNAL_PATH', 'journalPath must be an absolute path');
  }
  const compCheck = validatePathComponents(rawJournalPath);
  if (!compCheck.allowed) {
    return makeFailure('INVALID_JOURNAL_PATH', `journalPath invalid: ${compCheck.reason}`);
  }
  const journalAbs = path.resolve(rawJournalPath);
  const protectedCheck = isProtectedResource(journalAbs, 'WRITE');
  if (protectedCheck.protected) {
    return makeFailure('PROTECTED_RESOURCE', protectedCheck.reason || 'journalPath targets a protected resource');
  }
  if (!isWithinAllowedSandboxOrWorkspace(journalAbs)) {
    return makeFailure('INVALID_JOURNAL_PATH', 'journalPath is outside approved sandbox/workspace boundaries');
  }
  const parentWritePerm = checkPathPermission('WRITE', path.dirname(journalAbs), grants, { allowExistingDir: true });
  if (!parentWritePerm.allowed) {
    return makeFailure('INVALID_JOURNAL_PATH', parentWritePerm.reasonEn || parentWritePerm.reason || 'journalPath directory outside WRITE grants');
  }
  const fsCheck = await inspectExistingComponentsWithLstat(journalAbs, lstatFn, 'journal');
  if (!fsCheck.ok) {
    return makeFailure(fsCheck.code || 'INVALID_JOURNAL_PATH', fsCheck.message);
  }
  if (fsCheck.exists && (!fsCheck.stat || !fsCheck.stat.isFile() || fsCheck.stat.isSymbolicLink())) {
    return makeFailure('INVALID_JOURNAL_PATH', `Existing journalPath is not a regular file: ${journalAbs}`);
  }
  return null;
}

async function checkCaseInsensitiveSiblingCollision(destDirAbs, targetBasename, readdirFn) {
  let entries;
  try {
    entries = await readdirFn(destDirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  const lower = targetBasename.toLowerCase();
  for (const name of entries) {
    if (String(name).toLowerCase() === lower) {
      return path.join(destDirAbs, name);
    }
  }
  return null;
}

async function ensureDestinationParentDirsSafe(destParentAbs, lstatFn, mkdirFn) {
  const parsed = path.parse(destParentAbs);
  const segments = destParentAbs.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = await lstatFn(cursor);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        try {
          await mkdirFn(cursor);
        } catch (mkdirErr) {
          // Concurrent copy into the same new category folder may create this directory first.
          // Never ignore EEXIST blindly: immediately re-lstat and accept only a real directory.
          if (!mkdirErr || mkdirErr.code !== 'EEXIST') {
            throw mkdirErr;
          }
        }
        st = await lstatFn(cursor);
      } else {
        throw err;
      }
    }
    if (st.isSymbolicLink()) {
      const linkErr = new Error(`Destination parent is a symlink or junction: ${cursor}`);
      linkErr.code = 'DESTINATION_SYMLINK_NOT_ALLOWED';
      throw linkErr;
    }
    if (!st.isDirectory()) {
      const dirErr = new Error(`Destination parent is not a directory: ${cursor}`);
      dirErr.code = 'INVALID_PARENT_TYPE';
      throw dirErr;
    }
  }
}

async function streamHashFileBounded(fileAbs, chunkBytes, lstatFn, openFn) {
  const stBefore = await lstatFn(fileAbs);
  if (stBefore.isSymbolicLink()) {
    const err = new Error(`Destination became a symlink after commit: ${fileAbs}`);
    err.code = 'DESTINATION_SYMLINK_NOT_ALLOWED';
    throw err;
  }
  if (!stBefore.isFile()) {
    const err = new Error(`Destination is not a regular file: ${fileAbs}`);
    err.code = 'DESTINATION_UNEXPECTED_TYPE';
    throw err;
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const handle = await openFn(fileAbs, flags);
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile() || fstat.isSymbolicLink() || fstat.dev !== stBefore.dev || fstat.ino !== stBefore.ino) {
      const err = new Error('Destination handle identity mismatch during verification');
      err.code = 'DESTINATION_VERIFICATION_FAILED';
      throw err;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(chunkBytes);
    let offset = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, chunkBytes, offset);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return {
      sha256: hash.digest('hex'),
      size: offset,
      fstat,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function safeUnlinkTemp(tempPath, unlinkFn) {
  if (!tempPath) return { removed: true, error: null };
  try {
    await unlinkFn(tempPath);
    return { removed: true, error: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { removed: true, error: null };
    }
    return { removed: false, error: err };
  }
}

async function recordJournalLocked(journalPath, entry, journalOptions) {
  return withJournalLock(journalPath, async () => {
    try {
      const record = appendJournalRecord(journalPath, entry, journalOptions);
      return { ok: true, record, error: null };
    } catch (err) {
      return { ok: false, record: null, error: err };
    }
  }, journalOptions);
}

function mapFsErrorCode(err, fallbackCode) {
  if (!err) return fallbackCode;
  if (err.code === 'ENOSPC') return 'DISK_FULL';
  if (err.code === 'EACCES' || err.code === 'EPERM') return 'PERMISSION_DENIED';
  if (err.code === 'EEXIST') return 'DESTINATION_EXISTS';
  if (err.code === 'ENOENT') return 'SOURCE_NOT_FOUND';
  if (UNSUPPORTED_LINK_ERRNOS.has(err.code)) return 'UNSUPPORTED_ATOMIC_COMMIT';
  return fallbackCode;
}

/**
 * Isolated secure streaming COPY executor.
 * Accepts ONLY server-validated operation metadata. Never reads arbitrary client paths,
 * never moves/deletes/renames originals, and never overwrites existing destination files.
 */
async function executeSafeCopy(request, options = {}) {
  const reqFailure = validateCopyRequest(request);
  if (reqFailure) return reqFailure;

  const chunkBytes = Number.isInteger(options.chunkBytes) && options.chunkBytes >= 1024
    ? options.chunkBytes
    : DEFAULT_CHUNK_BYTES;
  const lstatFn = options.lstatFn || ((p) => fs.promises.lstat(p));
  const realpathFn = options.realpathFn || ((p) => fs.promises.realpath(p));
  const openFn = options.openFn || ((p, flags, mode) => fs.promises.open(p, flags, mode));
  const mkdirFn = options.mkdirFn || ((p) => fs.promises.mkdir(p));
  const readdirFn = options.readdirFn || ((p) => fs.promises.readdir(p));
  const linkFn = options.linkFn || ((src, dst) => fs.promises.link(src, dst));
  const unlinkFn = options.unlinkFn || ((p) => fs.promises.unlink(p));
  const journalOptions = options.journalOptions || {};
  const onChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
  const tempWriteOpenFn = options.tempWriteOpenFn || openFn;
  const tempFlushSyncFn = options.tempFlushSyncFn || ((h) => h.sync());

  const expectedSha = request.expectedSourceSha256.toLowerCase();
  const expectedSize = request.expectedSourceSize;

  // Reject traversal syntax in raw declared strings before path.resolve normalizes them away.
  for (const [field, val] of [
    ['sourceAbsolutePath', request.sourceAbsolutePath],
    ['calculatedDestinationPath', request.calculatedDestinationPath],
    ['approvedDestinationRoot', request.approvedDestinationRoot],
  ]) {
    if (!path.isAbsolute(val)) {
      return makeFailure('PATH_TRAVERSAL', `${field} must be an absolute path`);
    }
    const compCheck = validatePathComponents(val);
    if (!compCheck.allowed) {
      const code = /reserved/i.test(compCheck.reason)
        ? 'RESERVED_WINDOWS_FILENAME'
        : (/traversal|\.\./i.test(compCheck.reason) ? 'PATH_TRAVERSAL' : 'INVALID_PATH');
      return makeFailure(code, `${field}: ${compCheck.reason}`);
    }
  }

  const sourceAbs = path.resolve(request.sourceAbsolutePath);
  const destRootAbs = path.resolve(request.approvedDestinationRoot);
  const destAbs = path.resolve(request.calculatedDestinationPath);

  if (!isPathWithin(destAbs, destRootAbs) || destAbs.toLowerCase() === destRootAbs.toLowerCase()) {
    return makeFailure('PATH_TRAVERSAL', 'Calculated destination path escapes approvedDestinationRoot');
  }
  const destFilenameCheck = validateAbsoluteTargetFilename(destAbs);
  if (!destFilenameCheck.valid) {
    return makeFailure(destFilenameCheck.code, destFilenameCheck.reason);
  }

  if (!isWithinAllowedSandboxOrWorkspace(sourceAbs)) {
    return makeFailure('SOURCE_OUTSIDE_SANDBOX', 'Source path is outside sandbox/workspace root');
  }
  if (!isWithinAllowedSandboxOrWorkspace(destRootAbs) || !isWithinAllowedSandboxOrWorkspace(destAbs)) {
    return makeFailure('INVALID_DESTINATION_ROOT', 'Destination root is outside sandbox/workspace root');
  }
  const srcProtected = isProtectedResource(sourceAbs, 'READ');
  if (srcProtected.protected) {
    return makeFailure('PROTECTED_RESOURCE', srcProtected.reason || 'Source path targets a protected resource');
  }
  const dstRootProtected = isProtectedResource(destRootAbs, 'WRITE');
  const dstProtected = isProtectedResource(destAbs, 'WRITE');
  if (dstRootProtected.protected || dstProtected.protected) {
    return makeFailure('PROTECTED_RESOURCE', (dstProtected.reason || dstRootProtected.reason) || 'Destination targets a protected resource');
  }

  const readPerm = checkPathPermission('READ', sourceAbs, request.grants);
  if (!readPerm.allowed) {
    return makeFailure('MISSING_READ_PERMISSION', readPerm.reasonEn || readPerm.reason || 'Source outside READ grants');
  }
  const rootWritePerm = checkPathPermission('WRITE', destRootAbs, request.grants, { allowExistingDir: true });
  if (!rootWritePerm.allowed) {
    return makeFailure('INVALID_DESTINATION_ROOT', rootWritePerm.reasonEn || rootWritePerm.reason || 'Destination root outside WRITE grants');
  }
  const destWritePerm = checkPathPermission('WRITE', destAbs, request.grants);
  if (!destWritePerm.allowed) {
    if (destWritePerm.code === 'APPROVAL_REQUIRED_OVERWRITE') {
      return makeFailure('DESTINATION_EXISTS', `Destination file already exists: ${destAbs}`);
    }
    return makeFailure('MISSING_WRITE_PERMISSION', destWritePerm.reasonEn || destWritePerm.reason || 'Destination outside WRITE grants');
  }

  const rawJournalPath = options.journalPath !== undefined
    ? options.journalPath
    : path.join(destRootAbs, '.flowpack_copy_journal.jsonl');
  const journalSafetyError = await validateJournalPathSafety(rawJournalPath, request.grants, lstatFn);
  if (journalSafetyError) {
    return journalSafetyError;
  }
  const journalPath = path.resolve(rawJournalPath);

  // Inspect source components via lstat (no symlink following).
  const srcComp = await inspectExistingComponentsWithLstat(sourceAbs, lstatFn, 'source');
  if (!srcComp.ok) {
    return makeFailure(srcComp.code, srcComp.message, { componentPath: srcComp.componentPath || null });
  }
  if (!srcComp.exists || !srcComp.stat) {
    return makeFailure('SOURCE_NOT_FOUND', `Source file does not exist: ${sourceAbs}`);
  }
  if (!srcComp.stat.isFile()) {
    return makeFailure('SOURCE_UNEXPECTED_TYPE', `Source is not a regular file: ${sourceAbs}`);
  }
  if (srcComp.stat.size !== expectedSize) {
    return makeFailure('SOURCE_CHANGED_BEFORE_COPY', `Source size ${srcComp.stat.size} does not match expected ${expectedSize}`);
  }

  let srcReal;
  try {
    srcReal = await realpathFn(sourceAbs);
  } catch (err) {
    return makeFailure(mapFsErrorCode(err, 'SOURCE_NOT_FOUND'), `Failed to resolve source realpath: ${err.message}`);
  }
  const realReadPerm = checkPathPermission('READ', srcReal, request.grants);
  if (!realReadPerm.allowed || !isWithinAllowedSandboxOrWorkspace(srcReal) || isProtectedResource(srcReal, 'READ').protected) {
    return makeFailure('SOURCE_OUTSIDE_READ_ROOTS', 'Resolved source realpath escapes approved READ boundaries');
  }

  // Inspect destination root & existing parent components via lstat.
  const dstComp = await inspectExistingComponentsWithLstat(destAbs, lstatFn, 'destination');
  if (!dstComp.ok) {
    return makeFailure(dstComp.code, dstComp.message, { componentPath: dstComp.componentPath || null });
  }
  if (dstComp.exists) {
    return makeFailure('DESTINATION_EXISTS', `Destination file already exists: ${destAbs}`);
  }
  const destDirAbs = path.dirname(destAbs);
  const ciCollision = await checkCaseInsensitiveSiblingCollision(destDirAbs, path.basename(destAbs), readdirFn);
  if (ciCollision) {
    return makeFailure('DESTINATION_EXISTS', `Case-insensitive destination collision exists: ${ciCollision}`);
  }

  // Open source without following final-component symlinks where supported.
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let sourceHandle;
  try {
    sourceHandle = await openFn(sourceAbs, openFlags);
  } catch (err) {
    const code = err && err.code === 'ELOOP' ? 'SOURCE_SYMLINK_NOT_ALLOWED' : mapFsErrorCode(err, 'SOURCE_OPEN_FAILED');
    return makeFailure(code, `Failed to open source file safely: ${err.message}`);
  }

  let tempPath = null;
  let tempHandle = null;
  const activeKey = registerActiveCopy({
    executionId: request.executionId,
    operationId: request.operationId,
    journalPath,
    destinationPath: destAbs,
    tempPath: null,
  });

  const baseJournalMeta = {
    executionId: request.executionId,
    approvedPlanId: request.approvedPlanId,
    operationId: request.operationId,
    sourcePath: sourceAbs,
    sourceRelativePath: request.sourceRelativePath,
    destinationPath: destAbs,
    expectedSourceSha256: expectedSha,
    expectedSourceSize: expectedSize,
    expectedSize,
  };

  async function failWithJournal(primaryCode, primaryMessage, primaryExtra = {}) {
    const failureWrite = await recordJournalLocked(journalPath, {
      ...baseJournalMeta,
      tempPath,
      state: 'failed',
      errorCode: primaryCode,
      reason: primaryMessage,
    }, journalOptions);

    if (!failureWrite.ok) {
      return makeFailure(primaryCode, primaryMessage, {
        ...primaryExtra,
        state: 'recovery_required',
        journalRecorded: false,
        journalFailure: true,
        journalErrorCode: failureWrite.error?.code || 'JOURNAL_PERSISTENCE_FAILED',
        journalErrorMessage: failureWrite.error?.message || 'Failed recording failure state in journal',
      });
    }
    return makeFailure(primaryCode, primaryMessage, {
      ...primaryExtra,
      journalRecorded: true,
    });
  }

  try {
    const fstatBefore = await sourceHandle.stat();
    if (fstatBefore.isSymbolicLink() || !fstatBefore.isFile()) {
      return makeFailure('SOURCE_UNEXPECTED_TYPE', 'Opened source handle is not a regular file');
    }
    if (fstatBefore.dev !== srcComp.stat.dev || fstatBefore.ino !== srcComp.stat.ino) {
      return makeFailure('SOURCE_CHANGED_BEFORE_COPY', 'Source identity changed between lstat and open');
    }
    if (fstatBefore.size !== expectedSize) {
      return makeFailure('SOURCE_CHANGED_BEFORE_COPY', `Opened source size ${fstatBefore.size} !== expected ${expectedSize}`);
    }

    // Check existing journal integrity and persist 'intent' under journal lock BEFORE any staging/copy.
    const intentWrite = await withJournalLock(journalPath, async () => {
      try {
        const existingJournal = readJournal(journalPath, journalOptions);
        if (!existingJournal.integrityOk) {
          return {
            ok: false,
            corrupted: true,
            invalidLines: existingJournal.invalidLines,
            error: new Error(`Journal corrupted at line(s) ${existingJournal.invalidLines.join(', ')}`),
          };
        }
        const rec = appendJournalRecord(journalPath, {
          ...baseJournalMeta,
          tempPath: null,
          state: 'intent',
        }, journalOptions);
        return { ok: true, record: rec, error: null };
      } catch (err) {
        return { ok: false, corrupted: false, error: err };
      }
    }, journalOptions);

    if (!intentWrite.ok) {
      if (intentWrite.corrupted) {
        return makeFailure('JOURNAL_CORRUPTED', intentWrite.error.message, {
          state: 'recovery_required',
          invalidLines: intentWrite.invalidLines,
        });
      }
      return makeFailure(intentWrite.error?.code || 'JOURNAL_PERSISTENCE_FAILED', intentWrite.error.message);
    }

    // Create destination parent dirs safely and re-verify siblings.
    try {
      await ensureDestinationParentDirsSafe(destDirAbs, lstatFn, mkdirFn);
    } catch (err) {
      const code = err.code || mapFsErrorCode(err, 'DESTINATION_DIR_FAILED');
      return await failWithJournal(code, err.message);
    }

    const postMkdirCollision = await checkCaseInsensitiveSiblingCollision(destDirAbs, path.basename(destAbs), readdirFn);
    if (postMkdirCollision) {
      return await failWithJournal(
        'DESTINATION_EXISTS',
        `Destination collision detected before staging: ${postMkdirCollision}`,
      );
    }

    tempPath = `${destAbs}.${process.pid}.${crypto.randomUUID()}.flowpack-copy-tmp`;
    updateActiveCopyTempPath(activeKey, tempPath);

    // Journal step 2: record 'copying' state with tempPath.
    const copyingWrite = await recordJournalLocked(journalPath, {
      ...baseJournalMeta,
      tempPath,
      state: 'copying',
    }, journalOptions);
    if (!copyingWrite.ok) {
      return makeFailure('JOURNAL_PERSISTENCE_FAILED', copyingWrite.error.message, {
        state: 'recovery_required',
      });
    }

    const tempFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
    try {
      tempHandle = await tempWriteOpenFn(tempPath, tempFlags, 0o600);
    } catch (err) {
      const code = mapFsErrorCode(err, 'TEMP_OPEN_FAILED');
      return await failWithJournal(code, `Failed to open staging temp file: ${err.message}`);
    }

    // Bounded-memory streaming copy loop.
    const sourceHasher = crypto.createHash('sha256');
    const chunkBuf = Buffer.allocUnsafe(chunkBytes);
    let totalRead = 0;
    let totalWritten = 0;
    let chunkIndex = 0;

    while (true) {
      let readRes;
      try {
        readRes = await sourceHandle.read(chunkBuf, 0, chunkBytes, totalRead);
      } catch (err) {
        const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
        return await failWithJournal('STREAM_READ_FAILED', `Stream read interrupted: ${err.message}`, {
          tempCleaned: cleanup.removed,
          tempCleanupError: cleanup.error ? cleanup.error.message : null,
        });
      }

      if (readRes.bytesRead === 0) break;

      const slice = chunkBuf.subarray(0, readRes.bytesRead);
      sourceHasher.update(slice);
      totalRead += readRes.bytesRead;

      if (totalRead > expectedSize) {
        const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
        return await failWithJournal('SOURCE_CHANGED_DURING_COPY', 'Source grew past expectedSize during streaming', {
          tempCleaned: cleanup.removed,
          tempCleanupError: cleanup.error ? cleanup.error.message : null,
        });
      }

      let chunkOffset = 0;
      while (chunkOffset < readRes.bytesRead) {
        try {
          const writeRes = await tempHandle.write(slice, chunkOffset, readRes.bytesRead - chunkOffset, totalWritten);
          chunkOffset += writeRes.bytesWritten;
          totalWritten += writeRes.bytesWritten;
        } catch (err) {
          const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
          const code = mapFsErrorCode(err, 'TEMP_WRITE_FAILED');
          return await failWithJournal(code, `Failed writing temporary file: ${err.message}`, {
            tempCleaned: cleanup.removed,
            tempCleanupError: cleanup.error ? cleanup.error.message : null,
          });
        }
      }

      chunkIndex += 1;
      if (onChunk) {
        await onChunk({ chunkIndex, bytesRead: totalRead, sourceAbs, tempPath, destAbs });
      }
    }

    // Post-stream source handle & path identity checks (mutation during copy).
    const fstatAfter = await sourceHandle.stat();
    let lstatAfter = null;
    try {
      lstatAfter = await lstatFn(sourceAbs);
    } catch {
      lstatAfter = null;
    }

    if (
      !lstatAfter
      || lstatAfter.isSymbolicLink()
      || lstatAfter.dev !== fstatBefore.dev
      || lstatAfter.ino !== fstatBefore.ino
      || fstatAfter.size !== fstatBefore.size
      || fstatAfter.mtimeMs !== fstatBefore.mtimeMs
      || totalRead !== expectedSize
    ) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('SOURCE_CHANGED_DURING_COPY', 'Source mutated or disappeared during streaming copy', {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    const actualSourceSha = sourceHasher.digest('hex');
    if (actualSourceSha !== expectedSha) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('SOURCE_HASH_MISMATCH', `Source SHA-256 ${actualSourceSha} != expected ${expectedSha}`, {
        actualSourceSha256: actualSourceSha,
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    // Flush temporary file contents before verification and close handles.
    try {
      await tempFlushSyncFn(tempHandle);
    } catch (err) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      const code = mapFsErrorCode(err, 'TEMP_FLUSH_FAILED');
      return await failWithJournal(code, `Failed flushing temp file: ${err.message}`, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    await tempHandle.close().catch(() => {});
    tempHandle = null;
    await sourceHandle.close().catch(() => {});
    sourceHandle = null;

    // Re-read temporary file to verify written bytes & digest before atomic commit.
    let tempVerified;
    try {
      tempVerified = await streamHashFileBounded(tempPath, chunkBytes, lstatFn, openFn);
    } catch (err) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal(err.code || 'TEMP_VERIFICATION_FAILED', err.message, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }
    if (tempVerified.sha256 !== expectedSha || tempVerified.size !== expectedSize) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('TEMP_HASH_MISMATCH', 'Temp file digest/size mismatch after flush', {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    // Re-check destination collision & destination parent symlinks right before 'verified' journal & commit.
    const preCommitDstCheck = await inspectExistingComponentsWithLstat(destAbs, lstatFn, 'destination');
    if (!preCommitDstCheck.ok) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal(preCommitDstCheck.code, preCommitDstCheck.message, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }
    if (preCommitDstCheck.exists) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('DESTINATION_EXISTS', `Destination created during copy: ${destAbs}`, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }
    const preCommitCi = await checkCaseInsensitiveSiblingCollision(destDirAbs, path.basename(destAbs), readdirFn);
    if (preCommitCi) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('DESTINATION_EXISTS', `Case-insensitive destination created during copy: ${preCommitCi}`, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    // Journal step 3: persist 'verified' before linking destination.
    const verifiedWrite = await recordJournalLocked(journalPath, {
      ...baseJournalMeta,
      tempPath,
      tempSha256: tempVerified.sha256,
      state: 'verified',
    }, journalOptions);
    if (!verifiedWrite.ok) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      return await failWithJournal('JOURNAL_PERSISTENCE_FAILED', verifiedWrite.error.message, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    // Atomic non-overwriting publication: fs.promises.link fails closed on EEXIST and never falls back to rename.
    try {
      await linkFn(tempPath, destAbs);
    } catch (err) {
      const cleanup = await safeUnlinkTemp(tempPath, unlinkFn);
      const code = mapFsErrorCode(err, 'ATOMIC_COMMIT_FAILED');
      return await failWithJournal(code, `Atomic non-overwriting link failed: ${err.message}`, {
        tempCleaned: cleanup.removed,
        tempCleanupError: cleanup.error ? cleanup.error.message : null,
      });
    }

    // Remove staging temp path after link succeeds.
    const tempCleanup = await safeUnlinkTemp(tempPath, unlinkFn);
    if (!tempCleanup.removed) {
      let destVerifiedOk = false;
      try {
        const dstChk = await streamHashFileBounded(destAbs, chunkBytes, lstatFn, openFn);
        destVerifiedOk = dstChk.sha256 === expectedSha && dstChk.size === expectedSize;
      } catch {
        destVerifiedOk = false;
      }
      const recWrite = await recordJournalLocked(journalPath, {
        ...baseJournalMeta,
        tempPath,
        state: 'recovery_required',
        errorCode: 'TEMP_CLEANUP_FAILED',
        committedViaLink: true,
        tempCleanupOutstanding: true,
        reconciliationRequired: true,
        destinationVerified: destVerifiedOk,
        reason: `Destination linked but temp cleanup failed: ${tempCleanup.error.message}`,
      }, journalOptions);
      return makeFailure('TEMP_CLEANUP_FAILED', `Destination committed but temp cleanup failed: ${tempCleanup.error.message}`, {
        state: 'recovery_required',
        tempPath,
        destinationPath: destAbs,
        destinationVerified: destVerifiedOk,
        tempCleanupOutstanding: true,
        journalRecorded: recWrite.ok,
        journalFailure: !recWrite.ok,
        journalErrorCode: recWrite.ok ? null : (recWrite.error?.code || 'JOURNAL_PERSISTENCE_FAILED'),
        journalErrorMessage: recWrite.ok ? null : recWrite.error?.message,
      });
    }

    // Final verification directly against the committed destination path.
    let destVerified;
    try {
      destVerified = await streamHashFileBounded(destAbs, chunkBytes, lstatFn, openFn);
    } catch (err) {
      const recWrite = await recordJournalLocked(journalPath, {
        ...baseJournalMeta,
        tempPath: null,
        state: 'recovery_required',
        errorCode: err.code || 'DESTINATION_VERIFICATION_FAILED',
        reconciliationRequired: true,
        reason: err.message,
      }, journalOptions);
      return makeFailure(err.code || 'DESTINATION_VERIFICATION_FAILED', err.message, {
        state: 'recovery_required',
        journalRecorded: recWrite.ok,
        journalFailure: !recWrite.ok,
      });
    }

    if (destVerified.sha256 !== expectedSha || destVerified.size !== expectedSize) {
      const recWrite = await recordJournalLocked(journalPath, {
        ...baseJournalMeta,
        tempPath: null,
        state: 'recovery_required',
        errorCode: 'DESTINATION_HASH_MISMATCH',
        reconciliationRequired: true,
        reason: 'Committed destination failed final SHA-256 verification',
      }, journalOptions);
      return makeFailure('DESTINATION_HASH_MISMATCH', 'Committed destination failed final SHA-256 verification', {
        state: 'recovery_required',
        journalRecorded: recWrite.ok,
        journalFailure: !recWrite.ok,
      });
    }

    // Journal step 4: persist final 'committed' metadata.
    const commitWrite = await recordJournalLocked(journalPath, {
      ...baseJournalMeta,
      destinationSha256: destVerified.sha256,
      destinationSize: destVerified.size,
      tempPath: null,
      state: 'committed',
    }, journalOptions);
    if (!commitWrite.ok) {
      return makeFailure('JOURNAL_PERSISTENCE_FAILED', commitWrite.error.message, {
        state: 'recovery_required',
        destinationVerified: true,
        destinationPath: destAbs,
        journalRecorded: false,
        journalFailure: true,
        journalErrorCode: commitWrite.error?.code || 'JOURNAL_PERSISTENCE_FAILED',
        journalErrorMessage: commitWrite.error?.message || commitWrite.error?.message,
      });
    }

    return {
      ok: true,
      verified: true,
      state: 'committed',
      code: 'OK',
      executionId: request.executionId,
      approvedPlanId: request.approvedPlanId,
      operationId: request.operationId,
      sourceRelativePath: request.sourceRelativePath,
      sourceAbsolutePath: sourceAbs,
      calculatedDestinationPath: destAbs,
      destinationSha256: destVerified.sha256,
      bytesCopied: destVerified.size,
      chunkBytes,
      journalPath,
    };
  } finally {
    unregisterActiveCopy(activeKey);
    if (tempHandle) {
      await tempHandle.close().catch(() => {});
    }
    if (sourceHandle) {
      await sourceHandle.close().catch(() => {});
    }
  }
}

module.exports = {
  DEFAULT_CHUNK_BYTES,
  UNSUPPORTED_LINK_ERRNOS,
  validateCopyRequest,
  validateJournalPathSafety,
  executeSafeCopy,
};
