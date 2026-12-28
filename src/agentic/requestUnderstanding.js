'use strict';

const { z } = require('zod');
const { resolveDeclaredPath } = require('../sandboxGuard');

const ModelUnderstandingSchema = z.object({
  objective: z.string().min(1).max(500).optional(),
  requiredOperations: z.array(z.string()).max(20).optional(),
  restrictions: z.array(z.string()).max(20).optional(),
  expectedFinalState: z.string().max(500).optional(),
  ambiguities: z.array(z.string()).max(10).optional(),
  missingInformation: z.array(z.string()).max(10).optional()
}).passthrough();

const OPERATION_RULES = [
  { type: 'DELETE_FILE', pattern: /\b(delete|remove|trash|erase|purge)\b/i },
  { type: 'MOVE_FILE', pattern: /\b(move|relocate|transfer)\b/i },
  { type: 'RENAME_FILE', pattern: /\b(rename|normalize\s+name|standardize\s+name)\b/i },
  { type: 'COPY_FILE', pattern: /\b(copy|duplicate|backup|organize|organise|sort|categoriz|classif)\b/i },
  { type: 'CREATE_FOLDER', pattern: /\b(create\s+folder|make\s+folder|mkdir|new\s+folder|group\s+into|by\s+subject|by\s+type|organize|organise)\b/i },
  { type: 'GENERATE_REPORT', pattern: /\b(report|summary|digest|spreadsheet|excel|xlsx|pdf|docx|log|weekly\s+progress)\b/i },
  { type: 'SEARCH_FILES', pattern: /\b(search|find|locate|look\s+for|match)\b/i },
  { type: 'READ_FILE', pattern: /\b(read|inspect|analy[sz]e|extract|parse|review|check\s+content)\b/i },
  { type: 'VERIFY_FILE', pattern: /\b(verify|confirm|validate|ensure|check\s+result|double[- ]check)\b/i }
];

function extractExplicitPaths(instruction) {
  const found = [];
  const matches = String(instruction || '').match(/(?:\.\/)?(?:sandbox_demo|workspace)(?:\/[a-zA-Z0-9._-]+)+/g) || [];
  for (const m of matches) {
    const clean = m.replace(/[.,;:'")]+$/, '');
    if (!found.includes(clean)) found.push(clean);
  }
  return found;
}

function detectRestrictions(instruction) {
  const text = String(instruction || '');
  const restrictions = [];
  if (/\b(preserve|keep|do not delete|don't delete|without deleting|leave original|copy only|never delete)\b/i.test(text)) {
    restrictions.push('preserve_originals');
    restrictions.push('no_delete');
  }
  if (/\b(do not overwrite|don't overwrite|never overwrite|no overwrite|avoid collision|avoid overwriting|skip existing)\b/i.test(text)) {
    restrictions.push('no_overwrite');
  }
  if (/\b(local only|offline|do not send to cloud|no cloud)\b/i.test(text)) {
    restrictions.push('local_only');
  }
  if (/\b(dry[- ]?run|preview only|simulate|plan only)\b/i.test(text)) {
    restrictions.push('dry_run');
  }
  if (/\b(duplicate|duplicates)\b/i.test(text)) {
    restrictions.push('flag_duplicates');
  }
  return [...new Set(restrictions)];
}

function detectOperations(instruction, workflow = null) {
  const ops = [];
  const text = String(instruction || '');
  for (const rule of OPERATION_RULES) {
    if (rule.pattern.test(text) && !ops.includes(rule.type)) ops.push(rule.type);
  }
  if (workflow?.id === 'college-submission-organizer') {
    for (const op of ['READ_FILE', 'CREATE_FOLDER', 'COPY_FILE', 'GENERATE_REPORT', 'VERIFY_FILE']) {
      if (!ops.includes(op)) ops.push(op);
    }
  } else if (workflow?.id === 'weekly-progress-report') {
    for (const op of ['READ_FILE', 'GENERATE_REPORT', 'VERIFY_FILE']) {
      if (!ops.includes(op)) ops.push(op);
    }
  }
  if (!ops.includes('VERIFY_FILE') && ops.some((op) => ['CREATE_FOLDER', 'COPY_FILE', 'MOVE_FILE', 'RENAME_FILE', 'DELETE_FILE', 'GENERATE_REPORT'].includes(op))) {
    ops.push('VERIFY_FILE');
  }
  return ops;
}

function buildExpectedFinalState(operations, sourcePaths, destinationPaths, restrictions) {
  const parts = [];
  if (operations.includes('COPY_FILE')) parts.push(`Files from ${sourcePaths.join(', ') || 'authorized source'} copied into organized structure under ${destinationPaths.join(', ') || 'authorized destination'}.`);
  if (operations.includes('MOVE_FILE')) parts.push(`Requested files moved to ${destinationPaths.join(', ') || 'authorized destination'}.`);
  if (operations.includes('RENAME_FILE')) parts.push('Requested files renamed safely while preserving extensions.');
  if (operations.includes('DELETE_FILE')) parts.push('Explicitly approved files moved to recoverable trash.');
  if (operations.includes('GENERATE_REPORT')) parts.push('Requested report generated and verified on disk.');
  if (operations.includes('READ_FILE') || operations.includes('SEARCH_FILES')) parts.push('Inspected findings reported accurately from actual tool outputs.');
  if (restrictions.includes('preserve_originals')) parts.push('Original source files preserved unchanged.');
  if (restrictions.includes('no_overwrite')) parts.push('Existing destination files preserved without silent overwrite.');
  if (!parts.length) parts.push('Requested workspace inspection completed accurately.');
  return parts.join(' ');
}

function parseJsonObject(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try { return JSON.parse(candidate); } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
    }
    return null;
  }
}

async function understandRequest({ instruction, readPaths = [], writePaths = [], workflow = null, targetPath = null, modelAdapter = null, localOnly = false }) {
  const rawInstruction = String(instruction || '').trim();
  const ambiguities = [];
  const missingInformation = [];

  if (!rawInstruction) {
    missingInformation.push('A natural-language request instruction is required.');
  }

  const explicitPaths = extractExplicitPaths(rawInstruction);
  const declaredSources = [...new Set([...(targetPath ? [targetPath] : []), ...readPaths.filter(Boolean)])];
  const declaredDestinations = [...new Set(writePaths.filter(Boolean))];

  // Never invent paths: only retain paths explicitly provided by caller or explicitly in text that resolve safely.
  const sourcePaths = declaredSources.length ? declaredSources : explicitPaths.filter((p) => Boolean(resolveDeclaredPath(p))).slice(0, 1);
  const destinationPaths = declaredDestinations.length ? declaredDestinations : explicitPaths.filter((p) => !sourcePaths.includes(p) && Boolean(resolveDeclaredPath(p))).slice(0, 1);

  const requiredOperations = detectOperations(rawInstruction, workflow);
  const restrictions = detectRestrictions(rawInstruction);
  if (localOnly && !restrictions.includes('local_only')) restrictions.push('local_only');

  const isMutating = requiredOperations.some((op) => ['CREATE_FOLDER', 'COPY_FILE', 'MOVE_FILE', 'RENAME_FILE', 'DELETE_FILE', 'GENERATE_REPORT'].includes(op));
  if (!sourcePaths.length) {
    missingInformation.push('Source path is missing. Specify an authorized input folder or file.');
  }
  if (isMutating && !destinationPaths.length) {
    missingInformation.push('Destination path is missing. Specify an authorized output folder.');
  }
  if (requiredOperations.includes('MOVE_FILE') && requiredOperations.includes('COPY_FILE') && restrictions.includes('preserve_originals')) {
    ambiguities.push('Request mentions both moving and preserving originals; copy will be required unless you confirm moving.');
  }
  if (/\b(delete|remove)\b/i.test(rawInstruction) && !/\b(do not delete|don't delete|without deleting|never delete|preserve)\b/i.test(rawInstruction)) {
    if (/\b(some|old|unwanted|unused|junk|temp)\b/i.test(rawInstruction) && !explicitPaths.length) {
      ambiguities.push('Deletion target is ambiguous. Specify which exact file(s) may be moved to recoverable trash.');
    }
  }
  if (/\b(organize|organise|sort)\b/i.test(rawInstruction) && !workflow && !/\b(subjects?|semesters?|types?|extensions?|dates?|categor(?:y|ies)|folders?|names?|projects?|structure)\b/i.test(rawInstruction)) {
    ambiguities.push('Organization criteria is unspecified (e.g., by file type, subject, or folder structure).');
  }

  let modelDecision = { mode: 'deterministic', usedModel: false, reason: modelAdapter ? 'model not invoked for simple request' : 'no model adapter configured' };
  let objective = rawInstruction || 'Unspecified task';
  let expectedFinalState = buildExpectedFinalState(requiredOperations, sourcePaths, destinationPaths, restrictions);

  if (modelAdapter && rawInstruction && !missingInformation.length) {
    const prompt = [
      'Analyze this FlowPack automation request and return ONLY valid JSON.',
      'Do NOT invent file paths or user requirements. Do NOT include executable code.',
      `Workflow: ${workflow ? workflow.name : 'General'}`,
      `Authorized source paths: ${JSON.stringify(sourcePaths)}`,
      `Authorized destination paths: ${JSON.stringify(destinationPaths)}`,
      `User request: ${JSON.stringify(rawInstruction)}`,
      'JSON schema: {"objective": string, "requiredOperations": string[], "restrictions": string[], "expectedFinalState": string, "ambiguities": string[], "missingInformation": string[]}'
    ].join('\n');
    const modelOutcome = await modelAdapter.invoke({
      taskType: 'INTENT_CLASSIFICATION',
      prompt,
      localOnly: restrictions.includes('local_only')
    });
    modelDecision = modelOutcome.decision || modelDecision;
    if (modelOutcome.success && modelOutcome.response) {
      const parsed = ModelUnderstandingSchema.safeParse(parseJsonObject(modelOutcome.response));
      if (parsed.success) {
        if (parsed.data.objective) objective = parsed.data.objective;
        if (parsed.data.expectedFinalState) expectedFinalState = parsed.data.expectedFinalState;
        for (const r of parsed.data.restrictions || []) {
          if (typeof r === 'string' && r.trim() && !restrictions.includes(r.trim())) restrictions.push(r.trim());
        }
        for (const a of parsed.data.ambiguities || []) {
          if (typeof a === 'string' && a.trim() && !ambiguities.includes(a.trim())) ambiguities.push(a.trim());
        }
        for (const m of parsed.data.missingInformation || []) {
          if (typeof m === 'string' && m.trim() && !missingInformation.includes(m.trim())) missingInformation.push(m.trim());
        }
      } else {
        modelDecision = { ...modelDecision, parseError: 'Model returned invalid structured JSON; retained deterministic extraction.' };
      }
    }
  }

  const clarificationQuestions = [...missingInformation, ...ambiguities];
  return {
    objective,
    rawInstruction,
    workflowId: workflow?.id || null,
    workflowName: workflow?.name || null,
    sourcePaths,
    destinationPaths,
    requiredOperations,
    restrictions,
    expectedFinalState,
    ambiguities,
    missingInformation,
    needsClarification: missingInformation.length > 0 || (ambiguities.length > 0 && !workflow),
    clarificationQuestions,
    modelDecision
  };
}

module.exports = {
  understandRequest,
  extractExplicitPaths,
  detectRestrictions,
  detectOperations,
  parseJsonObject
};
