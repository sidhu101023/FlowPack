'use strict';

const crypto = require('crypto');
const path = require('path');
const { validatePlan } = require('./actionSchema');
const { selectToolForAction } = require('./toolSelector');
const { parseJsonObject } = require('./requestUnderstanding');
const { actionSignature, isRepeatedFailure } = require('./limits');

function slugifyFolder(label) {
  return String(label || 'General')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'General';
}

function classifyCollegeFile(file) {
  const name = String(file.name || '').toLowerCase();
  const labels = (file.semanticLabels || []).filter(Boolean);
  const evidence = String(file.classificationEvidence || '').toLowerCase();
  const combined = `${name} ${evidence} ${labels.join(' ').toLowerCase()}`;

  if (file.size === 0) return { subject: 'Empty_Files', confidence: 1, reason: 'Zero-byte empty file detected during environment inspection.' };
  if (/(?:^|[^a-z0-9])(coa|computer\s*organization|architecture)(?:[^a-z0-9]|$)/.test(combined)) return { subject: 'COA', confidence: 0.9, reason: 'Filename or document content references COA / Computer Organization.' };
  if (/(?:^|[^a-z0-9])(python|py)(?:[^a-z0-9]|$)/.test(combined)) return { subject: 'Python', confidence: 0.9, reason: 'Filename or document content references Python.' };
  if (/(?:^|[^a-z0-9])(excel|xlsx|spreadsheet|practical)(?:[^a-z0-9]|$)/.test(combined) || file.extension === '.xlsx') return { subject: 'Excel_Data', confidence: 0.85, reason: 'Spreadsheet format or Excel reference detected.' };
  if (/(?:^|[^a-z0-9])c(?:[^a-z0-9]|$)|c_language|c_programming|lab1_c/.test(combined)) return { subject: 'C_Programming', confidence: 0.88, reason: 'Filename or document content references C Programming.' };
  if (labels.length && (file.confidence || 0) >= 0.5) return { subject: slugifyFolder(labels[0]), confidence: file.confidence, reason: `Matched semantic classification label "${labels[0]}".` };
  if (/(?:^|[^a-z0-9])(presentation|ppt)(?:[^a-z0-9]|$)/.test(combined) || file.extension === '.pptx') return { subject: 'Presentations', confidence: 0.65, reason: 'Presentation file extension detected.' };
  return { subject: 'Review_Needed', confidence: 0.2, reason: 'Insufficient evidence to classify confidently; preserved for review.' };
}

function makeUniqueDestination(destDir, file, usedDestinations, duplicateNameSet) {
  const ext = path.extname(file.name);
  const stem = path.basename(file.name, ext).replace(/\s+/g, '_');
  const parentTag = slugifyFolder(path.basename(path.posix.dirname(file.path || '')));
  let candidateName = `${stem}${ext}`;
  const isDuplicate = duplicateNameSet.has(file.name.toLowerCase());
  if (isDuplicate && parentTag && parentTag !== '.') {
    candidateName = `${stem}_${parentTag}${ext}`;
  }
  let candidate = path.posix.join(destDir, candidateName);
  let counter = 2;
  while (usedDestinations.has(candidate.toLowerCase())) {
    candidateName = `${stem}_${parentTag}_${counter}${ext}`;
    candidate = path.posix.join(destDir, candidateName);
    counter += 1;
  }
  usedDestinations.add(candidate.toLowerCase());
  return candidate;
}

function normRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function buildCollegeOrganizerActions({ inspection, destRoot, maxActions }) {
  const actions = [];
  const files = inspection.files || [];
  const duplicateNameSet = new Set((inspection.duplicateFilenames || []).map((item) => item.name.toLowerCase()));
  const existingDestSet = new Set((inspection.destinationState?.existingFiles || []).map((item) => normRelPath(item.path)));
  const usedDestinations = new Set();
  const folderActionIds = new Map();
  const classificationRecords = [];
  const skippedConflicts = [];

  const ensureFolder = (folderPath, desc) => {
    const key = normRelPath(folderPath);
    if (folderActionIds.has(key)) return folderActionIds.get(key);
    const id = `act-mkdir-${folderActionIds.size + 1}`;
    folderActionIds.set(key, id);
    actions.push({
      actionId: id,
      actionType: 'CREATE_FOLDER',
      description: desc || `Create destination folder ${folderPath}`,
      toolName: 'create_folder',
      parameters: { path: folderPath },
      dependencies: [],
      expectedResult: { type: 'directory_exists', path: folderPath },
      riskLevel: 'medium',
      requiresApproval: false,
      status: 'pending'
    });
    return id;
  };

  ensureFolder(destRoot, `Ensure output directory ${destRoot} exists`);

  const copyBudget = Math.max(0, maxActions - 12);
  let copiedCount = 0;

  for (const file of files) {
    if (copiedCount >= copyBudget) break;
    const classification = classifyCollegeFile(file);
    const subjectFolder = path.posix.join(destRoot, classification.subject);
    const folderId = ensureFolder(subjectFolder, `Ensure category folder ${classification.subject} exists`);
    const targetPath = makeUniqueDestination(subjectFolder, file, usedDestinations, duplicateNameSet);

    if (existingDestSet.has(normRelPath(targetPath))) {
      skippedConflicts.push({ source: file.path, destination: targetPath, reason: 'Destination already exists; preserved without overwrite.' });
      classificationRecords.push({ source: file.path, category: classification.subject, destination: targetPath, status: 'conflict_preserved', reason: classification.reason });
      continue;
    }

    const copyId = `act-copy-${copiedCount + 1}`;
    actions.push({
      actionId: copyId,
      actionType: 'COPY_FILE',
      description: `Copy ${file.name} into ${classification.subject} (${classification.reason})`,
      toolName: 'copy_file',
      parameters: { source: file.path, destination: targetPath },
      dependencies: [folderId],
      expectedResult: { type: 'file_copied', source: file.path, destination: targetPath },
      riskLevel: 'medium',
      requiresApproval: false,
      status: 'pending',
      rationale: classification.reason
    });
    classificationRecords.push({ source: file.path, category: classification.subject, destination: targetPath, status: 'planned_copy', confidence: classification.confidence, reason: classification.reason, empty: file.size === 0, duplicateName: duplicateNameSet.has(file.name.toLowerCase()) });
    copiedCount += 1;
  }

  const reportLines = [
    '# College Submission Organization Report',
    '',
    `- Source files inspected: ${files.length}`,
    `- Empty files detected: ${inspection.counts.emptyFiles}`,
    `- Duplicate filename groups: ${inspection.counts.duplicateFilenameGroups}`,
    `- Duplicate content groups: ${inspection.counts.duplicateContentGroups}`,
    `- Existing destination conflicts preserved: ${skippedConflicts.length}`,
    '',
    '## Classification Plan',
    ...classificationRecords.map((rec) => `- \`${rec.source}\` -> \`${rec.destination}\` [${rec.category}] (${rec.status})${rec.empty ? ' [EMPTY]' : ''}${rec.duplicateName ? ' [DUPLICATE_NAME]' : ''}`)
  ];
  if (inspection.duplicateFilenames?.length) {
    reportLines.push('', '## Duplicate Filenames Detected');
    for (const dup of inspection.duplicateFilenames) {
      reportLines.push(`- \`${dup.name}\`: ${dup.paths.map((p) => `\`${p}\``).join(', ')}`);
    }
  }
  if (inspection.emptyFiles?.length) {
    reportLines.push('', '## Empty Files Detected');
    for (const ef of inspection.emptyFiles) {
      reportLines.push(`- \`${ef.path}\``);
    }
  }

  const reportPath = path.posix.join(destRoot, 'organization_report.txt');
  const existingReport = existingDestSet.has(normRelPath(reportPath));
  const copyIds = actions.filter((a) => a.actionType === 'COPY_FILE').map((a) => a.actionId);
  const finalReportPath = existingReport ? path.posix.join(destRoot, `organization_report_${Date.now()}.txt`) : reportPath;

  const reportId = 'act-report-org';
  actions.push({
    actionId: reportId,
    actionType: 'GENERATE_REPORT',
    description: `Generate organization report at ${finalReportPath}`,
    toolName: 'generate_report',
    parameters: { path: finalReportPath, content: reportLines.join('\n') + '\n' },
    dependencies: copyIds.length ? copyIds.slice(-3) : [folderActionIds.get(normRelPath(destRoot))],
    expectedResult: { type: 'report_generated', path: finalReportPath },
    riskLevel: existingReport ? 'high' : 'medium',
    requiresApproval: false,
    status: 'pending'
  });

  actions.push({
    actionId: 'act-verify-report',
    actionType: 'VERIFY_FILE',
    description: `Verify organization report exists and is non-empty at ${finalReportPath}`,
    toolName: 'verify_file_state',
    parameters: { path: finalReportPath, expectType: 'file', nonEmpty: true },
    dependencies: [reportId],
    expectedResult: { type: 'file_verified', path: finalReportPath },
    riskLevel: 'low',
    requiresApproval: false,
    status: 'pending'
  });

  return actions;
}

function buildWeeklyReportActions({ inspection, destRoot, request }) {
  const actions = [];
  const files = inspection.files || [];
  const extCounts = inspection.extensionCounts || {};
  const existingDestSet = new Set((inspection.destinationState?.existingFiles || []).map((item) => normRelPath(item.path)));

  const folderId = 'act-mkdir-reports';
  actions.push({
    actionId: folderId,
    actionType: 'CREATE_FOLDER',
    description: `Ensure reports directory ${destRoot} exists`,
    toolName: 'create_folder',
    parameters: { path: destRoot },
    dependencies: [],
    expectedResult: { type: 'directory_exists', path: destRoot },
    riskLevel: 'medium',
    requiresApproval: false,
    status: 'pending'
  });

  const readIds = [];
  for (const file of files.slice(0, 5)) {
    if (file.format === 'supported' && file.size > 0) {
      const readId = `act-read-${readIds.length + 1}`;
      actions.push({
        actionId: readId,
        actionType: 'READ_FILE',
        description: `Inspect content of ${file.name} for weekly digest`,
        toolName: file.extension === '.pdf' || file.extension === '.docx' || file.extension === '.xlsx' || file.extension === '.pptx' ? 'read_document' : 'read_text_file',
        parameters: { path: file.path },
        dependencies: [],
        expectedResult: { type: 'file_read', path: file.path },
        riskLevel: 'low',
        requiresApproval: false,
        status: 'pending'
      });
      readIds.push(readId);
    }
  }

  const lines = [
    '# Weekly Progress Summary Report',
    '',
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Request**: ${request?.objective || 'Weekly progress summary'}`,
    `- **Workspace**: ${inspection.workspace}`,
    `- **Total Files Inspected**: ${files.length}`,
    `- **Supported Files**: ${inspection.counts.supportedFiles}`,
    `- **Unsupported Files**: ${inspection.counts.unsupportedFiles}`,
    `- **Empty Files**: ${inspection.counts.emptyFiles}`,
    `- **Duplicate Filename Groups**: ${inspection.counts.duplicateFilenameGroups}`,
    '',
    '## File Breakdown by Extension',
    ...Object.entries(extCounts).map(([ext, count]) => `- \`${ext}\`: ${count}`),
    '',
    '## Inspected Deliverables',
    ...files.slice(0, 100).map((f) => `- \`${f.relativePath || f.name}\` (${f.size} bytes)${f.size === 0 ? ' — EMPTY' : ''}`)
  ];
  if (inspection.emptyFiles?.length) {
    lines.push('', '## Empty Files Requiring Attention', ...inspection.emptyFiles.map((f) => `- \`${f.path}\``));
  }
  if (inspection.duplicateFilenames?.length) {
    lines.push('', '## Duplicate Filenames Detected', ...inspection.duplicateFilenames.map((d) => `- \`${d.name}\`: ${d.paths.join(', ')}`));
  }
  lines.push(
    '',
    '## सारांश (मराठी)',
    `एकूण ${files.length} फाइल्स तपासल्या गेल्या. ${inspection.counts.emptyFiles} रिकाम्या फाइल्स आणि ${inspection.counts.duplicateFilenameGroups} डुप्लिकेट नावे आढळली.`
  );

  const defaultReportPath = path.posix.join(destRoot, 'weekly_summary.md');
  const reportExists = existingDestSet.has(normRelPath(defaultReportPath));
  const reportPath = reportExists ? path.posix.join(destRoot, `weekly_summary_${Date.now()}.md`) : defaultReportPath;

  const reportId = 'act-report-weekly';
  actions.push({
    actionId: reportId,
    actionType: 'GENERATE_REPORT',
    description: reportExists
      ? `Existing weekly_summary.md detected; generate non-conflicting digest at ${reportPath}`
      : `Generate weekly progress digest at ${reportPath}`,
    toolName: 'generate_report',
    parameters: { path: reportPath, content: lines.join('\n') + '\n' },
    dependencies: [folderId, ...readIds],
    expectedResult: { type: 'report_generated', path: reportPath },
    riskLevel: 'medium',
    requiresApproval: false,
    status: 'pending'
  });

  actions.push({
    actionId: 'act-verify-weekly',
    actionType: 'VERIFY_FILE',
    description: `Verify generated weekly summary at ${reportPath}`,
    toolName: 'verify_file_state',
    parameters: { path: reportPath, expectType: 'file', nonEmpty: true },
    dependencies: [reportId],
    expectedResult: { type: 'file_verified', path: reportPath },
    riskLevel: 'low',
    requiresApproval: false,
    status: 'pending'
  });

  return actions;
}

function buildGenericActions({ request, inspection, destRoot }) {
  const actions = [];
  const ops = request?.requiredOperations || [];
  const sourceRoot = request?.sourcePaths?.[0] || inspection.roots?.[0]?.path;
  const files = inspection.files || [];
  const usedDestinations = new Set();
  const duplicateNameSet = new Set((inspection.duplicateFilenames || []).map((item) => item.name.toLowerCase()));

  if (ops.includes('SEARCH_FILES') && sourceRoot) {
    const keyword = (request.rawInstruction.match(/(?:search|find|locate)\s+(?:for\s+)?["']?([a-zA-Z0-9._-]+)["']?/i) || [])[1] || '';
    if (keyword) {
      actions.push({
        actionId: 'act-search-1',
        actionType: 'SEARCH_FILES',
        description: `Search files in ${sourceRoot} matching "${keyword}"`,
        toolName: 'search_files',
        parameters: { path: sourceRoot, query: keyword, search_content: true },
        dependencies: [],
        expectedResult: { type: 'search_completed', path: sourceRoot, query: keyword },
        riskLevel: 'low',
        requiresApproval: false,
        status: 'pending'
      });
    }
  }

  if (ops.includes('READ_FILE')) {
    for (const file of files.filter((f) => f.format === 'supported' && f.size > 0).slice(0, 5)) {
      actions.push({
        actionId: `act-read-${actions.length + 1}`,
        actionType: 'READ_FILE',
        description: `Read supported file ${file.name}`,
        toolName: ['.pdf', '.docx', '.xlsx', '.pptx'].includes(file.extension) ? 'read_document' : 'read_text_file',
        parameters: { path: file.path },
        dependencies: [],
        expectedResult: { type: 'file_read', path: file.path },
        riskLevel: 'low',
        requiresApproval: false,
        status: 'pending'
      });
    }
  }

  if (ops.includes('CREATE_FOLDER') && destRoot) {
    actions.push({
      actionId: 'act-mkdir-dest',
      actionType: 'CREATE_FOLDER',
      description: `Ensure destination directory ${destRoot} exists`,
      toolName: 'create_folder',
      parameters: { path: destRoot },
      dependencies: [],
      expectedResult: { type: 'directory_exists', path: destRoot },
      riskLevel: 'medium',
      requiresApproval: false,
      status: 'pending'
    });
  }

  if (ops.includes('COPY_FILE') && destRoot && files.length) {
    const dep = actions.find((a) => a.actionId === 'act-mkdir-dest')?.actionId;
    for (const file of files.slice(0, 15)) {
      const extFolder = file.extension ? file.extension.replace(/^\./, '').toUpperCase() : 'Other';
      const targetDir = path.posix.join(destRoot, extFolder);
      const targetPath = makeUniqueDestination(targetDir, file, usedDestinations, duplicateNameSet);
      actions.push({
        actionId: `act-copy-${actions.length + 1}`,
        actionType: 'COPY_FILE',
        description: `Copy ${file.name} to ${extFolder}/`,
        toolName: 'copy_file',
        parameters: { source: file.path, destination: targetPath },
        dependencies: dep ? [dep] : [],
        expectedResult: { type: 'file_copied', source: file.path, destination: targetPath },
        riskLevel: 'medium',
        requiresApproval: false,
        status: 'pending'
      });
    }
  }

  if (ops.includes('GENERATE_REPORT') && destRoot) {
    const reportPath = path.posix.join(destRoot, `flowpack_report_${Date.now()}.md`);
    const content = [
      '# FlowPack Execution Report',
      '',
      `- Request: ${request.objective}`,
      `- Files inspected: ${files.length}`,
      `- Empty files: ${inspection.counts.emptyFiles}`,
      `- Duplicate filename groups: ${inspection.counts.duplicateFilenameGroups}`,
      '',
      '## Files',
      ...files.slice(0, 100).map((f) => `- \`${f.path}\` (${f.size} bytes)`)
    ].join('\n') + '\n';
    const rId = `act-report-${actions.length + 1}`;
    actions.push({
      actionId: rId,
      actionType: 'GENERATE_REPORT',
      description: `Generate summary report at ${reportPath}`,
      toolName: 'generate_report',
      parameters: { path: reportPath, content },
      dependencies: [],
      expectedResult: { type: 'report_generated', path: reportPath },
      riskLevel: 'medium',
      requiresApproval: false,
      status: 'pending'
    });
    actions.push({
      actionId: `act-verify-${actions.length + 1}`,
      actionType: 'VERIFY_FILE',
      description: `Verify report exists at ${reportPath}`,
      toolName: 'verify_file_state',
      parameters: { path: reportPath, expectType: 'file', nonEmpty: true },
      dependencies: [rId],
      expectedResult: { type: 'file_verified', path: reportPath },
      riskLevel: 'low',
      requiresApproval: false,
      status: 'pending'
    });
  }

  if (!actions.length && sourceRoot) {
    actions.push({
      actionId: 'act-list-1',
      actionType: 'SEARCH_FILES',
      description: `List contents of ${sourceRoot}`,
      toolName: 'list_files',
      parameters: { path: sourceRoot, recursive: true },
      dependencies: [],
      expectedResult: { type: 'directory_listed', path: sourceRoot },
      riskLevel: 'low',
      requiresApproval: false,
      status: 'pending'
    });
  }

  return actions;
}

function buildDeterministicAdaptivePlan({ request, inspection, workflow, grants, limits, version = 1 }) {
  const destRoot = request?.destinationPaths?.[0] || grants?.WRITE?.[0] || './sandbox_demo/output_submission';
  let actions;
  if (workflow?.id === 'college-submission-organizer') {
    actions = buildCollegeOrganizerActions({ inspection, destRoot, maxActions: limits?.maxActionCount || 40 });
  } else if (workflow?.id === 'weekly-progress-report') {
    actions = buildWeeklyReportActions({ inspection, destRoot, request });
  } else {
    actions = buildGenericActions({ request, inspection, destRoot });
  }

  return {
    planId: `plan-${crypto.randomUUID().slice(0, 8)}`,
    version,
    objective: request?.objective || 'Automated workflow execution',
    source: 'deterministic_adaptive',
    createdAt: new Date().toISOString(),
    actions
  };
}

async function generateDynamicPlan({ request, inspection, workflow = null, registry, grants, modelAdapter = null, limits, version = 1, allowDeterministicFallback = true, priorFailure = null }) {
  let modelDecision = null;
  let plan = null;
  let validation = null;

  if (modelAdapter) {
    const toolList = registry ? registry.list().map((t) => t.name) : [];
    const prompt = [
      'You are FlowPack dynamic planning engine. Return ONLY valid JSON.',
      'Never generate JavaScript, shell commands, or unregistered tool names.',
      'Never overwrite or delete existing files without approval.',
      `Registered tools: ${JSON.stringify(toolList)}`,
      `Request: ${JSON.stringify({ objective: request.objective, sourcePaths: request.sourcePaths, destinationPaths: request.destinationPaths, requiredOperations: request.requiredOperations, restrictions: request.restrictions })}`,
      `Inspected environment metadata (no raw file bodies): ${JSON.stringify(inspection.summary)}`,
      priorFailure ? `Prior failure to recover from: ${JSON.stringify(priorFailure)}` : '',
      'JSON schema: {"actions": [{"actionId": string, "actionType": "CREATE_FOLDER|READ_FILE|SEARCH_FILES|COPY_FILE|MOVE_FILE|RENAME_FILE|DELETE_FILE|GENERATE_REPORT|VERIFY_FILE|CUSTOM_REGISTERED_TOOL", "description": string, "toolName": string, "parameters": object, "dependencies": string[], "expectedResult": object|string, "riskLevel": "low|medium|high|critical", "requiresApproval": boolean}]}'
    ].filter(Boolean).join('\n');

    const modelResult = await modelAdapter.invoke({
      taskType: 'AGENTIC_PLANNING',
      prompt,
      localOnly: request?.restrictions?.includes('local_only'),
      complexity: 'HIGH'
    });
    modelDecision = modelResult.decision;

    if (modelResult.success && modelResult.response) {
      const parsed = parseJsonObject(modelResult.response);
      if (parsed && Array.isArray(parsed.actions)) {
        const candidatePlan = {
          planId: `plan-${crypto.randomUUID().slice(0, 8)}`,
          version,
          objective: request.objective,
          source: 'model',
          createdAt: new Date().toISOString(),
          actions: parsed.actions.map((action, index) => ({
            ...action,
            actionId: action.actionId || `act-m-${index + 1}`,
            status: 'pending',
            dependencies: Array.isArray(action.dependencies) ? action.dependencies : []
          }))
        };
        const candidateValidation = validatePlan(candidatePlan, { registry, grants, limits });
        if (candidateValidation.valid) {
          plan = candidateValidation.plan;
          validation = candidateValidation;
        } else {
          modelDecision = {
            ...modelDecision,
            planRejected: true,
            rejectionErrors: candidateValidation.errors
          };
          if (!allowDeterministicFallback) {
            return { plan: candidatePlan, validation: candidateValidation, planningSource: 'model', modelDecision };
          }
        }
      } else {
        modelDecision = { ...modelDecision, planRejected: true, rejectionErrors: [{ code: 'INVALID_PLAN_JSON', message: 'Model response did not contain a valid JSON actions array.' }] };
        if (!allowDeterministicFallback) {
          return {
            plan: null,
            validation: { valid: false, errors: modelDecision.rejectionErrors, warnings: [] },
            planningSource: 'model',
            modelDecision
          };
        }
      }
    } else if (!allowDeterministicFallback) {
      return {
        plan: null,
        validation: { valid: false, errors: [{ code: modelResult.error?.code || 'NO_MODEL_AVAILABLE', message: modelResult.error?.message || 'No model available for planning.' }], warnings: [] },
        planningSource: 'none',
        modelDecision
      };
    }
  }

  if (!plan) {
    const adaptive = buildDeterministicAdaptivePlan({ request, inspection, workflow, grants, limits, version });
    validation = validatePlan(adaptive, { registry, grants, limits });
    plan = validation.plan || adaptive;
    if (!modelDecision) {
      modelDecision = { mode: 'deterministic_adaptive', usedModel: false, available: false, reason: 'No model adapter configured; used deterministic environment-driven planner.' };
    }
  }

  return {
    plan,
    validation,
    planningSource: plan.source,
    modelDecision
  };
}

function findDependentActionIds(actions, rootActionId) {
  const affected = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const action of actions) {
      if (affected.has(action.actionId) || action.actionId === rootActionId) continue;
      if ((action.dependencies || []).some((dep) => dep === rootActionId || affected.has(dep))) {
        affected.add(action.actionId);
        changed = true;
      }
    }
  }
  return [...affected];
}

function nonCollidingPath(originalPath, suffix) {
  const dir = path.posix.dirname(originalPath);
  const ext = path.extname(originalPath);
  const stem = path.basename(originalPath, ext);
  return path.posix.join(dir, `${stem}_${suffix}${ext}`);
}

/**
 * Dynamically analyzes an action failure and produces a safe, validated alternative plan.
 * Never silently deletes or overwrites files, and never repeats the exact same failed action.
 */
async function replanAfterFailure({ currentPlan, failedAction, observation, failedSignatures = {}, registry, grants, limits, replanAttempt = 1 }) {
  const category = observation?.failureCategory || 'EXECUTION_ERROR';
  const actions = currentPlan.actions.map((a) => ({ ...a, dependencies: [...(a.dependencies || [])] }));
  const targetIndex = actions.findIndex((a) => a.actionId === failedAction.actionId);
  const affectedDependents = findDependentActionIds(actions, failedAction.actionId);
  let strategy = 'skip_branch';
  let explanation = '';
  const insertedActions = [];

  if (targetIndex < 0) {
    return { replanned: false, strategy: 'none', explanation: 'Failed action not found in current plan.', plan: currentPlan, validation: { valid: false, errors: [{ code: 'ACTION_NOT_FOUND', message: 'Failed action missing.' }] } };
  }

  if (category === 'DESTINATION_EXISTS' && ['COPY_FILE', 'MOVE_FILE', 'RENAME_FILE', 'GENERATE_REPORT'].includes(failedAction.actionType)) {
    const destKey = failedAction.actionType === 'GENERATE_REPORT' ? 'path' : 'destination';
    const currentDest = failedAction.parameters?.[destKey];
    if (currentDest) {
      const altDest = nonCollidingPath(currentDest, `alt_${replanAttempt}`);
      const candidate = {
        ...failedAction,
        actionId: `${failedAction.actionId}-replan-${replanAttempt}`,
        description: `${failedAction.description} (avoided collision -> ${altDest})`,
        parameters: { ...failedAction.parameters, [destKey]: altDest },
        status: 'pending',
        requiresApproval: false
      };
      if (!isRepeatedFailure(failedSignatures, candidate, limits)) {
        actions[targetIndex].status = 'replanned';
        insertedActions.push(candidate);
        for (const depId of affectedDependents) {
          const dep = actions.find((a) => a.actionId === depId);
          if (dep) dep.dependencies = dep.dependencies.map((d) => d === failedAction.actionId ? candidate.actionId : d);
        }
        strategy = 'rename_non_colliding_destination';
        explanation = `Destination "${currentDest}" already exists; preserved existing file and replanned to write "${altDest}".`;
      }
    }
  } else if (category === 'DUPLICATE_FILENAME' && ['COPY_FILE', 'MOVE_FILE', 'RENAME_FILE'].includes(failedAction.actionType)) {
    const currentDest = failedAction.parameters?.destination;
    if (currentDest) {
      const hashTag = crypto.createHash('sha1').update(String(failedAction.parameters?.source || Date.now())).digest('hex').slice(0, 6);
      const altDest = nonCollidingPath(currentDest, `dup_${hashTag}`);
      const candidate = {
        ...failedAction,
        actionId: `${failedAction.actionId}-dedup-${replanAttempt}`,
        description: `Resolve duplicate filename using ${altDest}`,
        parameters: { ...failedAction.parameters, destination: altDest },
        status: 'pending'
      };
      if (!isRepeatedFailure(failedSignatures, candidate, limits)) {
        actions[targetIndex].status = 'replanned';
        insertedActions.push(candidate);
        for (const depId of affectedDependents) {
          const dep = actions.find((a) => a.actionId === depId);
          if (dep) dep.dependencies = dep.dependencies.map((d) => d === failedAction.actionId ? candidate.actionId : d);
        }
        strategy = 'disambiguate_duplicate_filename';
        explanation = `Duplicate filename conflict; replanned with deterministic disambiguated target "${altDest}".`;
      }
    }
  } else if ((category === 'TOOL_UNAVAILABLE' || category === 'UNSUPPORTED_FORMAT') && failedAction.actionType === 'READ_FILE') {
    const altSelection = selectToolForAction({
      action: { ...failedAction, toolName: '' },
      registry,
      grants,
      excludedTools: [failedAction.toolName]
    });
    if (altSelection.selected) {
      const candidate = {
        ...failedAction,
        actionId: `${failedAction.actionId}-tool-${replanAttempt}`,
        description: `Fallback inspection via ${altSelection.toolName} for ${failedAction.parameters?.path}`,
        toolName: altSelection.toolName,
        parameters: altSelection.parameters,
        status: 'pending'
      };
      if (!isRepeatedFailure(failedSignatures, candidate, limits)) {
        actions[targetIndex].status = 'replanned';
        insertedActions.push(candidate);
        for (const depId of affectedDependents) {
          const dep = actions.find((a) => a.actionId === depId);
          if (dep) dep.dependencies = dep.dependencies.map((d) => d === failedAction.actionId ? candidate.actionId : d);
        }
        strategy = 'substitute_registered_tool';
        explanation = `Tool "${failedAction.toolName}" unavailable/unsupported; switched to registered tool "${altSelection.toolName}".`;
      }
    }
  } else if (category === 'VERIFICATION_FAILED' && failedAction.actionType === 'CREATE_FOLDER' && failedAction.parameters?.path) {
    // Re-check once only if different approach isn't available; otherwise skip branch safely
    strategy = 'skip_branch';
    explanation = `Folder verification failed for "${failedAction.parameters.path}". Skipping dependent actions safely.`;
  }

  if (!insertedActions.length) {
    // Safe fallback: mark failed action & its dependents skipped so unrelated actions can safely continue.
    actions[targetIndex].status = 'skipped';
    for (const depId of affectedDependents) {
      const dep = actions.find((a) => a.actionId === depId);
      if (dep && dep.status === 'pending') dep.status = 'skipped';
    }
    strategy = strategy === 'skip_branch' ? 'skip_branch' : 'skip_unrecoverable_action';
    explanation = explanation || `Action "${failedAction.actionId}" failed (${category}: ${observation?.reason || 'unknown'}). Skipped action and ${affectedDependents.length} dependent action(s) to continue safely without repeating the failed action.`;
  }

  const nextActions = [...actions.slice(0, targetIndex + 1), ...insertedActions, ...actions.slice(targetIndex + 1)];
  const revisedPlan = {
    ...currentPlan,
    planId: `plan-${crypto.randomUUID().slice(0, 8)}`,
    version: Number(currentPlan.version || 1) + 1,
    source: 'replan',
    createdAt: new Date().toISOString(),
    actions: nextActions
  };

  // Validate only active (non-replanned, non-skipped) inserted actions + overall graph integrity
  const validation = validatePlan(revisedPlan, { registry, grants, limits });
  // Ensure none of the inserted actions match a previously failed signature
  for (const ins of insertedActions) {
    if (isRepeatedFailure(failedSignatures, ins, limits)) {
      return {
        replanned: false,
        strategy: 'blocked_repeat',
        explanation: `Blocked replan because action signature ${actionSignature(ins)} already failed.`,
        plan: currentPlan,
        validation: { valid: false, errors: [{ code: 'REPEATED_FAILED_ACTION', message: 'Cannot repeat identical failed action without change.' }] }
      };
    }
  }

  return {
    replanned: validation.valid,
    strategy,
    explanation,
    affectedDependents,
    insertedActions: insertedActions.map((a) => a.actionId),
    plan: validation.valid ? validation.plan : currentPlan,
    validation
  };
}

module.exports = {
  classifyCollegeFile,
  buildDeterministicAdaptivePlan,
  generateDynamicPlan,
  replanAfterFailure,
  findDependentActionIds
};
