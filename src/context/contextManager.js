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
  if (/file type|file type|extension|pdfs?\b/.test(instruction)) {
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
function classifySnapshot(snapshot) {
  snapshot.files = snapshot.files.map((file) => {
    const classified = classifyFile(file, { ancestorNames: file.path.split(/[\\/]/).slice(-4, -1) });
    return file.contentAnalyzed ? { ...classified, semanticLabels: file.semanticLabels, confidence: file.confidence, classificationEvidence: file.classificationEvidence, contentAnalyzed: true } : classified;
  });
  snapshot.folders = snapshot.folders.map((folder) => ({ ...folder, semanticLabels: semanticGroupsFor(folder.path).map((item) => item.group) }));
  snapshot.counts.supportedFiles = snapshot.files.filter((file) => file.format === 'supported').length;
  snapshot.counts.unsupportedFiles = snapshot.files.filter((file) => file.format !== 'supported').length;
  snapshot.duplicateFilenames = duplicateNames(snapshot.files);
  if (snapshot.duplicateFilenames.length) snapshot.warnings.push({ code: 'DUPLICATE_FILENAMES', count: snapshot.duplicateFilenames.length, message: 'Several files share a filename; their full paths are shown in the snapshot.' });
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
function buildSummary(snapshot, plan) {
  return {
    workspace: snapshot.workspace,
    scannedAt: snapshot.scannedAt,
    counts: snapshot.counts,
    topLevelFolders: snapshot.folders.filter((folder) => folder.depth === 1).slice(0, 100).map((folder) => ({ path: folder.path, name: folder.name })),
    emptyFolders: snapshot.emptyFolders.slice(0, 100),
    supportedFiles: snapshot.files.filter((file) => file.format === 'supported').slice(0, 200).map(({ path: filePath, name, extension, size, semanticLabels, confidence }) => ({ path: filePath, name, extension, size, semanticLabels, confidence })),
    unsupportedFiles: snapshot.files.filter((file) => file.format !== 'supported').slice(0, 100).map(({ path: filePath, name, extension }) => ({ path: filePath, name, extension })),
    duplicateFilenames: snapshot.duplicateFilenames.slice(0, 100),
    mappings: plan.mappings.slice(0, 40),
    missing: plan.missing.slice(0, 40),
    unexpected: plan.unexpected.slice(0, 200),
    ambiguous: plan.ambiguous.slice(0, 40),
    warnings: snapshot.warnings.slice(0, 100),
    truncated: snapshot.truncated || snapshot.files.length > 200 || plan.unexpected.length > 200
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
  const merged = {
    ...previous,
    scannedAt: new Date().toISOString(),
    completedAt: refreshed.completedAt,
    durationMs: Number(previous.durationMs || 0) + refreshed.durationMs,
    folders: [...(previous.folders || []).filter((folder) => !affected(folder.path)), ...refreshed.folders],
    files: [...(previous.files || []).filter((file) => !affected(file.path)), ...refreshed.files],
    emptyFolders: [...(previous.emptyFolders || []).filter((folder) => !affected(folder)), ...refreshed.emptyFolders],
    warnings: [...(previous.warnings || []).filter((warning) => !warning.path || !affected(warning.path)), ...refreshed.warnings],
    truncated: Boolean(previous.truncated || refreshed.truncated)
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

module.exports = { expectedFolders, duplicateNames, classifySnapshot, validateMappings, buildSummary, buildContextSnapshot, detectInputChanges, refreshChangedContext, applyClarification };
