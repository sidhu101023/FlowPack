const path = require('path');
const { HybridRouterClient } = require('../models/hybridRouterClient');

const VALID_CATEGORIES = Object.freeze([
  'Python',
  'C_Programming',
  'COA',
  'Excel',
  'Mathematics',
  'Physics',
  'Chemistry',
  'Biology',
  'General_Notes',
  'Needs_Review',
  'Unorganized'
]);

const VALID_CATEGORY_SET = new Set(VALID_CATEGORIES);
const ALLOWED_OPERATION_TYPES = new Set(['COPY', 'REVIEW', 'SKIP']);
const RECOMMENDED_ROOT_FOLDER = 'College_Submissions';

const SUBJECT_TO_CATEGORY = Object.freeze({
  Python: 'Python',
  'C Programming': 'C_Programming',
  COA: 'COA',
  Excel: 'Excel',
  Mathematics: 'Mathematics',
  Physics: 'Physics',
  Chemistry: 'Chemistry',
  Biology: 'Biology',
  'General Notes': 'General_Notes',
  'Unknown / Needs Review': 'Needs_Review'
});

function sanitizeDiagnostic(message) {
  return String(message || 'Unexpected error.')
    .replace(/[A-Za-z]:\\[^\s;]+/g, '[path]')
    .slice(0, 300);
}

function resolveRelativePath(file) {
  if (typeof file?.relativePath === 'string' && file.relativePath.trim()) {
    return file.relativePath.replace(/\\/g, '/').trim();
  }
  return String(file?.path || file?.name || '').replace(/\\/g, '/').trim();
}

function isSafeRelativeIdentifier(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return false;
  if (path.isAbsolute(value) || /^[a-z]:/i.test(value) || value.startsWith('\\') || value.startsWith('/')) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(value)) return false;
  return true;
}

function buildCompletenessSummary(contextSnapshot = {}) {
  const summary = contextSnapshot.summary || {};
  const scanIncomplete = Boolean(contextSnapshot.scanIncomplete ?? summary.scanIncomplete);
  const scanComplete = contextSnapshot.scanComplete !== undefined ? Boolean(contextSnapshot.scanComplete) : !scanIncomplete;
  const hashingComplete = contextSnapshot.hashingComplete !== undefined
    ? Boolean(contextSnapshot.hashingComplete)
    : summary.hashingComplete !== false;
  const duplicateAnalysisComplete = contextSnapshot.duplicateAnalysisComplete !== undefined
    ? Boolean(contextSnapshot.duplicateAnalysisComplete)
    : Boolean(scanComplete && hashingComplete);
  const contentAnalysisLimited = Boolean(contextSnapshot.contentAnalysisLimited ?? summary.contentAnalysisLimited);
  const contentAnalysisComplete = contextSnapshot.contentAnalysisComplete !== undefined
    ? Boolean(contextSnapshot.contentAnalysisComplete)
    : !contentAnalysisLimited;
  const summaryTruncated = Boolean(summary.summaryTruncated);

  return {
    scanComplete,
    scanIncomplete,
    scanTruncated: Boolean(contextSnapshot.scanTruncated ?? summary.scanTruncated),
    scanCompletionReason: contextSnapshot.scanCompletionReason || summary.scanCompletionReason || (scanIncomplete ? 'SCAN_ERROR' : 'COMPLETE'),
    scanWarnings: Array.isArray(contextSnapshot.scanWarnings) ? contextSnapshot.scanWarnings : (summary.scanWarnings || []),
    hashingComplete,
    hashingIncompleteFiles: Array.isArray(contextSnapshot.hashingIncompleteFiles)
      ? contextSnapshot.hashingIncompleteFiles
      : (summary.hashingIncompleteFiles || []),
    hashingWarnings: Array.isArray(contextSnapshot.hashingWarnings)
      ? contextSnapshot.hashingWarnings
      : (summary.hashingWarnings || []),
    duplicateAnalysisComplete,
    duplicateAnalysisWarning: contextSnapshot.duplicateAnalysisWarning || summary.duplicateAnalysisWarning || null,
    contentAnalysisComplete,
    contentAnalysisLimited,
    contentAnalysisLimit: contextSnapshot.contentAnalysisLimit ?? summary.contentAnalysisLimit ?? 100,
    contentFilesAnalyzed: contextSnapshot.contentFilesAnalyzed ?? summary.contentFilesAnalyzed ?? 0,
    contentFilesSkipped: contextSnapshot.contentFilesSkipped ?? summary.contentFilesSkipped ?? 0,
    summaryTruncated
  };
}

function buildPlanningInput(contextSnapshot, taskContext = {}) {
  if (!contextSnapshot || typeof contextSnapshot !== 'object') {
    throw new Error('Context snapshot is required before generating an organization plan.');
  }
  const files = Array.isArray(contextSnapshot.files) ? contextSnapshot.files : [];
  const completeness = buildCompletenessSummary(contextSnapshot);

  const pathToRelative = new Map();
  const structuredFiles = files.map((file) => {
    const relPath = resolveRelativePath(file);
    if (file.path) pathToRelative.set(file.path, relPath);
    return {
      path: file.path || null,
      relativePath: relPath,
      name: file.name || path.posix.basename(relPath),
      extension: file.extension || path.extname(relPath).toLowerCase(),
      size: file.size ?? null,
      detectedSubject: file.detectedSubject || 'Unknown / Needs Review',
      suggestedCategory: SUBJECT_TO_CATEGORY[file.detectedSubject] || 'Needs_Review',
      documentType: file.documentType || 'other',
      confidence: typeof file.confidence === 'number' ? file.confidence : 0,
      evidence: Array.isArray(file.evidence) ? file.evidence.slice(0, 8) : [],
      warnings: Array.isArray(file.warnings) ? file.warnings.slice(0, 8) : [],
      needsReview: Boolean(file.needsReview),
      analysisStatus: file.analysisStatus || (file.empty ? 'empty' : file.corrupted ? 'corrupted' : 'metadata_only'),
      classificationSource: file.contentAnalyzed && !file.skippedContentAnalysis ? 'content_and_metadata' : 'metadata_only',
      contentAnalyzed: Boolean(file.contentAnalyzed && !file.skippedContentAnalysis),
      skippedContentAnalysis: Boolean(file.skippedContentAnalysis),
      empty: Boolean(file.empty || file.size === 0),
      corrupted: Boolean(file.corrupted),
      disappeared: Boolean(file.disappeared),
      isExactDuplicate: Boolean(file.isExactDuplicate),
      duplicateGroupId: file.duplicateGroupId || null
    };
  });

  const exactDuplicates = (contextSnapshot.exactDuplicates || []).map((group) => ({
    groupId: group.groupId,
    sha256: group.sha256,
    fileSize: group.fileSize ?? group.size,
    count: group.count,
    relativePaths: (group.paths || []).map((p) => pathToRelative.get(p) || p),
    recommendedHandling: group.recommendedHandling || 'review',
    scanComplete: group.scanComplete !== false,
    hashingComplete: group.hashingComplete !== false
  }));

  const emptyFiles = structuredFiles.filter((f) => f.empty).map((f) => ({
    relativePath: f.relativePath,
    name: f.name,
    extension: f.extension,
    warnings: f.warnings
  }));

  const corruptedFiles = structuredFiles.filter((f) => f.corrupted).map((f) => ({
    relativePath: f.relativePath,
    name: f.name,
    extension: f.extension,
    warnings: f.warnings,
    evidence: f.evidence
  }));

  return {
    workflowId: taskContext.workflowId || 'college-submission-organizer',
    workflowName: taskContext.name || 'College Submission Organizer',
    recommendedCategoryFolders: Object.fromEntries(
      VALID_CATEGORIES.map((cat) => [cat, `${RECOMMENDED_ROOT_FOLDER}/${cat}/`])
    ),
    completeness,
    counts: contextSnapshot.counts || { files: structuredFiles.length },
    subjectDistribution: contextSnapshot.subjectDistribution || {},
    files: structuredFiles,
    exactDuplicates,
    emptyFiles,
    corruptedFiles
  };
}

function buildPlanningPrompt(planningInput) {
  const c = planningInput.completeness;
  return [
    'You are FlowPack AI planning module for the "College Submission Organizer" workflow.',
    'Generate a strictly structured JSON organization plan from the scanned workspace evidence below.',
    '',
    'CRITICAL RULES:',
    '1. Propose an action for EVERY file listed in planningInput.files using its exact "relativePath" as "sourceRelativePath". Do NOT invent files or omit listed files.',
    '2. NEVER output absolute filesystem paths, drive letters, "..", or destination paths. ONLY use canonical category identifiers from VALID_CATEGORIES.',
    `3. VALID_CATEGORIES: ${JSON.stringify(VALID_CATEGORIES)}`,
    '4. Allowed operationType values ONLY: ["COPY", "REVIEW", "SKIP"]. NEVER propose MOVE, DELETE, RENAME, or OVERWRITE.',
    '5. Empty files, corrupted files, unsupported files, ambiguous files, and exact duplicate decisions MUST be flagged for review (operationType "REVIEW" or "SKIP" for unorganized/broken files, with requiresUserReview: true).',
    '6. Keep original files untouched (COPY preserves originals; REVIEW/SKIP leaves files uncopied until reviewed).',
    `7. Completeness constraints: hashingComplete=${c.hashingComplete}, duplicateAnalysisComplete=${c.duplicateAnalysisComplete}, contentAnalysisComplete=${c.contentAnalysisComplete}, summaryTruncated=${c.summaryTruncated}.`,
    c.hashingComplete === false || c.duplicateAnalysisComplete === false
      ? '   - Hashing or duplicate analysis was INCOMPLETE: DO NOT claim all duplicates were detected; set requiresUserReview: true on any duplicate or unhashed file decision.'
      : '',
    c.contentAnalysisLimited
      ? '   - Content analysis was LIMITED (maxContentFiles/size cap): clearly distinguish metadata_only classifications from content_and_metadata classifications and require user review for unanalyzed files.'
      : '',
    '',
    'Return ONLY valid JSON matching this schema:',
    '{',
    '  "planSummary": "string",',
    '  "recommendedCategories": ["Python", "..."],',
    '  "operations": [',
    '    {',
    '      "operationId": "op-1",',
    '      "sourceRelativePath": "exact relativePath from input",',
    '      "suggestedCategory": "one of VALID_CATEGORIES",',
    '      "suggestedDestinationCategory": "one of VALID_CATEGORIES",',
    '      "operationType": "COPY | REVIEW | SKIP",',
    '      "confidence": 0.0,',
    '      "reasoning": "string referencing evidence",',
    '      "warnings": ["string"],',
    '      "requiresUserReview": false',
    '    }',
    '  ],',
    '  "duplicateRecommendations": ["string"],',
    '  "emptyAndCorruptedHandling": ["string"],',
    '  "reviewNotes": ["string"]',
    '}',
    '',
    `WORKSPACE_EVIDENCE:\n${JSON.stringify(planningInput)}`
  ].filter(Boolean).join('\n');
}

function makePlanValidationError(message, details = []) {
  const err = new Error(message);
  err.code = 'INVALID_PLAN_OUTPUT';
  err.statusCode = 502;
  err.details = details;
  return err;
}

function validateOrganizationPlan(rawPlan, planningInput) {
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    throw makePlanValidationError('Gemini planning output must be a JSON object.');
  }
  if (!Array.isArray(rawPlan.operations)) {
    throw makePlanValidationError('Gemini planning output must contain an "operations" array.');
  }

  const inputFiles = planningInput.files || [];
  const fileByRelPath = new Map(inputFiles.map((file) => [file.relativePath, file]));
  const seenOperationIds = new Set();
  const seenSources = new Set();
  const completeness = planningInput.completeness;
  const incompleteHashIdentifiers = new Set();
  for (const item of completeness.hashingIncompleteFiles || []) {
    if (item?.path) incompleteHashIdentifiers.add(item.path);
    if (item?.relativePath) incompleteHashIdentifiers.add(item.relativePath);
    if (item?.name) incompleteHashIdentifiers.add(item.name);
  }
  const validatedOperations = [];

  for (let index = 0; index < rawPlan.operations.length; index += 1) {
    const op = rawPlan.operations[index];
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      throw makePlanValidationError(`Operation at index ${index} must be an object.`);
    }

    const requiredKeys = [
      'operationId',
      'sourceRelativePath',
      'suggestedCategory',
      'suggestedDestinationCategory',
      'operationType',
      'confidence',
      'reasoning',
      'warnings',
      'requiresUserReview'
    ];
    for (const key of requiredKeys) {
      if (op[key] === undefined || op[key] === null) {
        throw makePlanValidationError(`Operation at index ${index} is missing required field "${key}".`);
      }
    }

    if (typeof op.operationId !== 'string' || !op.operationId.trim() || op.operationId.length > 80) {
      throw makePlanValidationError(`Operation at index ${index} has invalid operationId.`);
    }
    const operationId = op.operationId.trim();
    if (seenOperationIds.has(operationId)) {
      throw makePlanValidationError(`Duplicate operationId detected: "${operationId}".`);
    }
    seenOperationIds.add(operationId);

    if (!isSafeRelativeIdentifier(op.sourceRelativePath)) {
      throw makePlanValidationError(`Unsafe or invalid sourceRelativePath "${String(op.sourceRelativePath)}" in operation "${operationId}".`);
    }
    const normalizedSource = op.sourceRelativePath.replace(/\\/g, '/').trim();
    const matchedFile = fileByRelPath.get(normalizedSource);
    if (!matchedFile) {
      throw makePlanValidationError(`Unknown sourceRelativePath "${normalizedSource}" not found in scanned workspace.`);
    }
    if (seenSources.has(normalizedSource)) {
      throw makePlanValidationError(`Duplicate proposal for sourceRelativePath "${normalizedSource}".`);
    }
    seenSources.add(normalizedSource);

    if (typeof op.operationType !== 'string' || !ALLOWED_OPERATION_TYPES.has(op.operationType)) {
      throw makePlanValidationError(`Unsupported operationType "${String(op.operationType)}" in operation "${operationId}". Allowed: COPY, REVIEW, SKIP.`);
    }

    for (const catKey of ['suggestedCategory', 'suggestedDestinationCategory']) {
      const val = op[catKey];
      if (typeof val !== 'string' || !VALID_CATEGORY_SET.has(val) || /[\\/:]/.test(val)) {
        throw makePlanValidationError(`Invalid category identifier "${String(val)}" in "${catKey}" for operation "${operationId}".`);
      }
    }

    if (typeof op.confidence !== 'number' || !Number.isFinite(op.confidence) || op.confidence < 0 || op.confidence > 1) {
      throw makePlanValidationError(`Invalid confidence "${String(op.confidence)}" in operation "${operationId}"; expected a number between 0 and 1.`);
    }

    if (typeof op.reasoning !== 'string' || !op.reasoning.trim()) {
      throw makePlanValidationError(`Missing non-empty reasoning in operation "${operationId}".`);
    }

    if (!Array.isArray(op.warnings) || op.warnings.some((w) => typeof w !== 'string')) {
      throw makePlanValidationError(`"warnings" must be an array of strings in operation "${operationId}".`);
    }

    if (typeof op.requiresUserReview !== 'boolean') {
      throw makePlanValidationError(`"requiresUserReview" must be a boolean in operation "${operationId}".`);
    }

    // Server-side safety & completeness enforcement invariants (never blindly trust AI flags)
    let safeOperationType = op.operationType;
    let safeDestinationCategory = op.suggestedDestinationCategory;
    let safeRequiresReview = op.requiresUserReview;
    const mergedWarnings = [...op.warnings.map((w) => sanitizeDiagnostic(w)).filter(Boolean)];

    if (matchedFile.empty || matchedFile.corrupted) {
      if (safeOperationType === 'COPY') {
        safeOperationType = 'REVIEW';
        safeDestinationCategory = 'Needs_Review';
      }
      safeRequiresReview = true;
      const reason = matchedFile.empty
        ? 'Empty (0-byte) file cannot be auto-organized without user review.'
        : 'Corrupted or unreadable file cannot be auto-organized without user review.';
      if (!mergedWarnings.includes(reason)) mergedWarnings.push(reason);
    }

    if (matchedFile.analysisStatus === 'unsupported' || matchedFile.needsReview) {
      safeRequiresReview = true;
    }

    if (matchedFile.isExactDuplicate) {
      safeRequiresReview = true;
      const dupNote = `Exact duplicate candidate (group ${matchedFile.duplicateGroupId}); confirm retention before copying.`;
      if (!mergedWarnings.some((w) => /duplicate/i.test(w))) mergedWarnings.push(dupNote);
    }

    const isIncompleteHashTarget = (matchedFile.path && incompleteHashIdentifiers.has(matchedFile.path)) || incompleteHashIdentifiers.has(matchedFile.relativePath);
    if (!completeness.hashingComplete && (isIncompleteHashTarget || matchedFile.isExactDuplicate)) {
      safeRequiresReview = true;
      const hashWarn = isIncompleteHashTarget
        ? 'Full-file SHA-256 hashing failed or changed for this file; duplicate status is unverified.'
        : 'Hashing was incomplete elsewhere in the workspace; duplicate retention requires user review.';
      if (!mergedWarnings.some((w) => /hashing|duplicate/i.test(w))) mergedWarnings.push(hashWarn);
    }

    if (completeness.contentAnalysisLimited && matchedFile.skippedContentAnalysis) {
      safeRequiresReview = true;
      if (!mergedWarnings.some((w) => /metadata-only|content analysis limit/i.test(w))) {
        mergedWarnings.push('Metadata-only classification (content extraction skipped due to content analysis limit).');
      }
    }

    if (safeDestinationCategory === 'Needs_Review') {
      safeRequiresReview = true;
    }

    validatedOperations.push({
      operationId,
      sourceRelativePath: normalizedSource,
      suggestedCategory: op.suggestedCategory,
      suggestedDestinationCategory: safeDestinationCategory,
      recommendedDestinationLabel: `${RECOMMENDED_ROOT_FOLDER}/${safeDestinationCategory}/`,
      operationType: safeOperationType,
      downgradedFromCopy: op.operationType === 'COPY' && safeOperationType !== 'COPY',
      confidence: Number(op.confidence.toFixed(2)),
      classificationSource: matchedFile.classificationSource,
      reasoning: sanitizeDiagnostic(op.reasoning.trim()),
      warnings: [...new Set(mergedWarnings)],
      requiresUserReview: safeRequiresReview
    });
  }

  return {
    planSummary: typeof rawPlan.planSummary === 'string' && rawPlan.planSummary.trim()
      ? sanitizeDiagnostic(rawPlan.planSummary.trim())
      : `Validated ${validatedOperations.length} proposed organization operation(s).`,
    operations: validatedOperations,
    duplicateRecommendations: Array.isArray(rawPlan.duplicateRecommendations)
      ? rawPlan.duplicateRecommendations.filter((item) => typeof item === 'string').map((item) => sanitizeDiagnostic(item)).slice(0, 50)
      : [],
    emptyAndCorruptedHandling: Array.isArray(rawPlan.emptyAndCorruptedHandling)
      ? rawPlan.emptyAndCorruptedHandling.filter((item) => typeof item === 'string').map((item) => sanitizeDiagnostic(item)).slice(0, 50)
      : [],
    reviewNotes: Array.isArray(rawPlan.reviewNotes)
      ? rawPlan.reviewNotes.filter((item) => typeof item === 'string').map((item) => sanitizeDiagnostic(item)).slice(0, 50)
      : [],
    unplannedFiles: inputFiles
      .filter((file) => !seenSources.has(file.relativePath))
      .map((file) => file.relativePath)
  };
}

function buildHumanReadablePlan(validatedPlan, planningInput) {
  const c = planningInput.completeness;
  const operations = validatedPlan.operations || [];
  const filesByRel = new Map((planningInput.files || []).map((f) => [f.relativePath, f]));

  const proposedForOrganization = operations.filter((op) => op.operationType === 'COPY');
  const requiringReview = operations.filter((op) => op.requiresUserReview || op.operationType === 'REVIEW');
  const skipped = operations.filter((op) => op.operationType === 'SKIP');

  const categoryDistribution = {};
  for (const op of operations) {
    const key = op.suggestedDestinationCategory;
    categoryDistribution[key] = (categoryDistribution[key] || 0) + 1;
  }

  const ambiguousReasons = (planningInput.files || [])
    .filter((f) => f.needsReview)
    .map((f) => ({
      relativePath: f.relativePath,
      detectedSubject: f.detectedSubject,
      confidence: f.confidence,
      classificationSource: f.classificationSource,
      warnings: f.warnings,
      reason: f.warnings[0] || 'Low confidence or ambiguous signals; requires user review.'
    }));

  const duplicateWarnings = [];
  if (c.duplicateAnalysisWarning) duplicateWarnings.push(c.duplicateAnalysisWarning);
  for (const group of planningInput.exactDuplicates || []) {
    duplicateWarnings.push(
      `Duplicate group ${group.groupId} (${group.count} files, ${group.fileSize} bytes, SHA-256 ${group.sha256.slice(0, 12)}...): ${group.relativePaths.join(', ')} — recommended: ${group.recommendedHandling}${!c.duplicateAnalysisComplete ? ' (partial scan/hashing)' : ''}.`
    );
  }

  const completenessWarnings = [];
  if (c.scanIncomplete) completenessWarnings.push(`Workspace scan incomplete (${c.scanCompletionReason}).`);
  for (const sw of c.scanWarnings || []) {
    completenessWarnings.push(`${sw.code || 'SCAN_WARNING'}: ${sw.message || sw.path || ''}`.trim());
  }
  if (!c.hashingComplete) {
    completenessWarnings.push(`Hashing incomplete for ${c.hashingIncompleteFiles.length} file(s); duplicate detection is not exhaustive.`);
  }
  if (c.contentAnalysisLimited) {
    completenessWarnings.push(`Content analysis limited to ${c.contentAnalysisLimit} document(s); ${c.contentFilesSkipped} file(s) used metadata-only classification.`);
  }
  if (c.summaryTruncated) {
    completenessWarnings.push('Workspace summary display arrays reached truncation bounds.');
  }

  const metadataOnlyCount = (planningInput.files || []).filter((f) => f.classificationSource === 'metadata_only').length;
  const contentBasedCount = (planningInput.files || []).filter((f) => f.classificationSource === 'content_and_metadata').length;

  const summaryLines = [
    `Plan Preview for ${planningInput.workflowName}`,
    `Total files considered: ${planningInput.files.length}`,
    `Proposed for organization (COPY): ${proposedForOrganization.length}`,
    `Requiring user review: ${requiringReview.length}`,
    `Skipped / left unorganized: ${skipped.length}`,
    `Classification basis: ${contentBasedCount} content-analyzed, ${metadataOnlyCount} metadata-only`,
    ...(duplicateWarnings.length ? [`Duplicate notices: ${duplicateWarnings.length}`] : []),
    ...(completenessWarnings.length ? [`Completeness warnings: ${completenessWarnings.join(' | ')}`] : [])
  ];

  if (validatedPlan.unplannedFiles?.length) {
    completenessWarnings.push(`${validatedPlan.unplannedFiles.length} discovered file(s) were omitted from AI operations and kept in unplanned list.`);
  }

  // Cross-reference file statuses for reviewer convenience
  const reviewItems = requiringReview.map((op) => {
    const fileMeta = filesByRel.get(op.sourceRelativePath);
    return {
      operationId: op.operationId,
      sourceRelativePath: op.sourceRelativePath,
      operationType: op.operationType,
      suggestedDestinationCategory: op.suggestedDestinationCategory,
      confidence: op.confidence,
      classificationSource: op.classificationSource,
      warnings: op.warnings,
      fileWarnings: fileMeta?.warnings || []
    };
  });

  return {
    totalFilesConsidered: planningInput.files.length,
    counts: {
      totalFilesConsidered: planningInput.files.length,
      proposedForOrganization: proposedForOrganization.length,
      requiringReview: requiringReview.length,
      skipped: skipped.length,
      contentAnalyzed: contentBasedCount,
      metadataOnly: metadataOnlyCount,
      unplannedFiles: validatedPlan.unplannedFiles?.length || 0
    },
    filesProposedForOrganization: proposedForOrganization,
    filesRequiringReview: reviewItems,
    filesSkipped: skipped,
    proposedCategoryDistribution: categoryDistribution,
    ambiguousClassificationReasons: ambiguousReasons,
    duplicateWarnings,
    contextCompletenessWarnings: [...new Set(completenessWarnings)],
    summaryText: summaryLines.join('\n')
  };
}

async function generateCollegeSubmissionPlan({ contextSnapshot, taskContext = {}, client = null } = {}) {
  const planningInput = buildPlanningInput(contextSnapshot, taskContext);
  const c = planningInput.completeness;

  // Part D: If scanIncomplete is true, return a structured blocked-planning result without generating an organization plan
  if (c.scanIncomplete) {
    const reason = c.scanCompletionReason || 'INCOMPLETE';
    const warning = `Workspace scan is incomplete (${reason}). Organization planning is blocked until a complete rescan succeeds.`;
    return {
      status: 'blocked_incomplete_scan',
      blocked: true,
      canGeneratePlan: false,
      requiresRescan: true,
      reason,
      message: warning,
      completeness: c,
      plan: null,
      humanReview: {
        totalFilesConsidered: planningInput.files.length,
        counts: {
          totalFilesConsidered: planningInput.files.length,
          proposedForOrganization: 0,
          requiringReview: planningInput.files.length,
          skipped: 0,
          contentAnalyzed: 0,
          metadataOnly: 0,
          unplannedFiles: planningInput.files.length
        },
        filesProposedForOrganization: [],
        filesRequiringReview: [],
        filesSkipped: [],
        proposedCategoryDistribution: {},
        ambiguousClassificationReasons: [],
        duplicateWarnings: c.duplicateAnalysisWarning ? [c.duplicateAnalysisWarning] : [],
        contextCompletenessWarnings: [warning, ...(c.scanWarnings || []).map((w) => `${w.code}: ${w.message}`)],
        summaryText: warning
      }
    };
  }

  // Handle empty workspace safely without sending unnecessary calls
  if (planningInput.files.length === 0) {
    const emptyPlan = {
      planSummary: 'Workspace scan completed cleanly, and no files were discovered to organize.',
      operations: [],
      duplicateRecommendations: [],
      emptyAndCorruptedHandling: [],
      reviewNotes: ['Workspace contains 0 files. Add assignment files or confirm folder selection before running again.'],
      unplannedFiles: []
    };
    return {
      status: 'empty_workspace',
      blocked: false,
      provider: 'FlowPack Workspace Inspection (0 files)',
      completeness: c,
      plan: emptyPlan,
      humanReview: buildHumanReadablePlan(emptyPlan, planningInput),
      generatedAt: new Date().toISOString()
    };
  }

  const aiClient = client || new HybridRouterClient();
  const prompt = buildPlanningPrompt(planningInput);

  let rawPlan;
  try {
    rawPlan = await aiClient.aiRequestJson(prompt);
  } catch (error) {
    const err = new Error(`Model router planning failed: ${sanitizeDiagnostic(error.message)}`);
    err.code = error.code || 'MODEL_ROUTING_FAILED';
    if (error.routingDecision) err.routingDecision = error.routingDecision;
    err.statusCode = error.statusCode || 502;
    throw err;
  }

  const validatedPlan = validateOrganizationPlan(rawPlan, planningInput);
  const humanReview = buildHumanReadablePlan(validatedPlan, planningInput);

  return {
    status: 'planned',
    blocked: false,
    executionPermitted: false,
    requiresUserApproval: true,
    provider: aiClient.lastDecision?.selectedModel?.name || aiClient.providerLabel || 'Hybrid Model Router',
    modelDecision: aiClient.lastDecision || null,
    completeness: c,
    plan: validatedPlan,
    humanReview,
    generatedAt: new Date().toISOString()
  };
}

module.exports = {
  VALID_CATEGORIES,
  VALID_CATEGORY_SET,
  ALLOWED_OPERATION_TYPES,
  RECOMMENDED_ROOT_FOLDER,
  SUBJECT_TO_CATEGORY,
  buildPlanningInput,
  buildPlanningPrompt,
  validateOrganizationPlan,
  buildHumanReadablePlan,
  generateCollegeSubmissionPlan
};
