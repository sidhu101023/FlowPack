const { createAgentTools, MAX_DOCUMENT_BYTES } = require('../agentTools');
const { classifyFile, SUPPORTED_FORMATS } = require('./fileClassifier');
const { boundedNumber } = require('./workspaceScanner');

function sanitizeDiagnostic(message) {
  return String(message || 'Document analysis failed.')
    .replace(/[A-Za-z]:\\[^\s;]+/g, '[path]')
    .slice(0, 200);
}

async function analyzeDocuments(snapshot, task, options = {}) {
  const maxContentFiles = boundedNumber(options.maxContentFiles ?? process.env.CONTEXT_MAX_CONTENT_FILES, 100, 0, 500);
  const maxChars = boundedNumber(options.maxChars, 2400, 100, 6000);
  const tools = createAgentTools(task);
  const warnings = [];
  const analyzed = [];
  const contentSkippedFiles = [];
  const ancestorNamesFor = (filePath) => String(filePath || '').split(/[\\/]/).slice(-4, -1);

  for (let index = 0; index < snapshot.files.length; index += 1) {
    const file = snapshot.files[index];
    if (file.size === 0 || file.empty) {
      const emptyClassification = classifyFile(file, {
        ancestorNames: ancestorNamesFor(file.path),
        empty: true
      });
      snapshot.files[index] = { ...snapshot.files[index], ...emptyClassification, contentAnalyzed: true };
      warnings.push({ path: file.path, code: 'EMPTY_FILE', message: 'Empty (0-byte) file detected before parser execution.' });
      analyzed.push({
        path: file.path,
        documentType: emptyClassification.documentType,
        detectedSubject: emptyClassification.detectedSubject,
        labels: emptyClassification.semanticLabels,
        confidence: emptyClassification.confidence,
        evidence: emptyClassification.evidence,
        warnings: emptyClassification.warnings,
        needsReview: true,
        status: 'empty'
      });
      continue;
    }

    if (!SUPPORTED_FORMATS.has(file.extension)) {
      const unsupportedClassification = classifyFile(file, { ancestorNames: ancestorNamesFor(file.path) });
      snapshot.files[index] = { ...snapshot.files[index], ...unsupportedClassification };
      continue;
    }

    if (file.size > MAX_DOCUMENT_BYTES) {
      const oversizedClassification = classifyFile(file, {
        ancestorNames: ancestorNamesFor(file.path),
        contentAnalyzed: false
      });
      const reason = `File size (${file.size} bytes) exceeds document content analysis limit (${MAX_DOCUMENT_BYTES} bytes).`;
      oversizedClassification.needsReview = true;
      oversizedClassification.skippedContentAnalysis = true;
      oversizedClassification.contentSkipReason = 'DOCUMENT_SIZE_LIMIT';
      oversizedClassification.warnings = [...new Set([...(oversizedClassification.warnings || []), reason])];
      snapshot.files[index] = { ...snapshot.files[index], ...oversizedClassification };
      contentSkippedFiles.push({ path: file.path, name: file.name, extension: file.extension, size: file.size, reason: 'DOCUMENT_SIZE_LIMIT' });
      warnings.push({ path: file.path, code: 'DOCUMENT_SIZE_LIMIT', message: 'File exceeded document analysis byte limit.' });
    }
  }

  const eligible = snapshot.files.filter(
    (file) => SUPPORTED_FORMATS.has(file.extension) && file.size > 0 && file.size <= MAX_DOCUMENT_BYTES
  );
  const candidates = eligible.slice(0, maxContentFiles);
  const skippedDueToLimit = eligible.slice(maxContentFiles);
  let contentFilesAnalyzed = 0;

  for (const skipped of skippedDueToLimit) {
    const index = snapshot.files.findIndex((candidate) => candidate.path === skipped.path);
    if (index >= 0) {
      const current = snapshot.files[index];
      const msg = `Skipped due to configured content analysis limit (${maxContentFiles} documents).`;
      snapshot.files[index] = {
        ...current,
        needsReview: true,
        skippedContentAnalysis: true,
        contentSkipReason: 'CONTENT_ANALYSIS_LIMIT',
        warnings: [...new Set([...(current.warnings || []), msg])]
      };
    }
    contentSkippedFiles.push({
      path: skipped.path,
      name: skipped.name,
      extension: skipped.extension,
      size: skipped.size,
      reason: 'CONTENT_ANALYSIS_LIMIT'
    });
  }

  for (const file of candidates) {
    try {
      const document = await tools.read_document({ path: file.path, max_chars: maxChars });
      if (document.empty) {
        const emptyClassification = classifyFile(file, { ancestorNames: ancestorNamesFor(file.path), empty: true });
        const index = snapshot.files.findIndex((candidate) => candidate.path === file.path);
        if (index >= 0) snapshot.files[index] = { ...snapshot.files[index], ...emptyClassification, contentAnalyzed: true };
        warnings.push({ path: file.path, code: 'EMPTY_FILE', message: 'Empty (0-byte) file detected.' });
        continue;
      }

      contentFilesAnalyzed += 1;
      const classification = classifyFile(file, {
        ancestorNames: ancestorNamesFor(file.path),
        content: document.content,
        contentAnalyzed: true
      });
      analyzed.push({
        path: file.path,
        documentType: classification.documentType,
        extension: document.type,
        detectedSubject: classification.detectedSubject,
        labels: classification.semanticLabels,
        confidence: classification.confidence,
        evidence: classification.evidence.slice(-8),
        warnings: classification.warnings,
        needsReview: classification.needsReview,
        status: 'analyzed',
        structure: document.structure?.sheets
          ? { sheets: document.structure.sheets.map((sheet) => ({ name: sheet.name, headers: sheet.headers, rowCount: sheet.rowCount })) }
          : document.structure
      });
      const index = snapshot.files.findIndex((candidate) => candidate.path === file.path);
      if (index >= 0) {
        snapshot.files[index] = {
          ...snapshot.files[index],
          ...classification,
          documentStructure: document.structure?.sheets
            ? { sheets: document.structure.sheets.map((sheet) => ({ name: sheet.name, headers: sheet.headers, rowCount: sheet.rowCount })) }
            : document.structure,
          contentAnalyzed: true
        };
      }
    } catch (error) {
      const diagnostic = sanitizeDiagnostic(error.message);
      const disappeared = error?.code === 'ENOENT' || /does not exist|no such file|ENOENT/i.test(String(error.message || ''));
      const index = snapshot.files.findIndex((candidate) => candidate.path === file.path);
      if (disappeared) {
        const missingClassification = classifyFile(file, {
          ancestorNames: ancestorNamesFor(file.path),
          disappeared: true
        });
        if (index >= 0) snapshot.files[index] = { ...snapshot.files[index], ...missingClassification, contentAnalyzed: true };
        warnings.push({ path: file.path, code: 'FILE_DISAPPEARED', message: 'File disappeared before content analysis.' });
        analyzed.push({
          path: file.path,
          documentType: 'missing',
          detectedSubject: 'Unknown / Needs Review',
          confidence: 0,
          evidence: missingClassification.evidence,
          warnings: missingClassification.warnings,
          needsReview: true,
          status: 'disappeared'
        });
      } else {
        const corruptClassification = classifyFile(file, {
          ancestorNames: ancestorNamesFor(file.path),
          corrupted: true,
          diagnostic
        });
        if (index >= 0) snapshot.files[index] = { ...snapshot.files[index], ...corruptClassification, contentAnalyzed: true };
        warnings.push({ path: file.path, code: 'CORRUPTED_FILE', message: diagnostic });
        analyzed.push({
          path: file.path,
          documentType: 'corrupted',
          detectedSubject: 'Unknown / Needs Review',
          confidence: 0,
          evidence: corruptClassification.evidence,
          warnings: corruptClassification.warnings,
          needsReview: true,
          status: 'corrupted'
        });
      }
    }
  }

  const contentAnalysisLimited = contentSkippedFiles.length > 0;
  const contentAnalysisComplete = !contentAnalysisLimited;
  if (skippedDueToLimit.length > 0) {
    warnings.push({
      code: 'CONTENT_ANALYSIS_LIMIT',
      count: skippedDueToLimit.length,
      limit: maxContentFiles,
      message: `Content analysis stopped at configured limit (${maxContentFiles}); ${skippedDueToLimit.length} file(s) skipped.`
    });
  }

  snapshot.contentAnalysisLimit = maxContentFiles;
  snapshot.contentFilesAnalyzed = contentFilesAnalyzed;
  snapshot.contentFilesSkipped = contentSkippedFiles.length;
  snapshot.contentSkippedFiles = contentSkippedFiles;
  snapshot.contentAnalysisLimited = contentAnalysisLimited;
  snapshot.contentAnalysisComplete = contentAnalysisComplete;
  snapshot.warnings.push(...warnings);

  return {
    analyzed,
    warnings,
    contentAnalysisLimit: maxContentFiles,
    contentFilesAnalyzed,
    contentFilesSkipped: contentSkippedFiles.length,
    contentSkippedFiles,
    contentAnalysisLimited,
    contentAnalysisComplete
  };
}

module.exports = { analyzeDocuments };
