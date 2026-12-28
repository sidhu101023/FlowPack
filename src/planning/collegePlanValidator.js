const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  SANDBOX_ROOT,
  WORKSPACE_ROOT,
  PROTECTED_OUTSIDE_DIR,
  isPathWithin,
  resolveDeclaredPath,
  resolveRealPath,
  isProtectedResource,
  validatePathComponents,
  checkPathPermission,
  checkExplicitActionPermission
} = require('../sandboxGuard');
const { LIMITS, classifyOperation } = require('../riskPolicy');
const {
  VALID_CATEGORIES,
  ALLOWED_OPERATION_TYPES,
  RECOMMENDED_ROOT_FOLDER
} = require('./collegeSubmissionPlanner');

const VALID_COPY_CATEGORIES = new Set(VALID_CATEGORIES.filter((cat) => cat !== 'Unorganized'));

function canonicalizeValue(value, pathLabel = 'root') {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Unsupported non-finite number at ${pathLabel}.`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    throw new Error(`Unsupported ${kind} value in canonical fingerprint input at ${pathLabel}.`);
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => canonicalizeValue(item, `${pathLabel}[${idx}]`));
  }
  if (kind === 'object') {
    if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) {
      throw new Error(`Unsupported exotic object at ${pathLabel}.`);
    }
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      sorted[key] = canonicalizeValue(value[key], `${pathLabel}.${key}`);
    }
    return sorted;
  }
  throw new Error(`Unsupported type "${kind}" at ${pathLabel}.`);
}

function canonicalJsonStringify(value) {
  return JSON.stringify(canonicalizeValue(value));
}

function normalizeSetArray(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((item) => String(item)))].sort();
}

function cleanVirtualRoot(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function hasSymlinkComponentInExistingPrefix(targetAbs) {
  const realSandbox = resolveRealPath(SANDBOX_ROOT);
  const realWorkspace = resolveRealPath(WORKSPACE_ROOT);
  const baseRoot = isPathWithin(targetAbs, realWorkspace)
    ? realWorkspace
    : (isPathWithin(targetAbs, realSandbox) ? realSandbox : path.parse(targetAbs).root);
  const relative = path.relative(baseRoot, targetAbs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;

  let cursor = baseRoot;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) break;
    try {
      const lst = fs.lstatSync(cursor);
      if (lst.isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function validateOutputRoot(rawOutputRoot, grants = {}) {
  const writeRoots = Array.isArray(grants?.WRITE) ? grants.WRITE : (grants?.writePaths || []);
  if (typeof rawOutputRoot !== 'string' || !rawOutputRoot.trim() || rawOutputRoot.includes('\0')) {
    if (writeRoots.length === 0) {
      return { valid: false, code: 'MISSING_WRITE_PERMISSION', resolvedRoot: '', reason: 'No approved WRITE root permission is configured for this workflow.' };
    }
    return { valid: false, code: 'INVALID_OUTPUT_ROOT', resolvedRoot: '', reason: 'Output destination root is missing or empty.' };
  }
  const normalized = cleanVirtualRoot(rawOutputRoot);
  if (/(^|[\\/])\.\.([\\/]|$)/.test(normalized)) {
    return { valid: false, code: 'OUTPUT_ROOT_TRAVERSAL', resolvedRoot: normalized, reason: 'Output root cannot contain directory traversal components.' };
  }
  if (normalized.startsWith('\\\\') || normalized.startsWith('//')) {
    return { valid: false, code: 'OUTPUT_ROOT_NETWORK_PATH', resolvedRoot: normalized, reason: 'Output root cannot reference a network/UNC path.' };
  }
  if (path.isAbsolute(rawOutputRoot.trim()) || /^[a-z]:/i.test(normalized) || normalized.startsWith('/')) {
    return { valid: false, code: 'OUTPUT_ROOT_ABSOLUTE_UNALLOWED', resolvedRoot: normalized, reason: 'Output root must be a workspace-relative sandbox path, not an arbitrary absolute path.' };
  }
  const compCheck = validatePathComponents(normalized);
  if (!compCheck.allowed) {
    return { valid: false, code: 'INVALID_OUTPUT_ROOT_COMPONENT', resolvedRoot: normalized, reason: compCheck.reason || 'Output root contains invalid path characters.' };
  }

  const declaredAbs = resolveDeclaredPath(normalized);
  if (!declaredAbs) {
    return { valid: false, code: 'INVALID_OUTPUT_ROOT', resolvedRoot: normalized, reason: 'Output root could not be resolved.' };
  }
  if (hasSymlinkComponentInExistingPrefix(declaredAbs)) {
    return { valid: false, code: 'OUTPUT_ROOT_SYMLINK_BLOCKED', resolvedRoot: normalized, reason: 'Output root resolves through a symbolic link or junction, which is blocked.' };
  }

  const realRoot = resolveRealPath(declaredAbs);
  const realSandbox = resolveRealPath(SANDBOX_ROOT);
  const realWorkspace = resolveRealPath(WORKSPACE_ROOT);
  const realProtected = resolveRealPath(PROTECTED_OUTSIDE_DIR);
  if ((!isPathWithin(realRoot, realSandbox) && !isPathWithin(realRoot, realWorkspace)) || isPathWithin(realRoot, realProtected) || isProtectedResource(realRoot, 'WRITE').protected) {
    return { valid: false, code: 'OUTPUT_ROOT_OUTSIDE_WORKSPACE', resolvedRoot: normalized, reason: 'Output root escapes the permitted workspace or targets a protected resource.' };
  }

  const writeCheck = checkPathPermission('WRITE', normalized, grants, { allowExistingDir: true });
  if (!writeCheck.allowed) {
    return { valid: false, code: 'MISSING_WRITE_PERMISSION', resolvedRoot: normalized, reason: writeCheck.reasonEn || 'Output root is outside approved WRITE grants.' };
  }

  return { valid: true, code: null, resolvedRoot: normalized, realRoot, reason: null };
}

function existingFilenameCaseInsensitive(dirAbsolute, targetFilename) {
  if (!dirAbsolute || !fs.existsSync(dirAbsolute)) return null;
  try {
    const stat = fs.statSync(dirAbsolute);
    if (!stat.isDirectory()) return null;
    const entries = fs.readdirSync(dirAbsolute, { withFileTypes: true });
    const targetLower = targetFilename.toLowerCase();
    const match = entries.find((entry) => entry.name.toLowerCase() === targetLower);
    return match ? match.name : null;
  } catch {
    return null;
  }
}

function validateFileNameSafety(filename) {
  if (!filename || typeof filename !== 'string' || filename === '.' || filename === '..') {
    return { valid: false, code: 'INVALID_FILENAME', reason: 'Destination filename is empty or invalid.' };
  }
  if (/[\\/]/.test(filename) || /(^|[\\/])\.\.([\\/]|$)/.test(filename) || /^[a-z]:/i.test(filename)) {
    return { valid: false, code: 'PATH_TRAVERSAL', reason: 'Destination filename contains disallowed path separators or traversal.' };
  }
  const components = validatePathComponents(filename);
  if (!components.allowed) {
    const code = /reserved Windows filename/i.test(components.reason || '') ? 'RESERVED_WINDOWS_FILENAME' : 'INVALID_FILENAME';
    return { valid: false, code, reason: components.reason || 'Destination filename is invalid.' };
  }
  return { valid: true, code: null, reason: null };
}

function extractTrustedSourceMetadata(file) {
  const relPath = typeof file?.relativePath === 'string' && file.relativePath.trim()
    ? file.relativePath.replace(/\\/g, '/').trim()
    : String(file?.path || file?.name || '').replace(/\\/g, '/').trim();
  return {
    sourceRelativePath: relPath,
    sourcePath: file?.path || relPath,
    sha256: typeof file?.sha256 === 'string' ? file.sha256 : null,
    size: Number.isFinite(file?.size) ? file.size : null,
    modifiedAt: file?.modifiedAt || null,
    modifiedMs: Number.isFinite(file?.modifiedMs) ? file.modifiedMs : null,
    hashStatus: file?.hashStatus || (file?.changedDuringHash ? 'changed_during_hash' : (file?.sha256 ? 'hashed' : 'missing')),
    changedDuringHash: Boolean(file?.changedDuringHash),
    classificationStatus: {
      detectedSubject: file?.detectedSubject || 'Unknown / Needs Review',
      documentType: file?.documentType || 'other',
      confidence: typeof file?.confidence === 'number' ? file.confidence : 0,
      analysisStatus: file?.analysisStatus || 'metadata_only',
      contentAnalyzed: Boolean(file?.contentAnalyzed && !file?.skippedContentAnalysis),
      skippedContentAnalysis: Boolean(file?.skippedContentAnalysis),
      needsReview: Boolean(file?.needsReview),
      empty: Boolean(file?.empty || file?.size === 0),
      corrupted: Boolean(file?.corrupted),
      disappeared: Boolean(file?.disappeared),
      isExactDuplicate: Boolean(file?.isExactDuplicate),
      duplicateGroupId: file?.duplicateGroupId || null
    }
  };
}

function validateCollegeOrganizationPlan({ plan, contextSnapshot, grants = {}, outputRoot = null, planId = null } = {}) {
  if (!contextSnapshot || typeof contextSnapshot !== 'object') {
    throw new Error('Context snapshot is required for Milestone 3B plan validation.');
  }

  const snapshotFiles = Array.isArray(contextSnapshot.files) ? contextSnapshot.files : [];
  const rawOperations = Array.isArray(plan?.operations) ? plan.operations : [];
  const candidateOutputRoot = outputRoot !== null && outputRoot !== undefined
    ? outputRoot
    : (grants?.WRITE?.[0] || '');
  const resolvedOutputRoot = cleanVirtualRoot(candidateOutputRoot);
  const validatedPlanId = planId || plan?.planId || `plan-${crypto.randomUUID().slice(0, 12)}`;

  const validationErrors = [];
  const blockingConditions = [];
  const collisions = [];
  const riskReasons = [];
  const blockedOperations = [];

  // Part C (Milestone 3C): Always validate outputRoot independently of COPY count
  const outputRootValidation = validateOutputRoot(candidateOutputRoot, grants);
  if (!outputRootValidation.valid) {
    validationErrors.push({
      code: outputRootValidation.code,
      outputRoot: resolvedOutputRoot,
      message: outputRootValidation.reason
    });
    blockingConditions.push({
      code: outputRootValidation.code,
      outputRoot: resolvedOutputRoot,
      message: outputRootValidation.reason
    });
  }

  const fileByKey = new Map();
  const trustedMetaByKey = new Map();
  for (const file of snapshotFiles) {
    const meta = extractTrustedSourceMetadata(file);
    fileByKey.set(meta.sourceRelativePath, file);
    trustedMetaByKey.set(meta.sourceRelativePath, meta);
  }

  const scanIncomplete = Boolean(contextSnapshot.scanIncomplete || contextSnapshot.scanTruncated || contextSnapshot.truncated);
  const hashingComplete = contextSnapshot.hashingComplete !== false;
  const duplicateAnalysisComplete = contextSnapshot.duplicateAnalysisComplete !== false && !scanIncomplete && hashingComplete;
  const contentAnalysisLimited = Boolean(contextSnapshot.contentAnalysisLimited);

  if (scanIncomplete) {
    blockingConditions.push({
      code: 'SCAN_INCOMPLETE',
      message: `Workspace scan is incomplete (${contextSnapshot.scanCompletionReason || 'INCOMPLETE'}). Rescan required before approval.`
    });
  }
  if (!hashingComplete) {
    blockingConditions.push({
      code: 'HASHING_INCOMPLETE',
      message: `Full-file SHA-256 hashing is incomplete for ${(contextSnapshot.hashingIncompleteFiles || []).length} file(s).`
    });
  }
  if (!duplicateAnalysisComplete) {
    blockingConditions.push({
      code: 'DUPLICATE_ANALYSIS_INCOMPLETE',
      message: contextSnapshot.duplicateAnalysisWarning || 'Duplicate detection coverage is incomplete.'
    });
  }

  const copyPermissionCheck = checkExplicitActionPermission('copy', grants);
  const readPermissionPolicy = checkExplicitActionPermission('read', grants);
  const deleteRequired = false;
  const moveRequired = false;
  const writeRoots = Array.isArray(grants?.WRITE) ? grants.WRITE : (grants?.writePaths || []);
  const readRoots = Array.isArray(grants?.READ) ? grants.READ : (grants?.readPaths || []);

  const readPermissionBlocked = [];
  const writePermissionBlocked = outputRootValidation.valid ? [] : [{ outputRoot: resolvedOutputRoot, reason: outputRootValidation.reason }];
  let copyPermissionMissing = false;

  const seenOpIds = new Set();
  const seenSources = new Set();
  const normalizedOps = [];

  for (let i = 0; i < rawOperations.length; i += 1) {
    const raw = rawOperations[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      validationErrors.push({ code: 'MALFORMED_OPERATION', index: i, message: `Operation at index ${i} is not an object.` });
      continue;
    }

    const opId = typeof raw.operationId === 'string' && raw.operationId.trim() ? raw.operationId.trim() : `op-invalid-${i}`;
    if (seenOpIds.has(opId)) {
      validationErrors.push({ code: 'DUPLICATE_OPERATION_ID', operationId: opId, message: `Duplicate operationId "${opId}".` });
    }
    seenOpIds.add(opId);

    const rawSource = typeof raw.sourceRelativePath === 'string' ? raw.sourceRelativePath.replace(/\\/g, '/').trim() : '';
    if (!rawSource || /(^|[\\/])\.\.([\\/]|$)/.test(rawSource) || path.isAbsolute(rawSource) || /^[a-z]:/i.test(rawSource) || rawSource.startsWith('\\') || rawSource.startsWith('/')) {
      validationErrors.push({ code: 'PATH_TRAVERSAL', operationId: opId, sourceRelativePath: rawSource, message: `Invalid or unsafe sourceRelativePath "${rawSource}".` });
      blockedOperations.push({ operationId: opId, sourceRelativePath: rawSource, reason: 'Unsafe or traversal source path rejected.' });
      continue;
    }

    const snapshotFile = fileByKey.get(rawSource);
    const trustedMeta = trustedMetaByKey.get(rawSource);
    if (!snapshotFile || !trustedMeta) {
      validationErrors.push({ code: 'UNKNOWN_SOURCE_FILE', operationId: opId, sourceRelativePath: rawSource, message: `Unknown source file "${rawSource}" not present in scanned context.` });
      blockedOperations.push({ operationId: opId, sourceRelativePath: rawSource, reason: 'Source file does not exist in scanned context.' });
      continue;
    }

    if (seenSources.has(rawSource)) {
      validationErrors.push({ code: 'DUPLICATE_SOURCE_OPERATION', operationId: opId, sourceRelativePath: rawSource, message: `Duplicate operation proposed for "${rawSource}".` });
      continue;
    }
    seenSources.add(rawSource);

    const rawType = raw.operationType;
    if (typeof rawType !== 'string' || !ALLOWED_OPERATION_TYPES.has(rawType)) {
      validationErrors.push({ code: 'UNSUPPORTED_OPERATION_TYPE', operationId: opId, sourceRelativePath: rawSource, operationType: rawType, message: `Unsupported operationType "${String(rawType)}".` });
    }

    const destCategory = raw.suggestedDestinationCategory || raw.suggestedCategory;
    if (typeof destCategory !== 'string' || !VALID_CATEGORIES.includes(destCategory) || /[\\/:]/.test(destCategory)) {
      validationErrors.push({ code: 'INVALID_CATEGORY', operationId: opId, sourceRelativePath: rawSource, category: destCategory, message: `Unsupported or invalid destination category "${String(destCategory)}".` });
    } else if (rawType === 'COPY' && !VALID_COPY_CATEGORIES.has(destCategory)) {
      validationErrors.push({ code: 'INVALID_COPY_CATEGORY', operationId: opId, sourceRelativePath: rawSource, category: destCategory, message: `Category "${destCategory}" cannot be used for COPY operations.` });
    }

    const conf = raw.confidence;
    if (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0 || conf > 1) {
      validationErrors.push({ code: 'INVALID_CONFIDENCE', operationId: opId, sourceRelativePath: rawSource, message: `Invalid confidence value "${String(conf)}".` });
    }

    normalizedOps.push({ raw, opId, rawSource, snapshotFile, trustedMeta });
  }

  // Account for every scanned file missing from operations -> NOT_PROPOSED
  for (const snapshotFile of snapshotFiles) {
    const meta = extractTrustedSourceMetadata(snapshotFile);
    if (!seenSources.has(meta.sourceRelativePath)) {
      validationErrors.push({
        code: 'MISSING_FILE_COVERAGE',
        sourceRelativePath: meta.sourceRelativePath,
        message: `Scanned file "${meta.sourceRelativePath}" was not included in proposed operations (marked NOT_PROPOSED).`
      });
      normalizedOps.push({
        raw: {
          operationId: `not-proposed-${normalizedOps.length + 1}`,
          sourceRelativePath: meta.sourceRelativePath,
          suggestedCategory: 'Needs_Review',
          suggestedDestinationCategory: 'Needs_Review',
          operationType: 'NOT_PROPOSED',
          confidence: meta.classificationStatus.confidence,
          reasoning: 'File was not included in AI-proposed operations.',
          warnings: ['File omitted from AI operations (NOT_PROPOSED).'],
          requiresUserReview: true
        },
        opId: `not-proposed-${normalizedOps.length + 1}`,
        rawSource: meta.sourceRelativePath,
        snapshotFile,
        trustedMeta: meta,
        isNotProposed: true
      });
    }
  }

  const destinationTargets = new Map();
  const validatedOperations = [];

  for (const item of normalizedOps) {
    const { raw, opId, rawSource, trustedMeta, isNotProposed } = item;
    let opType = isNotProposed ? 'NOT_PROPOSED' : (ALLOWED_OPERATION_TYPES.has(raw.operationType) ? raw.operationType : 'REVIEW');
    const suggestedCategory = VALID_CATEGORIES.includes(raw.suggestedCategory) ? raw.suggestedCategory : 'Needs_Review';
    const destCategory = VALID_CATEGORIES.includes(raw.suggestedDestinationCategory) ? raw.suggestedDestinationCategory : suggestedCategory;
    let requiresUserReview = Boolean(raw.requiresUserReview);
    const opWarnings = Array.isArray(raw.warnings) ? raw.warnings.filter((w) => typeof w === 'string') : [];
    const opBlockers = [];

    const basename = path.posix.basename(rawSource);
    const filenameCheck = validateFileNameSafety(basename);
    let calculatedDestinationPath = null;
    let destinationRelativePath = null;
    let permissionResult = { allowed: true, readAllowed: true, writeAllowed: true, copyAllowed: true, reason: null };

    if (!filenameCheck.valid) {
      validationErrors.push({ code: filenameCheck.code, operationId: opId, sourceRelativePath: rawSource, message: filenameCheck.reason });
      opBlockers.push({ code: filenameCheck.code, message: filenameCheck.reason });
      if (opType === 'COPY') opType = 'REVIEW';
      requiresUserReview = true;
      opWarnings.push(filenameCheck.reason);
    } else if (opType === 'COPY') {
      if (!outputRootValidation.valid) {
        permissionResult = {
          allowed: false,
          readAllowed: true,
          writeAllowed: false,
          copyAllowed: copyPermissionCheck.allowed,
          reason: outputRootValidation.reason
        };
        opBlockers.push({ code: outputRootValidation.code, message: outputRootValidation.reason });
        blockedOperations.push({ operationId: opId, sourceRelativePath: rawSource, reason: outputRootValidation.reason });
      } else if (!VALID_COPY_CATEGORIES.has(destCategory)) {
        opBlockers.push({ code: 'INVALID_CATEGORY', message: `Category "${destCategory}" is invalid for COPY.` });
        opType = 'REVIEW';
        requiresUserReview = true;
      } else {
        destinationRelativePath = `${RECOMMENDED_ROOT_FOLDER}/${destCategory}/${basename}`;
        calculatedDestinationPath = `${resolvedOutputRoot}/${destCategory}/${basename}`;

        const destResolved = resolveDeclaredPath(calculatedDestinationPath);
        const destReal = destResolved && resolveRealPath(destResolved);
        const symlinkBlocked = destResolved && hasSymlinkComponentInExistingPrefix(destResolved);
        const readCheck = readPermissionPolicy.allowed
          ? checkPathPermission('READ', trustedMeta.sourcePath, grants)
          : { allowed: false, reasonEn: readPermissionPolicy.reason };
        const writeDirVirtual = `${resolvedOutputRoot}/${destCategory}`;
        const writeDirCheck = checkPathPermission('WRITE', writeDirVirtual, grants, { allowExistingDir: true });
        const writeFileCheck = checkPathPermission('RENAME', calculatedDestinationPath, grants, { allowExistingDir: true, actionPermission: 'copy' });

        const copyOk = copyPermissionCheck.allowed;
        const readOk = readCheck.allowed;
        const writeOk = !symlinkBlocked && writeDirCheck.allowed && (writeFileCheck.allowed || writeFileCheck.requiresApproval);

        permissionResult = {
          allowed: Boolean(copyOk && readOk && writeOk),
          readAllowed: Boolean(readOk),
          writeAllowed: Boolean(writeOk),
          copyAllowed: Boolean(copyOk),
          reason: symlinkBlocked
            ? 'Destination path traverses a symlink or junction.'
            : !copyOk
              ? (copyPermissionCheck.reason || 'Workflow lacks approved copy permission.')
              : !readOk
                ? (readCheck.reasonEn || 'Source path is outside approved READ grants.')
                : !writeOk
                  ? (writeDirCheck.reasonEn || writeFileCheck.reasonEn || 'Destination path is outside approved WRITE grants.')
                  : null
        };

        if (!copyOk) copyPermissionMissing = true;
        if (!readOk) readPermissionBlocked.push({ operationId: opId, sourceRelativePath: rawSource, reason: permissionResult.reason });
        if (!writeOk) writePermissionBlocked.push({ operationId: opId, destinationPath: calculatedDestinationPath, reason: permissionResult.reason });

        if (!permissionResult.allowed) {
          blockingConditions.push({
            code: symlinkBlocked ? 'DESTINATION_SYMLINK_BLOCKED' : !copyOk ? 'MISSING_COPY_PERMISSION' : !readOk ? 'MISSING_READ_PERMISSION' : 'MISSING_WRITE_PERMISSION',
            operationId: opId,
            sourceRelativePath: rawSource,
            message: permissionResult.reason
          });
          blockedOperations.push({ operationId: opId, sourceRelativePath: rawSource, calculatedDestinationPath, reason: permissionResult.reason });
          opBlockers.push({ code: 'PERMISSION_DENIED', message: permissionResult.reason });
        }

        if (destResolved && destReal && !symlinkBlocked) {
          const destParentReal = path.dirname(destReal);
          const existingSameCase = fs.existsSync(destReal) && fs.statSync(destReal).isFile();
          const existingCaseMatch = existingFilenameCaseInsensitive(destParentReal, basename);
          if (existingSameCase || existingCaseMatch) {
            const existingName = existingCaseMatch || basename;
            const collisionReason = existingName !== basename
              ? `Existing destination file matches case-insensitively ("${existingName}") at ${writeDirVirtual}; will not overwrite or auto-rename.`
              : `Destination file already exists at ${calculatedDestinationPath}; will not overwrite or auto-rename.`;
            collisions.push({
              type: 'EXISTING_DESTINATION_COLLISION',
              destinationPath: calculatedDestinationPath,
              existingFilename: existingName,
              sources: [rawSource],
              reason: collisionReason
            });
            opBlockers.push({ code: 'EXISTING_DESTINATION_COLLISION', message: collisionReason });
            opWarnings.push(collisionReason);
            requiresUserReview = true;
          }
        }
      }
    }

    const cls = trustedMeta.classificationStatus;
    const enforcedRiskReasons = [];
    if (cls.empty) enforcedRiskReasons.push('Empty (0-byte) file requires review.');
    if (cls.corrupted) enforcedRiskReasons.push('Corrupted document requires review.');
    if (trustedMeta.changedDuringHash || (trustedMeta.size > 0 && trustedMeta.hashStatus !== 'hashed')) {
      enforcedRiskReasons.push('File lacks a verified full-file SHA-256 hash.');
    }
    if (cls.isExactDuplicate) enforcedRiskReasons.push(`Part of duplicate group ${cls.duplicateGroupId}; requires explicit handling.`);
    if (cls.analysisStatus === 'unsupported') enforcedRiskReasons.push('Unsupported file format requires review.');
    if (cls.needsReview || cls.skippedContentAnalysis) {
      enforcedRiskReasons.push(cls.skippedContentAnalysis ? 'Content analysis skipped due to limit; metadata-only classification requires review.' : 'Ambiguous or low-confidence classification requires review.');
    }

    if (enforcedRiskReasons.length > 0) {
      requiresUserReview = true;
      for (const reason of enforcedRiskReasons) {
        if (!opWarnings.includes(reason)) opWarnings.push(reason);
        riskReasons.push({ operationId: opId, sourceRelativePath: rawSource, reason });
      }
      if (raw.downgradedFromCopy) {
        opBlockers.push({
          code: cls.empty ? 'RISKY_COPY_EMPTY_FILE' : cls.corrupted ? 'RISKY_COPY_CORRUPTED_FILE' : 'DOWNGRADED_RISKY_COPY',
          message: `AI attempted unsafe COPY on "${rawSource}" which was downgraded to REVIEW: ${enforcedRiskReasons[0]}`
        });
      }
      if (opType === 'COPY') {
        opBlockers.push({
          code: cls.empty
            ? 'RISKY_COPY_EMPTY_FILE'
            : cls.corrupted
              ? 'RISKY_COPY_CORRUPTED_FILE'
              : cls.isExactDuplicate
                ? 'RISKY_COPY_DUPLICATE'
                : 'RISKY_COPY_REQUIRES_REVIEW',
          message: `Cannot auto-COPY "${rawSource}": ${enforcedRiskReasons[0]}`
        });
        opType = 'REVIEW';
      }
    }

    const opEntry = {
      operationId: opId,
      disposition: opType,
      operationType: opType,
      sourceRelativePath: rawSource,
      sourceMetadata: trustedMeta,
      suggestedCategory,
      suggestedDestinationCategory: destCategory,
      destinationRelativePath,
      calculatedDestinationPath,
      confidence: typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) ? Number(raw.confidence.toFixed(2)) : trustedMeta.classificationStatus.confidence,
      reasoning: typeof raw.reasoning === 'string' && raw.reasoning.trim() ? raw.reasoning.trim().slice(0, 400) : '',
      warnings: [...new Set(opWarnings)],
      requiresUserReview,
      permissionResult,
      blockers: opBlockers,
      riskLevel: opBlockers.length || enforcedRiskReasons.length ? 'high' : (opType === 'COPY' ? 'medium' : 'low')
    };

    if (opType === 'COPY' && calculatedDestinationPath) {
      const destKey = calculatedDestinationPath.toLowerCase();
      if (!destinationTargets.has(destKey)) destinationTargets.set(destKey, []);
      destinationTargets.get(destKey).push(opEntry);
    }

    validatedOperations.push(opEntry);
  }

  for (const [destKey, entries] of destinationTargets.entries()) {
    if (entries.length < 2) continue;
    const distinctCasedPaths = [...new Set(entries.map((entry) => entry.calculatedDestinationPath))];
    const isCaseInsensitiveCollision = distinctCasedPaths.length > 1;
    const type = isCaseInsensitiveCollision ? 'CASE_INSENSITIVE_COLLISION' : 'SOURCE_TO_SOURCE_COLLISION';
    const sources = entries.map((entry) => entry.sourceRelativePath);
    const reason = isCaseInsensitiveCollision
      ? `Case-insensitive destination collision on Windows (${distinctCasedPaths.join(' vs ')}): sources [${sources.join(', ')}] would collide; marked for REVIEW without auto-renaming.`
      : `Multiple source files [${sources.join(', ')}] target the same destination ${entries[0].calculatedDestinationPath}; marked for REVIEW without auto-renaming.`;

    collisions.push({ type, destinationKey: destKey, destinationPaths: distinctCasedPaths, sources, reason });
    for (const entry of entries) {
      entry.operationType = 'REVIEW';
      entry.disposition = 'REVIEW';
      entry.requiresUserReview = true;
      entry.riskLevel = 'high';
      entry.blockers.push({ code: type, message: reason });
      if (!entry.warnings.includes(reason)) entry.warnings.push(reason);
    }
  }

  for (const entry of validatedOperations) {
    if (entry.blockers.some((b) => ['EXISTING_DESTINATION_COLLISION', 'SOURCE_TO_SOURCE_COLLISION', 'CASE_INSENSITIVE_COLLISION'].includes(b.code))) {
      if (entry.operationType === 'COPY') {
        entry.operationType = 'REVIEW';
        entry.disposition = 'REVIEW';
      }
      entry.requiresUserReview = true;
    }
    for (const b of entry.blockers) {
      if (!blockingConditions.some((existing) => existing.code === b.code && existing.operationId === entry.operationId)) {
        blockingConditions.push({ code: b.code, operationId: entry.operationId, sourceRelativePath: entry.sourceRelativePath, message: b.message });
      }
    }
  }

  const copyBatchArgs = {
    operations: validatedOperations
      .filter((op) => op.operationType === 'COPY' && op.calculatedDestinationPath)
      .map((op) => ({ source: op.sourceMetadata.sourcePath, destination: op.calculatedDestinationPath }))
  };
  const batchRisk = copyBatchArgs.operations.length > 0
    ? classifyOperation('organize_files', copyBatchArgs)
    : { allowed: true, risk: 'low', requiresApproval: false, operationCount: 0, count: 0, totalBytes: 0 };
  if (!batchRisk.allowed) {
    blockingConditions.push({ code: batchRisk.code || 'BATCH_RISK_LIMIT', message: batchRisk.message });
  }
  if (copyBatchArgs.operations.length > LIMITS.maxBatchOperations) {
    blockingConditions.push({ code: 'OPERATION_LIMIT', message: `Copy count exceeds maxBatchOperations (${LIMITS.maxBatchOperations}).` });
  }

  const copyOps = validatedOperations.filter((op) => op.operationType === 'COPY');
  const reviewOps = validatedOperations.filter((op) => op.operationType === 'REVIEW' || op.requiresUserReview);
  const skipOps = validatedOperations.filter((op) => op.operationType === 'SKIP');
  const notProposedOps = validatedOperations.filter((op) => op.operationType === 'NOT_PROPOSED');
  const incompleteAnalysisCount = snapshotFiles.filter(
    (file) => !file.contentAnalyzed || file.skippedContentAnalysis || file.empty || file.corrupted || file.disappeared || file.changedDuringHash || (file.size > 0 && !file.sha256)
  ).length;

  const counts = {
    totalScannedFiles: snapshotFiles.length,
    proposedOperations: validatedOperations.length,
    copyCount: copyOps.length,
    reviewCount: reviewOps.length,
    skippedCount: skipOps.length,
    notProposedCount: notProposedOps.length,
    incompleteAnalysisCount,
    collisionCount: collisions.length,
    blockingCount: blockingConditions.length
  };

  const permissionValidation = {
    valid: outputRootValidation.valid && !copyPermissionMissing && readPermissionBlocked.length === 0 && writePermissionBlocked.length === 0,
    outputRootValid: outputRootValidation.valid,
    copyGranted: copyPermissionCheck.allowed,
    readGranted: readPermissionPolicy.allowed && readPermissionBlocked.length === 0,
    writeGranted: outputRootValidation.valid && writeRoots.length > 0 && writePermissionBlocked.length === 0,
    readRootsCount: readRoots.length,
    writeRootsCount: writeRoots.length,
    deleteRequired,
    moveRequired,
    readBlocked: readPermissionBlocked,
    writeBlocked: writePermissionBlocked
  };

  const riskValidation = {
    batchRisk: batchRisk.risk,
    affectedCount: batchRisk.count || copyOps.length,
    totalBytes: batchRisk.totalBytes || 0,
    highRiskReasonsCount: riskReasons.length,
    reasons: riskReasons.slice(0, 100)
  };

  const valid = validationErrors.length === 0 && permissionValidation.valid && !scanIncomplete && hashingComplete && duplicateAnalysisComplete;
  const canApprove = valid && blockingConditions.length === 0 && collisions.length === 0;

  return {
    planId: validatedPlanId,
    outputRoot: resolvedOutputRoot,
    outputRootValidation,
    valid,
    canApprove,
    completeness: {
      scanComplete: !scanIncomplete,
      scanIncomplete,
      scanCompletionReason: contextSnapshot.scanCompletionReason || (scanIncomplete ? 'SCAN_ERROR' : 'COMPLETE'),
      hashingComplete,
      duplicateAnalysisComplete,
      contentAnalysisLimited
    },
    counts,
    operations: validatedOperations,
    collisions,
    permissionValidation,
    riskValidation,
    validationErrors,
    blockingConditions,
    blockedOperations
  };
}

function normalizeGrantsForFingerprint(grants = {}) {
  return {
    READ: normalizeSetArray(grants?.READ || grants?.readPaths),
    WRITE: normalizeSetArray(grants?.WRITE || grants?.writePaths),
    ALLOWED_DELETE_PREFIXES: normalizeSetArray(grants?.ALLOWED_DELETE_PREFIXES || grants?.deletePaths),
    requireApprovalForOverwrite: grants?.requireApprovalForOverwrite !== false,
    requireApprovalForDelete: grants?.requireApprovalForDelete !== false,
    actionPermissions: grants?.actionPermissions || null
  };
}

// Proposed-Plan Integrity Fingerprint (binds context, scope, completeness, permissions, and every operation)
function computePlanFingerprint({ executionId = null, workflowId = null, validatedPlan, contextSnapshot, grants } = {}) {
  const canonicalPayload = {
    purpose: 'flowpack.proposed_plan.v2',
    executionId: executionId || null,
    workflowId: workflowId || null,
    planId: validatedPlan?.planId || null,
    outputRoot: validatedPlan?.outputRoot || null,
    contextVersion: contextSnapshot?.contextVersion ?? 1,
    completeness: {
      scanComplete: Boolean(validatedPlan?.completeness?.scanComplete ?? !contextSnapshot?.scanIncomplete),
      hashingComplete: Boolean(validatedPlan?.completeness?.hashingComplete ?? (contextSnapshot?.hashingComplete !== false)),
      duplicateAnalysisComplete: Boolean(validatedPlan?.completeness?.duplicateAnalysisComplete ?? (contextSnapshot?.duplicateAnalysisComplete !== false)),
      contentAnalysisLimited: Boolean(validatedPlan?.completeness?.contentAnalysisLimited ?? contextSnapshot?.contentAnalysisLimited)
    },
    validationState: {
      valid: Boolean(validatedPlan?.valid),
      canApprove: Boolean(validatedPlan?.canApprove),
      blockingConditions: validatedPlan?.blockingConditions || [],
      permissionValid: Boolean(validatedPlan?.permissionValidation?.valid)
    },
    snapshotFiles: (contextSnapshot?.files || []).map((f) => ({
      path: f.path || null,
      relativePath: f.relativePath || null,
      sha256: f.sha256 || null,
      size: Number.isFinite(f.size) ? f.size : null,
      modifiedMs: Number.isFinite(f.modifiedMs) ? f.modifiedMs : null,
      hashStatus: f.hashStatus || null
    })),
    grants: normalizeGrantsForFingerprint(grants),
    operations: (validatedPlan?.operations || []).map((op) => ({
      operationId: op.operationId,
      disposition: op.disposition || op.operationType,
      operationType: op.operationType,
      sourceRelativePath: op.sourceRelativePath,
      suggestedCategory: op.suggestedCategory || null,
      suggestedDestinationCategory: op.suggestedDestinationCategory || null,
      calculatedDestinationPath: op.calculatedDestinationPath || null,
      confidence: Number.isFinite(op.confidence) ? op.confidence : 0,
      reasoning: op.reasoning || '',
      warnings: Array.isArray(op.warnings) ? op.warnings : [],
      requiresUserReview: Boolean(op.requiresUserReview),
      riskLevel: op.riskLevel || null,
      permissionResult: op.permissionResult || null,
      sha256: op.sourceMetadata?.sha256 || null,
      size: Number.isFinite(op.sourceMetadata?.size) ? op.sourceMetadata.size : null,
      modifiedMs: Number.isFinite(op.sourceMetadata?.modifiedMs) ? op.sourceMetadata.modifiedMs : null,
      hashStatus: op.sourceMetadata?.hashStatus || null
    }))
  };
  return crypto.createHash('sha256').update(canonicalJsonStringify(canonicalPayload)).digest('hex');
}

// Separate Approval Authorization Integrity Fingerprint (binds issued approval record directly)
function computeApprovalFingerprint({
  approvalId = null,
  approvedPlanId = null,
  planFingerprint = null,
  executionId = null,
  workflowId = null,
  approvedOperations = [],
  grants = {}
} = {}) {
  const canonicalPayload = {
    purpose: 'flowpack.plan_approval.v2',
    approvalId,
    approvedPlanId,
    planFingerprint,
    executionId,
    workflowId,
    grants: normalizeGrantsForFingerprint(grants),
    approvedOperations: (approvedOperations || []).map((op) => ({
      operationId: op.operationId,
      disposition: op.disposition || op.operationType,
      operationType: op.operationType,
      sourceRelativePath: op.sourceRelativePath,
      suggestedDestinationCategory: op.suggestedDestinationCategory || null,
      calculatedDestinationPath: op.calculatedDestinationPath || null,
      requiresUserReview: Boolean(op.requiresUserReview),
      riskLevel: op.riskLevel || null,
      permissionResult: op.permissionResult || null,
      sha256: op.sha256 ?? op.sourceMetadata?.sha256 ?? null,
      size: Number.isFinite(op.size) ? op.size : (Number.isFinite(op.sourceMetadata?.size) ? op.sourceMetadata.size : null),
      modifiedMs: Number.isFinite(op.modifiedMs) ? op.modifiedMs : (Number.isFinite(op.sourceMetadata?.modifiedMs) ? op.sourceMetadata.modifiedMs : null),
      hashStatus: op.hashStatus ?? op.sourceMetadata?.hashStatus ?? null
    }))
  };
  return crypto.createHash('sha256').update(canonicalJsonStringify(canonicalPayload)).digest('hex');
}

function buildApprovedOperationSnapshot(validatedOperations = []) {
  return validatedOperations.map((op) => ({
    operationId: op.operationId,
    disposition: op.disposition || op.operationType,
    operationType: op.operationType,
    sourceRelativePath: op.sourceRelativePath,
    suggestedDestinationCategory: op.suggestedDestinationCategory,
    calculatedDestinationPath: op.calculatedDestinationPath || null,
    sha256: op.sourceMetadata?.sha256 || null,
    size: op.sourceMetadata?.size ?? null,
    modifiedMs: op.sourceMetadata?.modifiedMs ?? null,
    hashStatus: op.sourceMetadata?.hashStatus || null,
    requiresUserReview: Boolean(op.requiresUserReview),
    riskLevel: op.riskLevel || 'low',
    permissionResult: {
      allowed: Boolean(op.permissionResult?.allowed),
      readAllowed: Boolean(op.permissionResult?.readAllowed),
      writeAllowed: Boolean(op.permissionResult?.writeAllowed),
      copyAllowed: Boolean(op.permissionResult?.copyAllowed)
    }
  }));
}

function verifyApprovedOperationsMatch(approvedOperations, revalidatedOperations) {
  if (!Array.isArray(approvedOperations) || !Array.isArray(revalidatedOperations)) {
    return { matches: false, reason: 'Approved operations or revalidated operations missing.' };
  }
  if (approvedOperations.length !== revalidatedOperations.length) {
    return {
      matches: false,
      reason: `Approved operation count (${approvedOperations.length}) does not match freshly revalidated operations (${revalidatedOperations.length}).`
    };
  }
  for (let i = 0; i < revalidatedOperations.length; i += 1) {
    const stored = approvedOperations[i];
    const live = revalidatedOperations[i];
    if (!stored || !live) {
      return { matches: false, reason: `Missing operation entry at index ${i}.` };
    }
    const comparisons = [
      ['operationId', stored.operationId, live.operationId],
      ['operationType', stored.operationType, live.operationType],
      ['disposition', stored.disposition || stored.operationType, live.disposition || live.operationType],
      ['sourceRelativePath', stored.sourceRelativePath, live.sourceRelativePath],
      ['suggestedDestinationCategory', stored.suggestedDestinationCategory, live.suggestedDestinationCategory],
      ['calculatedDestinationPath', stored.calculatedDestinationPath || null, live.calculatedDestinationPath || null],
      ['sha256', stored.sha256 ?? null, live.sourceMetadata?.sha256 ?? null],
      ['size', stored.size ?? null, live.sourceMetadata?.size ?? null],
      ['modifiedMs', stored.modifiedMs ?? null, live.sourceMetadata?.modifiedMs ?? null],
      ['hashStatus', stored.hashStatus ?? null, live.sourceMetadata?.hashStatus ?? null],
      ['requiresUserReview', Boolean(stored.requiresUserReview), Boolean(live.requiresUserReview)],
      ['riskLevel', stored.riskLevel || null, live.riskLevel || null],
      ['permissionAllowed', Boolean(stored.permissionResult?.allowed), Boolean(live.permissionResult?.allowed)],
      ['permissionRead', Boolean(stored.permissionResult?.readAllowed), Boolean(live.permissionResult?.readAllowed)],
      ['permissionWrite', Boolean(stored.permissionResult?.writeAllowed), Boolean(live.permissionResult?.writeAllowed)],
      ['permissionCopy', Boolean(stored.permissionResult?.copyAllowed), Boolean(live.permissionResult?.copyAllowed)]
    ];
    for (const [field, a, b] of comparisons) {
      if (a !== b) {
        return {
          matches: false,
          reason: `Approved operation "${live.operationId}" drifted on field "${field}" (${String(a)} vs ${String(b)}).`
        };
      }
    }
  }
  return { matches: true, reason: null };
}

module.exports = {
  VALID_COPY_CATEGORIES,
  canonicalizeValue,
  canonicalJsonStringify,
  validateOutputRoot,
  validateFileNameSafety,
  extractTrustedSourceMetadata,
  validateCollegeOrganizationPlan,
  computePlanFingerprint,
  computeApprovalFingerprint,
  buildApprovedOperationSnapshot,
  verifyApprovedOperationsMatch
};
