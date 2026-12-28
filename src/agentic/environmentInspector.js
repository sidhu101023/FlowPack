'use strict';

const fs = require('fs');
const path = require('path');
const { buildContextSnapshot } = require('../context/contextManager');
const { resolveDeclaredPath, resolveRealPath, isProtectedResource, checkPathPermission } = require('../sandboxGuard');

function computeExtensionCounts(files) {
  const counts = {};
  for (const file of files) {
    const ext = (file.extension || path.extname(file.name || '') || '(none)').toLowerCase();
    counts[ext] = (counts[ext] || 0) + 1;
  }
  return counts;
}

function computeDuplicateContentGroups(files) {
  const byFingerprint = new Map();
  for (const file of files) {
    if (!file.fingerprint || !file.fingerprint.startsWith('sha256:')) continue;
    if (file.size === 0) continue;
    if (!byFingerprint.has(file.fingerprint)) byFingerprint.set(file.fingerprint, []);
    byFingerprint.get(file.fingerprint).push(file.path);
  }
  return [...byFingerprint.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([fingerprint, paths]) => ({ fingerprint: fingerprint.slice(0, 23), paths }));
}

async function inspectDestinationDirectory(destPaths, grants) {
  const existingFiles = [];
  const existingFolders = [];
  const conflictingDestinations = [];
  const protectedResources = [];
  const inaccessibleResources = [];

  for (const dest of destPaths || []) {
    const abs = resolveDeclaredPath(dest);
    if (!abs) {
      inaccessibleResources.push({ path: dest, reason: 'Could not resolve destination path.' });
      continue;
    }
    const perm = checkPathPermission('WRITE', dest, grants, { allowExistingDir: true });
    if (!perm.allowed && !perm.requiresApproval) {
      protectedResources.push({ path: dest, reason: perm.reasonEn || 'Destination is protected or outside write grant.' });
      continue;
    }
    if (!fs.existsSync(abs)) continue;
    const real = resolveRealPath(abs);
    const prot = isProtectedResource(real, 'WRITE');
    if (prot.protected) {
      protectedResources.push({ path: dest, reason: prot.reason || 'Protected resource.' });
      continue;
    }
    async function walk(dir, relPrefix) {
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch { inaccessibleResources.push({ path: relPrefix, reason: 'Directory could not be listed.' }); return; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        const rel = `${relPrefix.replace(/\/+$/, '')}/${entry.name}`;
        if (entry.isDirectory()) {
          existingFolders.push(rel);
          await walk(full, rel);
        } else if (entry.isFile()) {
          let size = 0;
          try { size = (await fs.promises.stat(full)).size; } catch { /* ignore */ }
          existingFiles.push({ path: rel, name: entry.name, size });
        }
      }
    }
    const stat = await fs.promises.stat(abs);
    if (stat.isDirectory()) await walk(abs, dest);
    else if (stat.isFile()) existingFiles.push({ path: dest, name: path.basename(abs), size: stat.size });
  }

  return { existingFiles, existingFolders, conflictingDestinations, protectedResources, inaccessibleResources };
}

function detectDestinationConflicts(sourceFiles, destinationState, destinationRoot) {
  const existingByName = new Map();
  for (const file of destinationState.existingFiles) {
    const key = file.name.toLowerCase();
    if (!existingByName.has(key)) existingByName.set(key, []);
    existingByName.get(key).push(file.path);
  }
  const conflicts = [];
  for (const file of sourceFiles) {
    const matches = existingByName.get(file.name.toLowerCase());
    if (matches && matches.length) {
      conflicts.push({
        sourcePath: file.path,
        filename: file.name,
        existingDestinations: matches,
        destinationRoot
      });
    }
  }
  return conflicts;
}

async function inspectEnvironment(task, options = {}) {
  const startedAt = new Date().toISOString();
  const readRoots = options.readPaths || task.grants?.READ || [];
  const writeRoots = options.writePaths || task.grants?.WRITE || [];

  // Reuse existing deterministic workspace scanner, classifier, and bounded document analyzer.
  const contextSnapshot = await buildContextSnapshot(task, { roots: readRoots, limits: options.limits, documentLimits: options.documentLimits });

  const files = contextSnapshot.files || [];
  const folders = contextSnapshot.folders || [];
  const emptyFolders = contextSnapshot.emptyFolders || [];
  const emptyFiles = files.filter((f) => f.size === 0).map((f) => ({ path: f.path, name: f.name, extension: f.extension }));
  const extensionCounts = computeExtensionCounts(files);
  const duplicateFilenames = contextSnapshot.duplicateFilenames || [];
  const duplicateContentGroups = computeDuplicateContentGroups(files);
  const supportedFiles = files.filter((f) => f.format === 'supported');
  const unsupportedFiles = files.filter((f) => f.format !== 'supported');

  const destinationState = await inspectDestinationDirectory(writeRoots, task.grants || {});
  const conflictingDestinations = detectDestinationConflicts(files, destinationState, writeRoots[0] || '');

  const protectedResources = [...destinationState.protectedResources];
  const inaccessibleResources = [...destinationState.inaccessibleResources];

  for (const warning of contextSnapshot.warnings || []) {
    if (['INACCESSIBLE', 'PERMISSION_DENIED', 'OUTSIDE_WORKSPACE', 'PATH_ESCAPE', 'SYMLINK_SKIPPED'].includes(warning.code)) {
      inaccessibleResources.push({ path: warning.path || '', code: warning.code, reason: warning.message });
    }
  }
  for (const file of files) {
    const abs = resolveDeclaredPath(file.path);
    if (!abs) continue;
    const prot = isProtectedResource(resolveRealPath(abs), 'READ');
    if (prot.protected) protectedResources.push({ path: file.path, reason: prot.reason || 'Protected resource.' });
  }

  // Compact metadata for AI reasoning — NO raw file bodies sent unnecessarily.
  const compactFiles = files.slice(0, 120).map((file) => ({
    path: file.path,
    relativePath: file.relativePath,
    name: file.name,
    extension: file.extension,
    size: file.size,
    empty: file.size === 0,
    format: file.format,
    semanticLabels: file.semanticLabels || [],
    confidence: file.confidence || 0
  }));

  const stateAnalysis = {
    hasFiles: files.length > 0,
    hasEmptyFiles: emptyFiles.length > 0,
    hasEmptyFolders: emptyFolders.length > 0,
    hasDuplicateFilenames: duplicateFilenames.length > 0,
    hasDuplicateContents: duplicateContentGroups.length > 0,
    hasDestinationConflicts: conflictingDestinations.length > 0,
    hasExistingOutputs: destinationState.existingFiles.length > 0,
    hasProtectedResources: protectedResources.length > 0,
    hasInaccessibleResources: inaccessibleResources.length > 0,
    hasUnsupportedFiles: unsupportedFiles.length > 0,
    uncertainFiles: files.filter((f) => (f.confidence || 0) < 0.5 && !(f.semanticLabels || []).length).map((f) => f.path)
  };

  return {
    inspectedAt: startedAt,
    completedAt: new Date().toISOString(),
    workspace: contextSnapshot.workspace,
    roots: contextSnapshot.roots,
    contextSnapshot,
    counts: {
      folders: folders.length,
      files: files.length,
      emptyFiles: emptyFiles.length,
      emptyFolders: emptyFolders.length,
      supportedFiles: supportedFiles.length,
      unsupportedFiles: unsupportedFiles.length,
      duplicateFilenameGroups: duplicateFilenames.length,
      duplicateContentGroups: duplicateContentGroups.length,
      destinationConflicts: conflictingDestinations.length,
      protectedResources: protectedResources.length,
      inaccessibleResources: inaccessibleResources.length
    },
    extensionCounts,
    folders,
    files,
    emptyFolders,
    emptyFiles,
    duplicateFilenames,
    duplicateContentGroups,
    destinationState,
    conflictingDestinations,
    protectedResources,
    inaccessibleResources,
    stateAnalysis,
    summary: {
      workspace: contextSnapshot.workspace,
      counts: {
        folders: folders.length,
        files: files.length,
        emptyFiles: emptyFiles.length,
        emptyFolders: emptyFolders.length,
        supportedFiles: supportedFiles.length,
        unsupportedFiles: unsupportedFiles.length,
        duplicateFilenameGroups: duplicateFilenames.length,
        duplicateContentGroups: duplicateContentGroups.length,
        destinationConflicts: conflictingDestinations.length,
        protectedResources: protectedResources.length,
        inaccessibleResources: inaccessibleResources.length
      },
      extensionCounts,
      emptyFiles: emptyFiles.slice(0, 50),
      emptyFolders: emptyFolders.slice(0, 50),
      duplicateFilenames: duplicateFilenames.slice(0, 50),
      duplicateContentGroups: duplicateContentGroups.slice(0, 50),
      conflictingDestinations: conflictingDestinations.slice(0, 50),
      protectedResources: protectedResources.slice(0, 50),
      inaccessibleResources: inaccessibleResources.slice(0, 50),
      files: compactFiles,
      stateAnalysis
    }
  };
}

module.exports = {
  inspectEnvironment,
  computeExtensionCounts,
  computeDuplicateContentGroups,
  detectDestinationConflicts
};
