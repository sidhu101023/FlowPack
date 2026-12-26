const { createAgentTools, MAX_DOCUMENT_BYTES } = require('../agentTools');
const { classifyFile, SUPPORTED_FORMATS } = require('./fileClassifier');
const { boundedNumber } = require('./workspaceScanner');

async function analyzeDocuments(snapshot, task, options = {}) {
  const maxContentFiles = boundedNumber(options.maxContentFiles ?? process.env.CONTEXT_MAX_CONTENT_FILES, 20, 0, 100);
  const maxChars = boundedNumber(options.maxChars, 1800, 100, 6000);
  const tools = createAgentTools(task), warnings = [], analyzed = [];
  const candidates = snapshot.files.filter((file) => SUPPORTED_FORMATS.has(file.extension) && file.size <= MAX_DOCUMENT_BYTES).slice(0, maxContentFiles);
  for (const file of candidates) {
    if ((file.semanticLabels || []).length > 0 && file.confidence >= 0.75) continue;
    try {
      const document = await tools.read_document({ path: file.path, max_chars: maxChars });
      const classification = classifyFile(file, { content: document.content });
      analyzed.push({ path: file.path, documentType: document.type, labels: classification.semanticLabels, confidence: classification.confidence, evidence: classification.classificationEvidence.slice(-8), structure: document.structure?.sheets ? { sheets: document.structure.sheets.map((sheet) => ({ name: sheet.name, headers: sheet.headers, rowCount: sheet.rowCount })) } : document.structure });
      const index = snapshot.files.findIndex((candidate) => candidate.path === file.path);
      if (index >= 0) snapshot.files[index] = { ...snapshot.files[index], ...classification, contentAnalyzed: true };
    } catch (error) {
      warnings.push({ path: file.path, code: 'DOCUMENT_ANALYSIS_FAILED', message: String(error.message || 'Document analysis failed.').slice(0, 200) });
    }
  }
  if (snapshot.files.some((file) => SUPPORTED_FORMATS.has(file.extension) && file.size <= MAX_DOCUMENT_BYTES && !file.contentAnalyzed) && candidates.length >= maxContentFiles) warnings.push({ code: 'CONTENT_ANALYSIS_LIMIT', message: 'Content analysis stopped at the configured document limit.' });
  snapshot.warnings.push(...warnings);
  return { analyzed, warnings };
}

module.exports = { analyzeDocuments };
