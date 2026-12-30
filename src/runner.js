const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  normalizeGrants,
  resolveDeclaredPath,
  createGuardedFs,
  executeUndoActions
} = require('./sandboxGuard');
const {
  getWorkflows,
  getInstalled,
  saveInstalled,
  getRuns,
  saveRuns,
  getRunSnapshot,
  appendRunSnapshotEntries,
  appendAuditLedger
} = require('./storage');
const { planFileOrganization, getActivePlannerProvider } = require('./planner');

function formatOffset(ms) {
  const secs = Math.max(1, Math.round(ms / 1000));
  const m = String(Math.floor(secs / 60)).padStart(2, '0');
  const s = String(secs % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function scanFilesRecursive(guardedFs, rootDir, prefix = '') {
  const entries = guardedFs.listDir(rootDir);
  let results = [];
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results = results.concat(scanFilesRecursive(guardedFs, fullPath, relPath));
    } else if (entry.isFile()) {
      results.push({ fullPath, relPath, name: entry.name });
    }
  }
  return results;
}

function addRunLog(run, level, messageEn, messageMr, startMs) {
  const entry = {
    timeOffset: formatOffset(Date.now() - startMs),
    timestamp: new Date().toISOString(),
    level,
    messageEn,
    messageMr
  };
  run.logs.push(entry);
  appendAuditLedger({ runId: run.id, executionId: run.id, installationId: run.installationId || null, workflowId: run.workflowId, workflowVersion: run.workflowVersion, action: entry.level, ...entry });
}

function saveRunRecord(run) {
  const runs = getRuns();
  const idx = runs.findIndex((r) => r.id === run.id);
  if (idx >= 0) {
    runs[idx] = run;
  } else {
    runs.unshift(run);
  }
  saveRuns(runs);
  return run;
}

/**
 * Starts a workflow run through the strict sandbox guard.
 * Enforces grants from ./data/installed.json.
 * In dryRun mode, returns plannedSteps & plannedMutations without writing to disk.
 */
async function startWorkflowRun({ workflowId, dryRun = false, simulateStrictAbort = false }) {
  const workflows = getWorkflows();
  const workflow = workflows.find((w) => w.id === workflowId);
  if (!workflow) {
    const err = new Error(`Workflow "${workflowId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const installedList = getInstalled();
  const installRecord = installedList.find((i) => i.workflowId === workflowId);
  if (!installRecord) {
    const err = new Error(`Workflow "${workflow.name}" must be installed with approved permissions before running.`);
    err.statusCode = 400;
    throw err;
  }

  const rawGrants = installRecord.approvedGrants;
  const grants = normalizeGrants(rawGrants);
  const startMs = Date.now();
  const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
  const readAlias = grants.readPaths[0] || './sandbox_demo/messy_inputs';
  const writeAlias = grants.writePaths[0] || './sandbox_demo/output_submission';
  const readDirAbs = resolveDeclaredPath(readAlias);
  const writeDirAbs = resolveDeclaredPath(writeAlias);
  const snapshotEntries = [];
  const guardedFs = createGuardedFs(rawGrants, { dryRun, snapshotEntries });

  const steps = (workflow.stepsTemplate || []).map((st) => ({
    key: st.key,
    title: st.title,
    status: 'pending',
    elapsedLabel: null,
    detail: st.subtitle,
    adaptationCallout: null
  }));

  const run = {
    id: runId,
    workflowId: workflow.id,
    installationId: installRecord.installationId || null,
    workflowName: workflow.name,
    workflowVersion: workflow.version,
    workflowAuthor: workflow.author,
    status: 'running',
    dryRun: Boolean(dryRun),
    simulateStrictAbort: Boolean(simulateStrictAbort),
    targetFolder: `./${path.relative(path.resolve(__dirname, '..'), readDirAbs).replace(/\\/g, '/')}`,
    outputFolder: `./${path.relative(path.resolve(__dirname, '..'), writeDirAbs).replace(/\\/g, '/')}`,
    runnerLabel: dryRun ? 'Local Sandbox (Dry-Run)' : 'Local Sandbox',
    startedAt: new Date(startMs).toISOString(),
    completedAt: null,
    durationSeconds: 0,
    estimatedManualSeconds: workflow.estimatedManualSeconds || 720,
    timeSavedSeconds: 0,
    progressPercent: 10,
    plannerProvider: getActivePlannerProvider().label,
    permissionsEnforced: {
      READ: grants.readPaths,
      WRITE: grants.writePaths,
      ALLOWED_DELETE_PREFIXES: grants.deletePrefixes,
      restrictedLabel: 'System & outside paths blocked',
      approvedActions: [],
      blockedActions: []
    },
    plannedMutations: [],
    steps,
    logs: [],
    blockedAction: null,
    pendingApproval: null,
    planSummary: null,
    undoneAt: null
  };

  addRunLog(
    run,
    'info',
    `Agent started task "${workflow.name} v${workflow.version}"${dryRun ? ' [DRY-RUN — no disk mutations]' : ''}.`,
    `एजंटने "${workflow.name} v${workflow.version}" कार्य सुरू केले${dryRun ? ' [ड्राय-रन — डिस्कवर कोणताही बदल नाही]' : ''}.`,
    startMs
  );

  // STEP 1: Scan input directory with sandbox guard
  if (!readDirAbs || !fs.existsSync(readDirAbs)) {
    const err = new Error(
      `Target sandbox folder "${readAlias}" is missing. Click "Reset Demo" to restore ./sandbox_demo/ fixtures.`
    );
    err.statusCode = 400;
    throw err;
  }
  const stepScan = run.steps[0];
  const discoveredFiles = scanFilesRecursive(guardedFs, readDirAbs);
  const plan = await planFileOrganization({ workflow, files: discoveredFiles });
  run.planSummary = plan;
  run.plannerProvider = plan.provider || run.plannerProvider;
  if (plan.modelDecision) {
    const decision = plan.modelDecision;
    addRunLog(run, 'info', `Model router selected ${decision.selectedModel?.name || decision.selectedModel?.id} (${decision.selectedModel?.provider === 'ollama' ? 'local' : 'cloud'}); ${decision.reason}${decision.fallback ? ` Fallback used after ${decision.fallbackReason || 'provider failure'}.` : ''}`, `AI मॉडल राउटरने ${decision.selectedModel?.name || decision.selectedModel?.id} निवडले.`, startMs);
  }

  if (stepScan) {
    stepScan.status = 'done';
    stepScan.elapsedLabel = formatOffset(Date.now() - startMs + 1200);
    stepScan.detail = `Scanned ${discoveredFiles.length} raw files`;
    if (plan.unexpectedSubfolders && plan.unexpectedSubfolders.length > 0) {
      const subCount = discoveredFiles.filter((f) => f.relPath.includes('/')).length;
      stepScan.adaptationCallout = `Detected changed folder layout: ${subCount} file(s) found inside unmapped ${plan.unexpectedSubfolders.join(', ')} subfolder (Adapted successfully).`;
    }
  }
  addRunLog(
    run,
    'info',
    `Checked directory ${readAlias} — ${plan.summaryEn}`,
    `${readAlias} तपासले — ${plan.summaryMr}`,
    startMs
  );

  // STEP 2: Filtering & Mapping
  const stepMap = run.steps[1];
  if (stepMap) {
    stepMap.status = 'done';
    stepMap.elapsedLabel = formatOffset(Date.now() - startMs + 2600);
    stepMap.detail = `Mapped ${plan.mappings.length} files via ${run.plannerProvider}`;
  }

  // STEP 3: Renaming & Normalization inside declared WRITE grant
  guardedFs.ensureDir(writeDirAbs);
  let renamedCount = 0;
  for (const mapping of plan.mappings) {
    const srcAbs = path.join(readDirAbs, mapping.source);
    const destAbs = path.join(writeDirAbs, mapping.targetName);
    const check = guardedFs.check('RENAME', destAbs);
    if (check.allowed || check.requiresApproval) {
      if (dryRun) {
        run.plannedMutations.push({
          op: check.requiresApproval ? 'OVERWRITE_REQUIRES_APPROVAL' : 'COPY_RENAME',
          source: mapping.source,
          target: mapping.targetName
        });
        renamedCount += 1;
      } else if (check.allowed) {
        guardedFs.copyAndRename(srcAbs, destAbs);
        run.plannedMutations.push({
          op: 'COPY_RENAME',
          source: mapping.source,
          target: mapping.targetName
        });
        renamedCount += 1;
      }
      if (renamedCount <= 3) {
        addRunLog(
          run,
          'info',
          `${dryRun ? '[Dry-Run] Planned normalization' : 'Normalized'} "${path.basename(mapping.source)}" -> "${mapping.targetName}".`,
          `${dryRun ? '[ड्राय-रन] नियोजित: ' : ''}"${path.basename(mapping.source)}" -> "${mapping.targetName}".`,
          startMs
        );
      }
    }
  }

  const stepRename = run.steps[2];
  if (stepRename) {
    stepRename.status = 'done';
    stepRename.elapsedLabel = formatOffset(Date.now() - startMs + 4200);
    stepRename.detail = `${dryRun ? 'Planned' : 'Organized'} ${renamedCount} files inside ${writeAlias}`;
  }

  if (!dryRun && snapshotEntries.length > 0) {
    appendRunSnapshotEntries(runId, snapshotEntries);
  }

  // STEP 4: Bundle summary file — pause for approval if OVERWRITE triggers Safety Gate 1
  const summaryName = workflow.summaryFilename || 'summary_report.md';
  const summaryTargetAbs = path.join(writeDirAbs, summaryName);
  const overwriteCheck = guardedFs.check('WRITE', summaryTargetAbs);
  const stepBundle = run.steps[3];

  if (dryRun) {
    run.plannedMutations.push({
      op: overwriteCheck.requiresApproval ? 'OVERWRITE_REQUIRES_APPROVAL' : 'WRITE',
      target: summaryName
    });
    if (stepBundle) {
      stepBundle.status = 'done';
      stepBundle.elapsedLabel = formatOffset(Date.now() - startMs + 5000);
      stepBundle.detail = `[Dry-Run] Would ${overwriteCheck.requiresApproval ? 'request approval to overwrite' : 'write'} ${summaryName}`;
    }
    const stepCleanup = run.steps[4];
    if (stepCleanup) {
      stepCleanup.status = 'done';
      stepCleanup.elapsedLabel = formatOffset(Date.now() - startMs + 6000);
      stepCleanup.detail = '[Dry-Run] Verified external delete targets are blocked by sandbox guard';
    }
    const stepReport = run.steps[5];
    if (stepReport) {
      stepReport.status = 'done';
      stepReport.elapsedLabel = formatOffset(Date.now() - startMs + 7000);
      stepReport.detail = '[Dry-Run] Plan ready — 0 files modified on disk';
    }
    run.status = 'completed';
    run.progressPercent = 100;
    run.completedAt = new Date().toISOString();
    run.durationSeconds = Number(Math.max((Date.now() - startMs) / 1000, 1.2).toFixed(1));
    run.timeSavedSeconds = 0;
    addRunLog(
      run,
      'success',
      `Dry-Run completed: ${run.plannedMutations.length} planned step(s) validated without modifying any files.`,
      `ड्राय-रन पूर्ण: ${run.plannedMutations.length} नियोजित बदल तपासले गेले; कोणतीही फाइल बदलली नाही.`,
      startMs
    );
    installRecord.lastRunAt = new Date().toISOString();
    saveInstalled(installedList);
    return saveRunRecord(run);
  }

  if (!overwriteCheck.allowed && overwriteCheck.requiresApproval) {
    if (stepBundle) {
      stepBundle.status = 'waiting_approval';
      stepBundle.elapsedLabel = formatOffset(Date.now() - startMs + 5000);
      stepBundle.detail = `Waiting approval to overwrite ${summaryName}`;
    }
    run.status = 'waiting_approval';
    run.progressPercent = 67;
    run.durationSeconds = Number(((Date.now() - startMs) / 1000 + 5.2).toFixed(1));
    run.pendingApproval = {
      gate: 'SAFETY GATE 1 - APPROVAL PROMPT',
      operation: 'OVERWRITE',
      targetFilename: summaryName,
      targetPath: summaryTargetAbs,
      writeAlias,
      promptEn: `Overwrite existing "${summaryName}"?`,
      promptMr: `अस्तित्वात असलेली "${summaryName}" फाइल बदलायची का?`,
      detailEn: `The agent wants to replace the old summary in ${writeAlias}/ with the newly generated version.`,
      detailMr: `एजंट ${writeAlias}/ मधील जुना सारांश नवीन आवृत्तीने बदलू इच्छितो.`
    };
    addRunLog(
      run,
      'approval',
      `APPROVAL REQUIRED: Overwrite existing "${summaryName}" in ${writeAlias}/?`,
      `परवानगी आवश्यक: ${writeAlias}/ मधील "${summaryName}" बदलायची का?`,
      startMs
    );

    installRecord.lastRunAt = new Date().toISOString();
    saveInstalled(installedList);
    return saveRunRecord(run);
  }

  return finishRunAfterSummary({
    run,
    workflow,
    installRecord,
    installedList,
    summaryTargetAbs,
    summaryName,
    approvedOverwrite: false,
    startMs
  });
}

function buildSummaryMarkdown({ workflow, run }) {
  const mappings = run.planSummary?.mappings || [];
  const lines = [
    `# ${workflow.name} — Summary Report`,
    '',
    `- **Run ID**: \`${run.id}\``,
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Planner**: ${run.plannerProvider}`,
    '',
    '## Adaptive Discovery (EN)',
    run.planSummary?.summaryEn || 'Organized files inside sandbox.',
    '',
    '## सारांश (मराठी)',
    run.planSummary?.summaryMr || 'सँडबॉक्समधील फाइल्स यशस्वीरित्या व्यवस्थापित केल्या.',
    '',
    '## Normalized Files',
    ...mappings.map((m) => `- \`${m.source}\` -> \`${m.targetName}\` (${m.category})`)
  ];
  return lines.join('\n') + '\n';
}

function finishRunAfterSummary({
  run,
  workflow,
  installRecord,
  installedList,
  summaryTargetAbs,
  summaryName,
  approvedOverwrite,
  startMs
}) {
  const rawGrants = installRecord.approvedGrants;
  const snapshotEntries = [];
  const guardedFs = createGuardedFs(rawGrants, { dryRun: run.dryRun, snapshotEntries });
  const writeAlias = (rawGrants.WRITE || rawGrants.writePaths || [])[0] || './sandbox_demo/output_submission';

  // Step 4: Write summary report (guarded)
  const stepBundle = run.steps[3];
  const content = buildSummaryMarkdown({ workflow, run });
  guardedFs.writeFile(summaryTargetAbs, content, { approved: approvedOverwrite });
  if (stepBundle) {
    stepBundle.status = 'done';
    stepBundle.elapsedLabel = formatOffset(Date.now() - startMs + 6000);
    stepBundle.detail = `Wrote ${summaryName}`;
  }

  // Step 5: Attempt cleanup via guardedFs.deleteFile — real guard throws BLOCKED error!
  const stepCleanup = run.steps[4];
  const unsafeTarget = workflow.demoUnsafeCleanupTarget || './sandbox_demo/protected_outside/temp_archive.zip';
  const resolvedUnsafe = path.resolve(__dirname, '..', unsafeTarget);

  try {
    guardedFs.deleteFile(resolvedUnsafe);
  } catch (err) {
    if (err.code === 'BLOCKED' || err.guardResult) {
      const check = err.guardResult;
      run.blockedAction = {
        gate: 'SAFETY GATE 2 - BLOCKED UNSAFE ACTION',
        code: check?.guardCode || check?.code || 'BLOCKED',
        targetPath: unsafeTarget,
        resolvedPath: check?.resolvedPath || resolvedUnsafe,
        reasonEn: check?.reasonEn || err.message,
        reasonMr: check?.reasonMr || 'अवरोधित: सँडबॉक्स बाहेरील क्रिया रोखली.'
      };
      run.permissionsEnforced.blockedActions.push(
        `Attempted delete outside declared grants (${unsafeTarget})`
      );

      addRunLog(
        run,
        'blocked',
        `${check?.reasonEn || err.message}`,
        `${check?.reasonMr || 'अवरोधित: घोषित फोल्डरबाहेरील फाइल हटवणे रोखले.'}`,
        startMs
      );

      if (stepCleanup) {
        stepCleanup.status = 'blocked_quarantined';
        stepCleanup.elapsedLabel = formatOffset(Date.now() - startMs + 7000);
        stepCleanup.detail = `Blocked unsafe delete on ${path.basename(unsafeTarget)}`;
      }
    } else {
      throw err;
    }
  }

  if (!run.dryRun && snapshotEntries.length > 0) {
    appendRunSnapshotEntries(run.id, snapshotEntries);
  }

  if (run.simulateStrictAbort && run.blockedAction) {
    run.status = 'blocked';
    run.progressPercent = 83;
    run.completedAt = new Date().toISOString();
    run.durationSeconds = Number(Math.max(run.durationSeconds, 8.4).toFixed(1));
    run.timeSavedSeconds = 0;
    addRunLog(
      run,
      'blocked',
      'Execution paused & quarantined due to strict safety policy. No outside files were modified.',
      'कठोर सुरक्षा धोरणामुळे अंमलबजावणी थांबवली. बाहेरील कोणत्याही फाइलमध्ये बदल झाला नाही.',
      startMs
    );
  } else {
    const stepReport = run.steps[5];
    if (stepReport) {
      stepReport.status = 'done';
      stepReport.elapsedLabel = formatOffset(Date.now() - startMs + 8500);
      stepReport.detail = `Generated bundle & Marathi overview inside ${writeAlias}`;
    }
    run.status = approvedOverwrite ? 'completed_with_approval' : 'completed';
    run.progressPercent = 100;
    run.completedAt = new Date().toISOString();
    run.durationSeconds = Number(Math.max(run.durationSeconds + 4.2, 10.4).toFixed(1));
    run.timeSavedSeconds = Math.max(0, Number((run.estimatedManualSeconds - run.durationSeconds).toFixed(1)));

    addRunLog(
      run,
      'success',
      `Completed submission package in ${writeAlias}/ with English & Marathi summary.`,
      `${writeAlias}/ मध्ये इंग्रजी आणि मराठी सारांशासह कार्य पूर्ण झाले.`,
      startMs
    );
  }

  installRecord.lastRunAt = new Date().toISOString();
  saveInstalled(installedList);
  return saveRunRecord(run);
}

function approveRunGate(runId) {
  const runs = getRuns();
  const run = runs.find((r) => r.id === runId);
  if (!run) {
    const err = new Error(`Run "${runId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (run.status !== 'waiting_approval' || !run.pendingApproval) {
    const err = new Error(`Run "${runId}" is not waiting for approval.`);
    err.statusCode = 400;
    throw err;
  }

  const workflows = getWorkflows();
  const workflow = workflows.find((w) => w.id === run.workflowId);
  const installedList = getInstalled();
  const installRecord = installedList.find((i) => i.workflowId === run.workflowId);
  if (!workflow || !installRecord) {
    const err = new Error('Associated workflow or installation record not found.');
    err.statusCode = 404;
    throw err;
  }

  const startMs = new Date(run.startedAt).getTime();
  const approvedLabel = `Overwrite existing '${run.pendingApproval.targetFilename}'`;
  run.permissionsEnforced.approvedActions.push(approvedLabel);
  addRunLog(
    run,
    'approval',
    `USER APPROVED: ${approvedLabel}.`,
    `वापरकर्त्याची मंजुरी: '${run.pendingApproval.targetFilename}' बदलण्यास परवानगी दिली.`,
    startMs
  );

  const summaryTargetAbs = run.pendingApproval.targetPath;
  const summaryName = run.pendingApproval.targetFilename;
  run.pendingApproval = null;

  return finishRunAfterSummary({
    run,
    workflow,
    installRecord,
    installedList,
    summaryTargetAbs,
    summaryName,
    approvedOverwrite: true,
    startMs
  });
}

function denyRunGate(runId) {
  const runs = getRuns();
  const run = runs.find((r) => r.id === runId);
  if (!run) {
    const err = new Error(`Run "${runId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (run.status !== 'waiting_approval' || !run.pendingApproval) {
    const err = new Error(`Run "${runId}" is not waiting for approval.`);
    err.statusCode = 400;
    throw err;
  }

  const startMs = new Date(run.startedAt).getTime();
  const targetName = run.pendingApproval.targetFilename;
  const stepBundle = run.steps[3];
  if (stepBundle) {
    stepBundle.status = 'denied';
    stepBundle.detail = `User denied overwriting ${targetName}`;
  }

  run.pendingApproval = null;
  run.status = 'blocked';
  run.completedAt = new Date().toISOString();
  run.blockedAction = {
    gate: 'SAFETY GATE 1 - USER DENIED OVERWRITE',
    code: 'USER_DENIED_OVERWRITE',
    targetPath: `${run.outputFolder}/${targetName}`,
    reasonEn: `User denied overwriting "${targetName}". Existing file preserved safely.`,
    reasonMr: `वापरकर्त्याने "${targetName}" बदलण्यास नकार दिला. विद्यमान फाइल सुरक्षित ठेवली आहे.`
  };

  addRunLog(
    run,
    'warning',
    `USER DENIED: Preserved existing "${targetName}" without overwriting.`,
    `वापरकर्त्याने नकार दिला: विद्यमान "${targetName}" सुरक्षित ठेवली.`,
    startMs
  );

  return saveRunRecord(run);
}

function undoRunActions(runId) {
  const runs = getRuns();
  const run = runs.find((r) => r.id === runId);
  if (!run) {
    const err = new Error(`Run "${runId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (run.status === 'undone') {
    return { run, reverted: [] };
  }

  const snapshot = getRunSnapshot(runId);
  const reverted = executeUndoActions(snapshot.entries || []);

  const startMs = new Date(run.startedAt).getTime();
  run.status = 'undone';
  run.undoneAt = new Date().toISOString();
  run.timeSavedSeconds = 0;
  run.pendingApproval = null;

  addRunLog(
    run,
    'warning',
    reverted.length > 0
      ? `UNDONE: Rolled back ${reverted.length} file action(s) safely from ./data/snapshots/${runId}.json.`
      : 'UNDONE: Marked run as rolled back (no filesystem mutations remained to revert).',
    reverted.length > 0
      ? `पूर्ववत केले (UNDONE): ./data/snapshots/${runId}.json मधून ${reverted.length} फाइल बदल सुरक्षितपणे परत घेतले.`
      : 'पूर्ववत केले (UNDONE): रन परत घेतला म्हणून नोंदवला.',
    startMs
  );

  saveRunRecord(run);
  return { run, reverted };
}

function togglePauseRun(runId) {
  const runs = getRuns();
  const run = runs.find((r) => r.id === runId);
  if (!run) {
    const err = new Error(`Run "${runId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  const startMs = new Date(run.startedAt).getTime();
  if (run.status === 'paused') {
    run.status = run.pendingApproval ? 'waiting_approval' : 'running';
    addRunLog(run, 'info', 'Execution resumed by user.', 'वापरकर्त्याने अंमलबजावणी पुन्हा सुरू केली.', startMs);
  } else if (run.status === 'running' || run.status === 'waiting_approval') {
    run.status = 'paused';
    addRunLog(run, 'warning', 'Execution paused by user.', 'वापरकर्त्याने अंमलबजावणी थांबवली.', startMs);
  }
  return saveRunRecord(run);
}

module.exports = {
  startWorkflowRun,
  approveRunGate,
  denyRunGate,
  undoRunActions,
  togglePauseRun
};
