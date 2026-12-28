const path = require('path');
const { scanWorkspace, fingerprintFile, virtualPath } = require('./workspaceScanner');
const { classifyFile, semanticGroups, semanticGroupsFor } = require('./fileClassifier');
const { mapExpectedFolders } = require('./folderMapper');
const { analyzeDocuments } = require('./documentAnalyzer');
const { resolveDeclaredPath, checkPathPermission } = require('../sandboxGuard');

function normalizeExpected(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => typeof value === 'string' ? value : value?.name).filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim().slice(0, 80)))].slice(0, 40);
}

function expectedFolders(task) {
  const workflow = task.workflowDefinition || task.taskContext?.workflowDefinition || {};
  const explicit = [workflow.expectedFolders, workflow.expectedStructure?.folders, workflow.outputFolders, task.taskContext?.expectedFolders].find(Array.isArray);
  if (explicit) return normalizeExpected(explicit);
  const instruction = String(task.instruction || '').toLowerCase();
  const results = [];
  if (/file type|extension|pdfs?\b/.test(instruction)) {
    if (/pdf/.test(instruction)) results.push('PDF');
    if (/docx|word document|word files?/.test(instruction)) results.push('DOCX');
    if (/spreadsheet|excel|xlsx/.test(instruction)) results.push('Excel');
  }
  for (const [label, terms] of Object.entries(semanticGroups)) if (label !== 'Word' && label !== 'Spreadsheet' && label !== 'PDF' && terms.some((term) => instruction.includes(term))) results.push(label);
  return normalizeExpected(results);
}

function duplicateNames(files) {
  const groups = new Map();
  for (const file of files) { const key = file.name.toLocaleLowerCase(); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(file.path); }
  return [...groups.entries()].filter(([, paths]) => paths.length > 1).map(([name, paths]) => ({ name, paths }));
}

function extractSha256(file) {
  if (typeof file?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(file.sha256)) return file.sha256.toLowerCase();
  if (typeof file?.fingerprint === 'string' && file.fingerprint.startsWith('sha256:')) {
    const digest = file.fingerprint.slice(7);
    if (/^[a-f0-9]{64}$/i.test(digest)) return digest.toLowerCase();
  }
  return null;
}

function detectExactDuplicates(files, options = {}) {
  const scanComplete = options.scanComplete !== false;
  const hashingComplete = options.hashingComplete !== false;
  const byContent = new Map();
  for (const file of files || []) {
    if (file.disappeared || file.changedDuringHash || !Number.isFinite(file.size) || file.size <= 0) continue;
    const hash = extractSha256(file);
    if (!hash) continue;
    const key = `${hash}:${file.size}`;
    if (!byContent.has(key)) byContent.set(key, { sha256: hash, size: file.size, entries: [] });
    byContent.get(key).entries.push(file);
  }
  const groups = [];
  let seq = 0;
  for (const group of byContent.values()) {
    if (group.entries.length < 2) continue;
    seq += 1;
    groups.push({
      groupId: `dup-${seq}-${group.sha256.slice(0, 12)}`,
      sha256: group.sha256,
      fileSize: group.size,
      size: group.size,
      count: group.entries.length,
      paths: group.entries.map((entry) => entry.path),
      files: group.entries.map((entry) => ({ path: entry.path, name: entry.name, size: entry.size })),
      recommendedHandling: 'review',
      scanComplete,
      hashingComplete,
      incompleteScan: !scanComplete,
      incompleteHashing: !hashingComplete
    });
  }
  return groups;
}

function buildSubjectDistribution(files) {
  const distribution = {};
  for (const file of files || []) {
    const subject = file.detectedSubject || 'Unknown / Needs Review';
    distribution[subject] = (distribution[subject] || 0) + 1;
  }
  return distribution;
}

function appendUniqueWarning(warnings, warning, bypassCap = false) {
  if (!warning) return;
  const exists = warnings.some((item) => item.code === warning.code && item.path === warning.path);
  if (!exists && (bypassCap || warnings.length < 100)) warnings.push(warning);
}

function classifySnapshot(snapshot) {
  const scanIncomplete = Boolean(snapshot.scanIncomplete || snapshot.scanTruncated || snapshot.truncated);
  const scanComplete = !scanIncomplete;
  snapshot.scanIncomplete = scanIncomplete;
  snapshot.scanTruncated = Boolean(snapshot.scanTruncated || snapshot.truncated);
  snapshot.scanComplete = scanComplete;
  snapshot.scanWarnings = Array.isArray(snapshot.scanWarnings) ? snapshot.scanWarnings : [];
  snapshot.scanCompletionReason = snapshot.scanCompletionReason || (scanIncomplete ? 'SCAN_ERROR' : 'COMPLETE');

  snapshot.files = snapshot.files.map((file) => {
    if (file.contentAnalyzed) return file;
    const classified = classifyFile(file, { ancestorNames: file.path.split(/[\\/]/).slice(-4, -1) });
    if (file.skippedContentAnalysis) {
      return {
        ...classified,
        needsReview: true,
        skippedContentAnalysis: true,
        contentSkipReason: file.contentSkipReason || 'CONTENT_ANALYSIS_LIMIT',
        warnings: [...new Set([...(classified.warnings || []), ...(file.warnings || [])])]
      };
    }
    return classified;
  });

  const hashingIncompleteFiles = Array.isArray(snapshot.hashingIncompleteFiles)
    ? snapshot.hashingIncompleteFiles.map((item) => ({ ...item }))
    : [];
  const hashingWarnings = Array.isArray(snapshot.hashingWarnings)
    ? snapshot.hashingWarnings.map((item) => ({ ...item }))
    : [];

  for (const file of snapshot.files) {
    const missingHash = file.disappeared || (Number.isFinite(file.size) && file.size > 0 && (!extractSha256(file) || file.changedDuringHash));
    if (!missingHash) continue;
    const code = file.disappeared
      ? 'FILE_DISAPPEARED_DURING_HASH'
      : file.changedDuringHash
        ? 'FILE_CHANGED_DURING_HASH'
        : (file.hashStatus === 'hash_failed' ? 'HASH_READ_FAILED' : 'MISSING_SHA256');
    const reason = file.disappeared
      ? 'File disappeared before hashing/analysis completed.'
      : file.changedDuringHash
        ? 'File changed while streaming SHA-256.'
        : 'Full-file SHA-256 hash unavailable for discovered file.';
    if (!hashingIncompleteFiles.some((item) => item.path === file.path)) {
      hashingIncompleteFiles.push({ path: file.path, name: file.name, size: file.size ?? null, code, reason });
    }
    if (!hashingWarnings.some((item) => item.path === file.path && item.code === code)) {
      hashingWarnings.push({ path: file.path, code, message: reason });
    }
  }

  const hashingComplete = hashingIncompleteFiles.length === 0;
  snapshot.hashingIncompleteFiles = hashingIncompleteFiles;
  snapshot.hashingWarnings = hashingWarnings;
  snapshot.hashingComplete = hashingComplete;

  const duplicateAnalysisComplete = Boolean(scanComplete && hashingComplete);
  snapshot.exactDuplicates = detectExactDuplicates(snapshot.files, { scanComplete, hashingComplete });
  snapshot.duplicateAnalysisComplete = duplicateAnalysisComplete;
  if (!scanComplete && !hashingComplete) {
    snapshot.duplicateAnalysisWarning = `Workspace discovery (${snapshot.scanCompletionReason}) and file hashing (${hashingIncompleteFiles.length} file(s)) were incomplete; detected duplicate groups omit unvisited or unhashed files.`;
  } else if (!scanComplete) {
    snapshot.duplicateAnalysisWarning = `Workspace discovery was incomplete (${snapshot.scanCompletionReason}); only discovered files were hashed and additional duplicates may exist in unvisited folders.`;
  } else if (!hashingComplete) {
    snapshot.duplicateAnalysisWarning = `Full-file SHA-256 hashing failed or was invalidated for ${hashingIncompleteFiles.length} file(s); duplicate detection could not verify those file(s).`;
  } else {
    snapshot.duplicateAnalysisWarning = null;
  }

  const dupByPath = new Map();
  for (const group of snapshot.exactDuplicates) {
    for (const filePath of group.paths) {
      dupByPath.set(filePath, group);
    }
  }
  snapshot.files = snapshot.files.map((file) => {
    const group = dupByPath.get(file.path);
    return group
      ? { ...file, isExactDuplicate: true, duplicateGroupId: group.groupId, duplicatePaths: group.paths }
      : { ...file, isExactDuplicate: false, duplicateGroupId: null, duplicatePaths: [] };
  });

  snapshot.folders = snapshot.folders.map((folder) => ({ ...folder, semanticLabels: semanticGroupsFor(folder.path).map((item) => item.group) }));
  snapshot.subjectDistribution = buildSubjectDistribution(snapshot.files);
  snapshot.duplicateFilenames = duplicateNames(snapshot.files);

  const disappearedWarnings = snapshot.warnings.filter((warning) => warning.code === 'FILE_DISAPPEARED').length;
  const analyzedCount = snapshot.files.filter((file) => file.analysisStatus === 'analyzed').length;
  const contentFilesAnalyzed = Number.isFinite(snapshot.contentFilesAnalyzed) ? snapshot.contentFilesAnalyzed : analyzedCount;
  const contentFilesSkipped = Number.isFinite(snapshot.contentFilesSkipped) ? snapshot.contentFilesSkipped : 0;
  const contentAnalysisLimited = Boolean(snapshot.contentAnalysisLimited || contentFilesSkipped > 0);
  const contentAnalysisComplete = snapshot.contentAnalysisComplete === undefined ? !contentAnalysisLimited : Boolean(snapshot.contentAnalysisComplete);

  snapshot.contentFilesAnalyzed = contentFilesAnalyzed;
  snapshot.contentFilesSkipped = contentFilesSkipped;
  snapshot.contentAnalysisLimited = contentAnalysisLimited;
  snapshot.contentAnalysisComplete = contentAnalysisComplete;
  snapshot.contentSkippedFiles = Array.isArray(snapshot.contentSkippedFiles) ? snapshot.contentSkippedFiles : [];

  snapshot.counts = {
    ...snapshot.counts,
    folders: snapshot.folders.length,
    files: snapshot.files.length,
    totalScannedFiles: snapshot.files.length,
    supportedFiles: snapshot.files.filter((file) => file.format === 'supported').length,
    unsupportedFiles: snapshot.files.filter((file) => file.format !== 'supported').length,
    analyzedFiles: analyzedCount,
    contentFilesAnalyzed,
    contentFilesSkipped,
    emptyFiles: snapshot.files.filter((file) => file.empty === true || file.size === 0).length,
    corruptedFiles: snapshot.files.filter((file) => file.corrupted === true).length,
    disappearedFiles: Math.max(disappearedWarnings, snapshot.files.filter((file) => file.disappeared === true).length),
    hashingIncompleteFiles: hashingIncompleteFiles.length,
    exactDuplicateGroups: snapshot.exactDuplicates.length,
    ambiguousFiles: snapshot.files.filter((file) => file.needsReview === true).length
  };

  if (snapshot.duplicateFilenames.length) {
    appendUniqueWarning(snapshot.warnings, { code: 'DUPLICATE_FILENAMES', count: snapshot.duplicateFilenames.length, message: 'Several files share a filename; their full paths are shown in the snapshot.' });
  }
  if (snapshot.exactDuplicates.length) {
    appendUniqueWarning(snapshot.warnings, { code: 'EXACT_DUPLICATES_FOUND', count: snapshot.exactDuplicates.length, incompleteScan: scanIncomplete, incompleteHashing: !hashingComplete, message: duplicateAnalysisComplete ? 'Exact duplicate files with identical SHA-256 content hashes were detected; review before acting.' : 'Exact duplicates were detected among hashed files, but duplicate coverage is incomplete.' });
  }
  if (snapshot.duplicateAnalysisWarning) {
    appendUniqueWarning(snapshot.scanWarnings, { code: 'DUPLICATE_ANALYSIS_INCOMPLETE', message: snapshot.duplicateAnalysisWarning }, true);
    appendUniqueWarning(snapshot.warnings, { code: 'DUPLICATE_ANALYSIS_INCOMPLETE', message: snapshot.duplicateAnalysisWarning }, true);
  }
  return snapshot;
}

function validateMappings(mappings, snapshot, grants) {
  const knownFolders = new Set(snapshot.folders.map((folder) => folder.path));
  const valid = [], blocked = [];
  for (const mapping of mappings) {
    const sourceAllowed = knownFolders.has(mapping.sourcePath) && checkPathPermission('READ', mapping.sourcePath, grants).allowed;
    const destinationAllowed = checkPathPermission('WRITE', mapping.destinationPath, grants, { allowExistingDir: true });
    if (!sourceAllowed || !destinationAllowed.allowed) blocked.push({ ...mapping, reason: !sourceAllowed ? 'Source was not discovered under the installed READ grant.' : destinationAllowed.reasonEn || 'Destination is outside the installed WRITE grant.' });
    else valid.push(mapping);
  }
  return { valid, blocked };
}

function summarizeFile(file) {
  return {
    path: file.path,
    name: file.name,
    extension: file.extension,
    size: file.size,
    sha256: file.sha256 || null,
    documentType: file.documentType,
    detectedSubject: file.detectedSubject,
    semanticLabels: file.semanticLabels,
    confidence: file.confidence,
    evidence: file.evidence || [],
    warnings: file.warnings || [],
    needsReview: Boolean(file.needsReview),
    analysisStatus: file.analysisStatus || 'metadata_only',
    skippedContentAnalysis: Boolean(file.skippedContentAnalysis),
    contentSkipReason: file.contentSkipReason || null,
    isExactDuplicate: Boolean(file.isExactDuplicate),
    duplicateGroupId: file.duplicateGroupId || null
  };
}

function sliceSection(items, limit) {
  const shown = items.slice(0, limit);
  return {
    items: shown,
    meta: {
      truncated: items.length > limit,
      totalCount: items.length,
      shownCount: shown.length,
      limit
    }
  };
}

function buildSummary(snapshot, plan) {
  const files = snapshot.files || [];
  const supported = sliceSection(files.filter((file) => file.format === 'supported').map(summarizeFile), 200);
  const analyzed = sliceSection(files.filter((file) => file.analysisStatus === 'analyzed').map(summarizeFile), 200);
  const unexpected = sliceSection(plan.unexpected || [], 200);
  const empty = sliceSection(files.filter((file) => file.empty === true || file.size === 0).map(summarizeFile), 100);
  const corrupted = sliceSection(files.filter((file) => file.corrupted === true).map(summarizeFile), 100);
  const unsupported = sliceSection(files.filter((file) => file.format !== 'supported').map(summarizeFile), 100);
  const reviewRequired = sliceSection(files.filter((file) => file.needsReview === true).map(summarizeFile), 100);
  const exactDuplicates = sliceSection(snapshot.exactDuplicates || [], 100);
  const warningSlice = sliceSection(snapshot.warnings || [], 100);
  const contentSkipped = sliceSection(snapshot.contentSkippedFiles || [], 100);

  const sectionTruncation = {
    supportedFiles: supported.meta,
    analyzedFiles: analyzed.meta,
    unexpected: unexpected.meta,
    emptyFiles: empty.meta,
    corruptedFiles: corrupted.meta,
    unsupportedFiles: unsupported.meta,
    reviewRequiredFiles: reviewRequired.meta,
    exactDuplicates: exactDuplicates.meta,
    warnings: warningSlice.meta
  };
  const summaryTruncated = Object.values(sectionTruncation).some((meta) => meta.truncated);

  return {
    workspace: snapshot.workspace,
    scannedAt: snapshot.scannedAt,
    counts: snapshot.counts,
    scanComplete: Boolean(snapshot.scanComplete),
    scanIncomplete: Boolean(snapshot.scanIncomplete),
    scanTruncated: Boolean(snapshot.scanTruncated),
    scanWarnings: snapshot.scanWarnings || [],
    scanCompletionReason: snapshot.scanCompletionReason || 'COMPLETE',
    duplicateAnalysisComplete: snapshot.duplicateAnalysisComplete !== false,
    duplicateAnalysisWarning: snapshot.duplicateAnalysisWarning || null,
    hashingComplete: snapshot.hashingComplete !== false,
    hashingIncompleteFiles: (snapshot.hashingIncompleteFiles || []).slice(0, 100),
    hashingWarnings: (snapshot.hashingWarnings || []).slice(0, 100),
    contentAnalysisComplete: snapshot.contentAnalysisComplete !== false,
    contentAnalysisLimited: Boolean(snapshot.contentAnalysisLimited),
    contentAnalysisLimit: snapshot.contentAnalysisLimit ?? 100,
    contentFilesAnalyzed: snapshot.contentFilesAnalyzed ?? analyzed.meta.totalCount,
    contentFilesSkipped: snapshot.contentFilesSkipped ?? 0,
    contentSkippedFiles: contentSkipped.items,
    summaryTruncated,
    sectionTruncation,
    subjectDistribution: snapshot.subjectDistribution || {},
    topLevelFolders: snapshot.folders.filter((folder) => folder.depth === 1).slice(0, 100).map((folder) => ({ path: folder.path, name: folder.name })),
    emptyFolders: snapshot.emptyFolders.slice(0, 100),
    supportedFiles: supported.items,
    analyzedFiles: analyzed.items,
    emptyFiles: empty.items,
    corruptedFiles: corrupted.items,
    unsupportedFiles: unsupported.items,
    reviewRequiredFiles: reviewRequired.items,
    exactDuplicates: exactDuplicates.items,
    duplicateFilenames: snapshot.duplicateFilenames.slice(0, 100),
    mappings: (plan.mappings || []).slice(0, 40),
    missing: (plan.missing || []).slice(0, 40),
    unexpected: unexpected.items,
    ambiguous: (plan.ambiguous || []).slice(0, 40),
    warnings: warningSlice.items,
    truncated: Boolean(snapshot.scanTruncated || summaryTruncated)
  };
}

function finalizeSnapshot(snapshot, task, expected, version) {
  classifySnapshot(snapshot);
  const rawPlan = mapExpectedFolders({ expectedFolders: expected, folders: snapshot.folders, files: snapshot.files, outputTarget: task.taskContext?.outputTarget || task.targetPath || '' });
  const validated = validateMappings(rawPlan.mappings, snapshot, task.grants);
  snapshot.adaptivePlan = { ...rawPlan, mappings: validated.valid, blockedMappings: validated.blocked, expectedFolders: expected };
  snapshot.contextVersion = version;
  snapshot.fingerprintIndex = Object.fromEntries(snapshot.files.map((file) => [file.path, file.fingerprint]));
  snapshot.summary = buildSummary(snapshot, snapshot.adaptivePlan);
  return snapshot;
}

async function buildContextSnapshot(task, options = {}) {
  const roots = options.roots || task.grants?.READ || [];
  let snapshot = await scanWorkspace({ roots, grants: task.grants, limits: options.limits });
  snapshot = classifySnapshot(snapshot);
  const documentAnalysis = await analyzeDocuments(snapshot, task, options.documentLimits);
  snapshot.documentAnalysis = documentAnalysis.analyzed;
  const expected = options.expectedFolders || expectedFolders(task);
  return finalizeSnapshot(snapshot, task, expected, 1 + Number(task.contextSnapshot?.contextVersion || 0));
}

async function detectInputChanges(task, pathValues) {
  const snapshot = task.contextSnapshot;
  if (!snapshot?.fingerprintIndex) return [];
  const changes = [];
  for (const inputPath of pathValues.filter(Boolean)) {
    const absolute = resolveDeclaredPath(inputPath);
    const canonical = absolute && path.resolve(absolute).toLowerCase();
    const priorEntry = Object.entries(snapshot.fingerprintIndex).find(([knownPath]) => {
      const knownAbsolute = resolveDeclaredPath(knownPath);
      return knownAbsolute && path.resolve(knownAbsolute).toLowerCase() === canonical;
    });
    const prior = priorEntry?.[1];
    if (!prior) continue;
    const allowed = checkPathPermission('READ', inputPath, task.grants);
    if (!absolute || !allowed.allowed) { changes.push({ path: inputPath, reason: 'permission_changed' }); continue; }
    const current = await fingerprintFile(absolute);
    if (!current) changes.push({ path: inputPath, reason: 'missing' });
    else if (current.fingerprint !== prior) changes.push({ path: inputPath, reason: 'modified', currentFingerprint: current.fingerprint });
  }
  return changes;
}

async function refreshChangedContext(task, changedPaths) {
  const parentRoots = [...new Set(changedPaths.map((value) => {
    const absolute = resolveDeclaredPath(value);
    return absolute ? virtualPath(path.dirname(absolute)) : null;
  }).filter(Boolean))];
  const previous = task.contextSnapshot;
  const refreshed = await scanWorkspace({ roots: parentRoots.length ? parentRoots : task.grants.READ, grants: task.grants });
  classifySnapshot(refreshed);
  const refreshedDocuments = await analyzeDocuments(refreshed, task);
  refreshed.documentAnalysis = refreshedDocuments.analyzed;
  const roots = parentRoots.length ? parentRoots : task.grants.READ;
  function affected(value) { return roots.some((root) => value === root || value.startsWith(root.replace(/\\/g, '/') + '/')); }
  const scanTruncated = Boolean(previous.scanTruncated || refreshed.scanTruncated || previous.truncated || refreshed.truncated);
  const scanIncomplete = Boolean(previous.scanIncomplete || refreshed.scanIncomplete || scanTruncated);
  const scanWarnings = [...(previous.scanWarnings || []).filter((warning) => !warning.path || !affected(warning.path)), ...(refreshed.scanWarnings || [])];
  const hashingIncompleteFiles = [...(previous.hashingIncompleteFiles || []).filter((item) => !item.path || !affected(item.path)), ...(refreshed.hashingIncompleteFiles || [])];
  const hashingWarnings = [...(previous.hashingWarnings || []).filter((item) => !item.path || !affected(item.path)), ...(refreshed.hashingWarnings || [])];
  const merged = {
    ...previous,
    scannedAt: new Date().toISOString(),
    completedAt: refreshed.completedAt,
    durationMs: Number(previous.durationMs || 0) + refreshed.durationMs,
    folders: [...(previous.folders || []).filter((folder) => !affected(folder.path)), ...refreshed.folders],
    files: [...(previous.files || []).filter((file) => !affected(file.path)), ...refreshed.files],
    emptyFolders: [...(previous.emptyFolders || []).filter((folder) => !affected(folder)), ...refreshed.emptyFolders],
    warnings: [...(previous.warnings || []).filter((warning) => !warning.path || !affected(warning.path)), ...refreshed.warnings],
    scanWarnings,
    hashingIncompleteFiles,
    hashingWarnings,
    hashingComplete: hashingIncompleteFiles.length === 0,
    scanComplete: !scanIncomplete,
    scanIncomplete,
    scanTruncated,
    scanCompletionReason: refreshed.scanCompletionReason && refreshed.scanCompletionReason !== 'COMPLETE'
      ? refreshed.scanCompletionReason
      : (previous.scanCompletionReason || (scanIncomplete ? 'SCAN_ERROR' : 'COMPLETE')),
    contentAnalysisLimit: refreshed.contentAnalysisLimit ?? previous.contentAnalysisLimit,
    contentFilesAnalyzed: refreshed.contentFilesAnalyzed ?? previous.contentFilesAnalyzed,
    contentFilesSkipped: refreshed.contentFilesSkipped ?? previous.contentFilesSkipped,
    contentAnalysisLimited: Boolean(previous.contentAnalysisLimited || refreshed.contentAnalysisLimited),
    contentAnalysisComplete: !Boolean(previous.contentAnalysisLimited || refreshed.contentAnalysisLimited),
    contentSkippedFiles: [...(previous.contentSkippedFiles || []).filter((item) => !affected(item.path)), ...(refreshed.contentSkippedFiles || [])],
    truncated: scanTruncated
  };
  const expected = previous.adaptivePlan?.expectedFolders || expectedFolders(task);
  task.contextSnapshot = finalizeSnapshot(merged, task, expected, 1 + Number(previous.contextVersion || 0));
  task.contextStale = false;
  return task.contextSnapshot;
}

function applyClarification(snapshot, answer, taskContext = {}) {
  const plan = snapshot?.adaptivePlan;
  const ambiguity = plan?.ambiguous?.[0];
  if (!ambiguity) return { resolved: false, reason: 'There is no pending ambiguous mapping.' };
  const normalized = String(answer || '').toLowerCase().replace(/\\/g, '/');
  const candidates = ambiguity.candidates || [];
  let selected = [];
  if (/\b(both|all|include both|include all)\b/.test(normalized)) selected = candidates;
  else {
    selected = candidates.filter((candidate) => normalized.includes(candidate.sourcePath.toLowerCase().replace(/\\/g, '/')));
    if (!selected.length) {
      const basenameMatches = candidates.filter((candidate) => normalized.includes(path.posix.basename(candidate.sourcePath).toLowerCase()));
      if (basenameMatches.length === 1) selected = basenameMatches;
    }
  }
  if (!selected.length) return { resolved: false, reason: 'Choose a discovered folder path or say “both”.', question: ambiguity.question };
  const outputTarget = String(taskContext.outputTarget || '').replace(/\\/g, '/');
  const mappings = selected.map((candidate) => ({ sourcePath: candidate.sourcePath, destinationPath: outputTarget ? path.posix.join(outputTarget, ambiguity.expected) : ambiguity.expected, expected: ambiguity.expected, confidence: candidate.confidence, explanation: 'Selected by the user after clarification.', evidence: candidate.evidence, conflicts: [], clarificationRequired: false }));
  plan.mappings.push(...mappings);
  plan.ambiguous = plan.ambiguous.slice(1);
  plan.missing = plan.missing.filter((item) => item.expected !== ambiguity.expected);
  snapshot.summary = buildSummary(snapshot, plan);
  return { resolved: true, mappings, nextQuestion: plan.ambiguous[0] || null };
}

module.exports = {
  expectedFolders,
  duplicateNames,
  detectExactDuplicates,
  buildSubjectDistribution,
  classifySnapshot,
  validateMappings,
  buildSummary,
  buildContextSnapshot,
  detectInputChanges,
  refreshChangedContext,
  applyClarification
};
