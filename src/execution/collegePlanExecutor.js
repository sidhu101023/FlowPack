const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SANDBOX_ROOT,
  WORKSPACE_ROOT,
  isPathWithin,
  resolveDeclaredPath,
  resolveRealPath,
  isProtectedResource,
  checkPathPermission,
} = require('../sandboxGuard');
const {
  computeApprovalFingerprint,
  verifyApprovedOperationsMatch,
  validateOutputRoot,
} = require('../planning/collegePlanValidator');
const { executeSafeCopy } = require('./safeCopyExecutor');
const { readJournal, recoverJournalSafely } = require('./copyJournal');

function streamHashFileAsync(fileAbs) {
  return new Promise((resolve, reject) => {
    fs.promises.lstat(fileAbs).then((st) => {
      if (st.isSymbolicLink() || !st.isFile()) {
        return reject(Object.assign(new Error('Target is not a regular non-symlink file'), { code: 'NOT_REGULAR_FILE' }));
      }
      const hash = crypto.createHash('sha256');
      let size = 0;
      const stream = fs.createReadStream(fileAbs, { highWaterMark: 64 * 1024 });
      stream.on('data', (chunk) => {
        hash.update(chunk);
        size += chunk.length;
      });
      stream.on('error', reject);
      stream.on('end', () => resolve({ sha256: hash.digest('hex'), size, stat: st }));
      return undefined;
    }).catch(reject);
  });
}

function summarizeOperations(operations = []) {
  let totalCopyOperations = 0;
  let completedCopies = 0;
  let failedCopies = 0;
  let remainingCopies = 0;
  let cancelledCopies = 0;
  let recoveryRequiredCount = 0;
  let reviewCount = 0;
  let skippedCount = 0;
  let notProposedCount = 0;

  for (const op of operations) {
    if (op.operationType === 'COPY') {
      totalCopyOperations += 1;
      if (op.status === 'copied') completedCopies += 1;
      else if (op.status === 'failed') failedCopies += 1;
      else if (op.status === 'recovery_required') {
        failedCopies += 1;
        recoveryRequiredCount += 1;
      } else if (op.status === 'cancelled') cancelledCopies += 1;
      else remainingCopies += 1;
    } else if (op.operationType === 'REVIEW') {
      reviewCount += 1;
    } else if (op.operationType === 'SKIP') {
      skippedCount += 1;
    } else if (op.operationType === 'NOT_PROPOSED') {
      notProposedCount += 1;
    }
  }

  return {
    totalOperations: operations.length,
    totalCopyOperations,
    completedCopies,
    failedCopies,
    remainingCopies,
    cancelledCopies,
    recoveryRequiredCount,
    recoveryRequired: recoveryRequiredCount > 0,
    reviewCount,
    skippedCount,
    notProposedCount,
  };
}

function applySummaryCounts(execRecord) {
  const counts = summarizeOperations(execRecord.operations);
  return Object.assign(execRecord, counts, { updatedAt: new Date().toISOString() });
}

function buildInitialOperationRecord(op) {
  const isCopy = op.operationType === 'COPY';
  const preservedStatus = op.operationType === 'REVIEW'
    ? 'preserved_review'
    : (op.operationType === 'SKIP' ? 'preserved_skipped' : 'preserved_not_proposed');

  return {
    operationId: op.operationId,
    operationType: op.operationType,
    sourceRelativePath: op.sourceRelativePath,
    sourcePath: op.sourceMetadata?.sourcePath || op.sourceRelativePath,
    expectedSourceSha256: op.sourceMetadata?.sha256 || null,
    expectedSourceSize: op.sourceMetadata?.size ?? null,
    suggestedDestinationCategory: op.suggestedDestinationCategory || op.suggestedCategory || null,
    calculatedDestinationPath: op.calculatedDestinationPath || null,
    destinationAbsolutePath: null,
    status: isCopy ? 'pending' : preservedStatus,
    journalState: null,
    destinationSha256: null,
    bytesCopied: null,
    errorCode: null,
    errorMessage: null,
    reasoning: op.reasoning || '',
    warnings: Array.isArray(op.warnings) ? op.warnings : [],
    requiresUserReview: Boolean(op.requiresUserReview),
    startedAt: null,
    completedAt: null,
    undone: false,
  };
}

async function revalidateBeforeCopy({ task, opId, approvedDestRootAbs, resolveLiveGrantsForTask }) {
  if (!task) {
    return { ok: false, code: 'TASK_NOT_FOUND', reason: 'Execution task no longer exists.' };
  }
  if (task.planApproval?.status !== 'approved') {
    return {
      ok: false,
      code: 'PLAN_NOT_APPROVED',
      reason: `Plan approval is not active (status: ${task.planApproval?.status || 'none'}).`,
    };
  }

  const liveGrants = resolveLiveGrantsForTask(task);
  const actionPerms = liveGrants?.actionPermissions;
  if (!actionPerms || typeof actionPerms !== 'object' || actionPerms.copy !== true) {
    return { ok: false, code: 'COPY_PERMISSION_DENIED', reason: 'Installed workflow policy no longer allows copy.' };
  }

  const validatedPlan = task.organizationPlan?.validatedPlan;
  if (!validatedPlan?.operations) {
    return { ok: false, code: 'MISSING_VALIDATED_PLAN', reason: 'Validated organization plan is missing.' };
  }

  const opMatch = verifyApprovedOperationsMatch(task.planApproval.approvedOperations, validatedPlan.operations);
  if (!opMatch.matches) {
    return { ok: false, code: 'APPROVED_OPERATIONS_MISMATCH', reason: opMatch.reason };
  }

  const expectedApprovalFp = computeApprovalFingerprint({
    approvalId: task.planApproval.approvalId,
    approvedPlanId: validatedPlan.planId,
    planFingerprint: task.planApproval.planFingerprint,
    executionId: task.id,
    workflowId: task.workflowId || null,
    approvedOperations: task.planApproval.approvedOperations,
    grants: liveGrants,
  });
  if (expectedApprovalFp !== task.planApproval.approvalFingerprint) {
    return { ok: false, code: 'APPROVAL_FINGERPRINT_MISMATCH', reason: 'Approval fingerprint or live grants drifted before copy.' };
  }

  const outputRootCheck = validateOutputRoot(validatedPlan.outputRoot, liveGrants);
  if (!outputRootCheck.valid) {
    return { ok: false, code: outputRootCheck.code || 'INVALID_DESTINATION_ROOT', reason: outputRootCheck.reason };
  }

  const op = validatedPlan.operations.find((candidate) => candidate.operationId === opId);
  if (!op || op.operationType !== 'COPY') {
    return { ok: false, code: 'OPERATION_NOT_AUTHORIZED', reason: `Operation ${opId} is not an authorized COPY operation.` };
  }

  const srcAbs = resolveDeclaredPath(op.sourceMetadata?.sourcePath || '');
  const dstAbs = resolveDeclaredPath(op.calculatedDestinationPath || '');
  if (!srcAbs || !dstAbs) {
    return { ok: false, code: 'INVALID_OPERATION_PATH', reason: 'Trusted source or destination path could not be resolved.' };
  }

  const realSrc = resolveRealPath(srcAbs);
  const realDstRoot = resolveRealPath(approvedDestRootAbs);
  if (!isPathWithin(dstAbs, realDstRoot) && !isPathWithin(dstAbs, approvedDestRootAbs)) {
    return { ok: false, code: 'DESTINATION_OUTSIDE_ROOT', reason: 'Destination escapes approved destination root.' };
  }
  if (!isPathWithin(realSrc, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(realSrc, resolveRealPath(WORKSPACE_ROOT))) {
    return { ok: false, code: 'SOURCE_OUTSIDE_SANDBOX', reason: 'Source escapes sandbox/workspace boundaries.' };
  }

  const readPerm = checkPathPermission('READ', op.sourceMetadata.sourcePath, liveGrants);
  if (!readPerm.allowed) {
    return { ok: false, code: 'MISSING_READ_PERMISSION', reason: readPerm.reasonEn || 'Source outside READ grants.' };
  }
  const writePerm = checkPathPermission('WRITE', op.calculatedDestinationPath, liveGrants);
  if (!writePerm.allowed) {
    if (writePerm.code === 'APPROVAL_REQUIRED_OVERWRITE') {
      return { ok: false, code: 'DESTINATION_EXISTS', reason: `Destination already exists: ${op.calculatedDestinationPath}` };
    }
    return { ok: false, code: 'MISSING_WRITE_PERMISSION', reason: writePerm.reasonEn || 'Destination outside WRITE grants.' };
  }

  // Revalidate source file existence and live SHA-256 against approved plan metadata.
  if (!fs.existsSync(srcAbs)) {
    return { ok: false, code: 'SOURCE_NOT_FOUND', reason: `Source file missing on disk: ${op.sourceRelativePath}` };
  }
  let liveSource;
  try {
    liveSource = await streamHashFileAsync(srcAbs);
  } catch (err) {
    return { ok: false, code: 'SOURCE_UNREADABLE', reason: `Source check failed: ${err.message}` };
  }
  if (liveSource.sha256 !== op.sourceMetadata?.sha256 || liveSource.size !== op.sourceMetadata?.size) {
    return {
      ok: false,
      code: 'SOURCE_DRIFT_DETECTED',
      reason: `Source file changed since approval (${op.sourceRelativePath}).`,
    };
  }

  // Revalidate destination does not already exist.
  if (fs.existsSync(dstAbs)) {
    return { ok: false, code: 'DESTINATION_EXISTS', reason: `Destination already exists: ${op.calculatedDestinationPath}` };
  }

  return {
    ok: true,
    copyRequest: {
      executionId: task.id,
      approvedPlanId: validatedPlan.planId,
      approvalFingerprint: task.planApproval.approvalFingerprint,
      operationId: op.operationId,
      sourceAbsolutePath: srcAbs,
      sourceRelativePath: op.sourceRelativePath,
      expectedSourceSha256: op.sourceMetadata.sha256,
      expectedSourceSize: op.sourceMetadata.size,
      calculatedDestinationPath: dstAbs,
      approvedDestinationRoot: approvedDestRootAbs,
      grants: liveGrants,
    },
  };
}

function finalizeExecutionOutcome(execRecord, task, addEvent) {
  applySummaryCounts(execRecord);
  const now = new Date().toISOString();

  if (execRecord.cancelRequested && execRecord.status === 'cancelled') {
    execRecord.completedAt = now;
    task.status = 'cancelled';
    task.completedAt = now;
    task.finalResponse = `Execution cancelled between operations. ${execRecord.completedCopies} of ${execRecord.totalCopyOperations} copy operation(s) completed; ${execRecord.cancelledCopies} cancelled.`;
    addEvent(task, 'organization_execution_cancelled', task.finalResponse, {
      completedCopies: execRecord.completedCopies,
      cancelledCopies: execRecord.cancelledCopies,
      failedCopies: execRecord.failedCopies,
    });
    return;
  }

  if (execRecord.recoveryRequired) {
    execRecord.status = 'recovery_required';
    task.status = 'failed';
    task.completedAt = now;
    task.finalResponse = `Execution requires manual or journal recovery (${execRecord.recoveryRequiredCount} unresolved recovery item(s), ${execRecord.completedCopies} copied, ${execRecord.failedCopies} failed).`;
    addEvent(task, 'organization_execution_recovery_required', task.finalResponse, {
      completedCopies: execRecord.completedCopies,
      failedCopies: execRecord.failedCopies,
      recoveryRequiredCount: execRecord.recoveryRequiredCount,
    });
    return;
  }

  if (execRecord.failedCopies > 0 || execRecord.remainingCopies > 0) {
    execRecord.status = execRecord.completedCopies > 0 ? 'partial_failure' : 'failed';
    task.status = 'failed';
    task.completedAt = now;
    task.finalResponse = `Execution stopped with unresolved operations: ${execRecord.completedCopies} copied, ${execRecord.failedCopies} failed, ${execRecord.remainingCopies} remaining.`;
    addEvent(task, 'organization_execution_partial_failure', task.finalResponse, {
      completedCopies: execRecord.completedCopies,
      failedCopies: execRecord.failedCopies,
      remainingCopies: execRecord.remainingCopies,
    });
    return;
  }

  execRecord.status = 'completed';
  execRecord.completedAt = now;
  task.status = 'completed';
  task.completedAt = now;
  task.finalResponse = `Verified copy execution completed: ${execRecord.completedCopies} copied, ${execRecord.reviewCount} kept for review, ${execRecord.skippedCount} skipped.`;
  addEvent(task, 'organization_execution_completed', task.finalResponse, {
    completedCopies: execRecord.completedCopies,
    reviewCount: execRecord.reviewCount,
    skippedCount: execRecord.skippedCount,
    notProposedCount: execRecord.notProposedCount,
    outputRoot: execRecord.outputRoot,
  });
}

async function runCollegeExecutionLoop(taskId, deps, executorOptions = {}) {
  const { getTask, updateTask, addEvent, resolveLiveGrantsForTask, withTaskStateLocks, activeTasks } = deps;
  if (activeTasks.has(taskId)) return getTask(taskId);
  activeTasks.add(taskId);

  try {
    let loopDone = false;
    while (!loopDone) {
      let nextOp = null;
      let cancelTriggered = false;
      let approvedDestRootAbs = null;
      let journalPath = null;

      await withTaskStateLocks(taskId, async () => {
        const task = getTask(taskId);
        const exec = task?.organizationExecution;
        if (!task || !exec || exec.status !== 'running') {
          loopDone = true;
          return;
        }
        approvedDestRootAbs = exec.approvedDestinationRoot;
        journalPath = exec.journalPath;

        if (task.controlRequested === 'cancel' || exec.cancelRequested) {
          cancelTriggered = true;
          exec.cancelRequested = true;
          exec.status = 'cancelled';
          for (const entry of exec.operations) {
            if (entry.operationType === 'COPY' && entry.status === 'pending') {
              entry.status = 'cancelled';
              entry.errorCode = 'CANCELLED_BY_USER';
              entry.errorMessage = 'Execution cancelled before this copy operation started.';
            }
          }
          finalizeExecutionOutcome(exec, task, addEvent);
          updateTask(task);
          loopDone = true;
          return;
        }

        nextOp = exec.operations.find((entry) => entry.operationType === 'COPY' && entry.status === 'pending') || null;
        if (!nextOp) {
          finalizeExecutionOutcome(exec, task, addEvent);
          updateTask(task);
          loopDone = true;
          return;
        }

        nextOp.status = 'in_progress';
        nextOp.startedAt = new Date().toISOString();
        updateTask(task);
      });

      if (loopDone || cancelTriggered || !nextOp) break;

      const currentTask = getTask(taskId);
      const reval = await revalidateBeforeCopy({
        task: currentTask,
        opId: nextOp.operationId,
        approvedDestRootAbs,
        resolveLiveGrantsForTask,
      });

      let result;
      if (!reval.ok) {
        result = {
          ok: false,
          verified: false,
          state: 'failed',
          code: reval.code,
          message: reval.reason,
        };
      } else {
        result = await executeSafeCopy(reval.copyRequest, {
          journalPath,
          ...executorOptions,
        });
      }

      await withTaskStateLocks(taskId, async () => {
        const fresh = getTask(taskId);
        const exec = fresh?.organizationExecution;
        if (!fresh || !exec) {
          loopDone = true;
          return;
        }
        const entry = exec.operations.find((o) => o.operationId === nextOp.operationId);
        if (!entry) return;

        entry.completedAt = new Date().toISOString();
        if (result.ok === true && result.verified === true && result.state === 'committed') {
          entry.status = 'copied';
          entry.journalState = 'committed';
          entry.destinationAbsolutePath = result.calculatedDestinationPath;
          entry.destinationSha256 = result.destinationSha256;
          entry.bytesCopied = result.bytesCopied;
          entry.errorCode = null;
          entry.errorMessage = null;
          addEvent(fresh, 'organization_copy_succeeded', `Verified copy: ${entry.sourceRelativePath} → ${entry.calculatedDestinationPath}`, {
            operationId: entry.operationId,
            destinationSha256: entry.destinationSha256,
            bytesCopied: entry.bytesCopied,
          });
        } else {
          const needsRec = result.state === 'recovery_required' || result.code === 'JOURNAL_CORRUPTED';
          entry.status = needsRec ? 'recovery_required' : 'failed';
          entry.journalState = result.state || 'failed';
          entry.errorCode = result.code || 'COPY_FAILED';
          entry.errorMessage = result.message || 'Safe copy operation failed.';
          addEvent(fresh, 'organization_copy_failed', `Copy failed (${entry.errorCode}): ${entry.sourceRelativePath} — ${entry.errorMessage}`, {
            operationId: entry.operationId,
            errorCode: entry.errorCode,
            journalState: entry.journalState,
          });
        }
        applySummaryCounts(exec);
        updateTask(fresh);

        // If plan/approval drift invalidated the approval mid-run, fail remaining ops fail-closed rather than retrying.
        if (['PLAN_NOT_APPROVED', 'APPROVED_OPERATIONS_MISMATCH', 'APPROVAL_FINGERPRINT_MISMATCH', 'COPY_PERMISSION_DENIED'].includes(result.code)) {
          for (const rem of exec.operations) {
            if (rem.operationType === 'COPY' && rem.status === 'pending') {
              rem.status = 'failed';
              rem.errorCode = result.code;
              rem.errorMessage = `Aborted due to approval/permission invalidation: ${result.message}`;
            }
          }
          finalizeExecutionOutcome(exec, fresh, addEvent);
          updateTask(fresh);
          loopDone = true;
        }
      });
    }
    return getTask(taskId);
  } finally {
    activeTasks.delete(taskId);
  }
}

async function startCollegeExecution(taskId, deps, { background = true, executorOptions = {} } = {}) {
  const { getTask, updateTask, addEvent, getAuthorizedPlanOperations, withTaskStateLocks } = deps;

  // Full initial plan integrity & approval authorization before initializing execution.
  const authorized = await getAuthorizedPlanOperations(taskId);

  await withTaskStateLocks(taskId, async () => {
    const task = getTask(taskId);
    if (!task) throw Object.assign(new Error('Agent task not found.'), { statusCode: 404 });
    if (task.planApproval?.status !== 'approved') {
      throw Object.assign(new Error('Organization plan must be explicitly approved before execution.'), { statusCode: 409 });
    }
    if (task.organizationExecution?.status === 'running') {
      throw Object.assign(new Error('Organization execution is already running.'), { statusCode: 409 });
    }
    if (task.organizationExecution && ['completed', 'partial_failure', 'recovery_required', 'interrupted'].includes(task.organizationExecution.status)) {
      throw Object.assign(new Error(`Execution has already run (status: ${task.organizationExecution.status}).`), { statusCode: 409 });
    }

    const validatedPlan = task.organizationPlan.validatedPlan;
    const approvedDestRootAbs = resolveDeclaredPath(validatedPlan.outputRoot);
    if (!approvedDestRootAbs) {
      throw Object.assign(new Error('Approved output destination root could not be resolved.'), { statusCode: 400 });
    }
    const journalPath = path.join(approvedDestRootAbs, `.flowpack_exec_${task.id}.jsonl`);
    const now = new Date().toISOString();

    const opRecords = authorized.authorizedOperations.map(buildInitialOperationRecord);
    const execRecord = applySummaryCounts({
      executionId: task.id,
      approvedPlanId: authorized.approvedPlanId,
      planFingerprint: authorized.planFingerprint,
      approvalFingerprint: authorized.approvalFingerprint,
      outputRoot: validatedPlan.outputRoot,
      approvedDestinationRoot: approvedDestRootAbs,
      journalPath,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      cancelRequested: false,
      keepStatus: null,
      keptAt: null,
      undoStatus: null,
      undoneAt: null,
      undoReport: null,
      lastRecoveryAt: null,
      operations: opRecords,
    });

    task.organizationExecution = execRecord;
    task.status = 'running';
    task.controlRequested = null;
    addEvent(task, 'organization_execution_started', `Starting verified copy execution (${execRecord.totalCopyOperations} COPY, ${execRecord.reviewCount} REVIEW, ${execRecord.skippedCount} SKIP).`, {
      approvedPlanId: authorized.approvedPlanId,
      approvalFingerprint: authorized.approvalFingerprint,
      totalCopyOperations: execRecord.totalCopyOperations,
    });
    updateTask(task, { allowControlClear: true });
  });

  if (background) {
    setImmediate(() => runCollegeExecutionLoop(taskId, deps, executorOptions).catch(() => {}));
    return getTask(taskId);
  }
  return runCollegeExecutionLoop(taskId, deps, executorOptions);
}

async function cancelCollegeExecution(taskId, deps) {
  const { getTask, updateTask, addEvent, withTaskStateLocks, activeTasks } = deps;
  return withTaskStateLocks(taskId, async () => {
    const task = getTask(taskId);
    if (!task) throw Object.assign(new Error('Agent task not found.'), { statusCode: 404 });
    const exec = task.organizationExecution;
    if (!exec || exec.status !== 'running') {
      throw Object.assign(new Error('No running organization execution to cancel.'), { statusCode: 409 });
    }
    exec.cancelRequested = true;
    task.controlRequested = 'cancel';
    if (!activeTasks.has(taskId)) {
      exec.status = 'cancelled';
      for (const entry of exec.operations) {
        if (entry.operationType === 'COPY' && entry.status === 'pending') {
          entry.status = 'cancelled';
        }
      }
      finalizeExecutionOutcome(exec, task, addEvent);
    } else {
      addEvent(task, 'cancel_requested', 'Cancellation requested between copy operations; completed copies will be preserved.');
    }
    updateTask(task);
    return getTask(taskId);
  });
}

async function reconcileOrganizationExecution(taskId, deps) {
  const { getTask, updateTask, addEvent, withTaskStateLocks, activeTasks } = deps;
  return withTaskStateLocks(taskId, async () => {
    const task = getTask(taskId);
    const exec = task?.organizationExecution;
    if (!task || !exec) return task || null;
    if (activeTasks.has(taskId)) return task;
    if (!['running', 'recovery_required', 'interrupted'].includes(exec.status)) {
      return task;
    }

    const recovery = exec.journalPath
      ? await recoverJournalSafely(exec.journalPath)
      : { ok: true, recovered: [], invalidLines: [] };

    if (!recovery.ok) {
      exec.status = 'recovery_required';
      exec.recoveryRequired = true;
      exec.lastRecoveryAt = new Date().toISOString();
      task.status = 'failed';
      task.finalResponse = `Journal integrity failure detected (${recovery.code}): manual recovery required.`;
      addEvent(task, 'organization_execution_recovery_required', task.finalResponse, { code: recovery.code, invalidLines: recovery.invalidLines });
      updateTask(task);
      return getTask(taskId);
    }

    const journalState = exec.journalPath ? readJournal(exec.journalPath) : { latestByOperation: new Map() };
    for (const op of exec.operations) {
      if (op.operationType !== 'COPY') continue;
      const key = `${task.id}:${op.operationId}`;
      const jRec = journalState.latestByOperation.get(key);
      if (!jRec) {
        if (op.status === 'in_progress' || op.status === 'pending') {
          op.status = 'failed';
          op.errorCode = 'INTERRUPTED_BEFORE_JOURNAL_INTENT';
          op.errorMessage = 'Execution was interrupted before this copy started.';
        }
        continue;
      }
      op.journalState = jRec.state;
      if (jRec.state === 'committed') {
        op.status = 'copied';
        op.destinationAbsolutePath = op.destinationAbsolutePath || jRec.destinationPath || resolveDeclaredPath(op.calculatedDestinationPath);
        op.destinationSha256 = jRec.destinationSha256 || jRec.expectedSourceSha256;
        op.bytesCopied = jRec.destinationSize ?? jRec.expectedSourceSize ?? op.expectedSourceSize;
        op.errorCode = null;
        op.errorMessage = null;
      } else if (jRec.state === 'failed') {
        op.status = 'failed';
        op.errorCode = jRec.errorCode || 'COPY_FAILED';
        op.errorMessage = jRec.reason || 'Copy operation failed in journal.';
      } else if (jRec.state === 'recovery_required') {
        op.status = 'recovery_required';
        op.errorCode = jRec.errorCode || 'INTERRUPTED_COPY_OPERATION';
        op.errorMessage = jRec.reason || 'Interrupted operation requires manual recovery.';
      }
    }

    exec.lastRecoveryAt = new Date().toISOString();
    exec.status = 'interrupted';
    finalizeExecutionOutcome(exec, task, addEvent);
    updateTask(task);
    return getTask(taskId);
  });
}

async function keepOrganizationExecution(taskId, deps) {
  const { getTask, updateTask, addEvent, withTaskStateLocks } = deps;
  return withTaskStateLocks(taskId, async () => {
    const task = getTask(taskId);
    const exec = task?.organizationExecution;
    if (!task || !exec) throw Object.assign(new Error('No organization execution exists for this task.'), { statusCode: 404 });
    if (exec.keepStatus === 'kept') throw Object.assign(new Error('Execution output has already been kept.'), { statusCode: 409 });
    if (exec.undoStatus) throw Object.assign(new Error('Undone or partially undone executions cannot be kept.'), { statusCode: 409 });
    if (exec.status !== 'completed' || exec.failedCopies > 0 || exec.recoveryRequired || exec.remainingCopies > 0) {
      throw Object.assign(new Error('Keep is allowed only when all approved copy operations succeeded and verified.'), { statusCode: 409 });
    }

    for (const op of exec.operations) {
      if (op.operationType !== 'COPY') continue;
      if (op.status !== 'copied' || op.journalState !== 'committed' || !op.destinationSha256) {
        throw Object.assign(new Error(`Operation ${op.sourceRelativePath} is not in verified committed state.`), { statusCode: 409 });
      }
      const dstAbs = op.destinationAbsolutePath || resolveDeclaredPath(op.calculatedDestinationPath);
      if (!dstAbs || !fs.existsSync(dstAbs)) {
        throw Object.assign(new Error(`Copied destination missing prior to Keep: ${op.calculatedDestinationPath}`), { statusCode: 409 });
      }
      const hashed = await streamHashFileAsync(dstAbs);
      if (hashed.sha256 !== op.destinationSha256 || hashed.size !== op.bytesCopied) {
        throw Object.assign(new Error(`Copied destination changed or failed SHA-256 verification before Keep: ${op.calculatedDestinationPath}`), { statusCode: 409 });
      }
    }

    const keptAt = new Date().toISOString();
    exec.keepStatus = 'kept';
    exec.keptAt = keptAt;
    exec.updatedAt = keptAt;
    task.reviewDecision = 'kept';
    task.keptAt = keptAt;
    addEvent(task, 'kept', `Verified and kept ${exec.completedCopies} copied file(s).`, { keptAt, completedCopies: exec.completedCopies });
    updateTask(task);
    return getTask(taskId);
  });
}

async function undoOrganizationExecution(taskId, deps, { confirmed = false } = {}) {
  if (confirmed !== true) {
    throw Object.assign(new Error('Explicit user confirmation (confirmed: true) is required for safe undo.'), { statusCode: 400 });
  }
  const { getTask, updateTask, addEvent, withTaskStateLocks, activeTasks } = deps;
  return withTaskStateLocks(taskId, async () => {
    const task = getTask(taskId);
    const exec = task?.organizationExecution;
    if (!task || !exec) throw Object.assign(new Error('No organization execution exists for this task.'), { statusCode: 404 });
    if (activeTasks.has(taskId) || exec.status === 'running') {
      throw Object.assign(new Error('Stop or wait for the execution to finish before running undo.'), { statusCode: 409 });
    }
    if (exec.keepStatus === 'kept' || task.reviewDecision === 'kept') {
      throw Object.assign(new Error('A kept execution cannot be undone.'), { statusCode: 409 });
    }
    if (exec.undoStatus === 'undone') {
      throw Object.assign(new Error('Execution copies have already been undone.'), { statusCode: 409 });
    }

    const journalState = exec.journalPath ? readJournal(exec.journalPath) : null;
    if (!journalState || !journalState.integrityOk) {
      throw Object.assign(new Error('Cannot safely establish execution file identity from journal; undo refused.'), { statusCode: 409 });
    }

    const approvedRootReal = resolveRealPath(exec.approvedDestinationRoot);
    const removedFiles = [];
    const refusedFiles = [];

    for (const op of exec.operations) {
      if (op.operationType !== 'COPY' || op.status !== 'copied' || op.undone) continue;
      const journalRec = journalState.latestByOperation.get(`${task.id}:${op.operationId}`);
      if (!journalRec || journalRec.state !== 'committed' || !journalRec.destinationSha256 || !op.destinationSha256) {
        refusedFiles.push({ operationId: op.operationId, path: op.calculatedDestinationPath, reason: 'Journal commit identity cannot be established; preserved.' });
        continue;
      }

      const dstAbs = op.destinationAbsolutePath || resolveDeclaredPath(op.calculatedDestinationPath);
      if (!dstAbs || !isPathWithin(dstAbs, approvedRootReal) || isProtectedResource(dstAbs, 'DELETE').protected) {
        refusedFiles.push({ operationId: op.operationId, path: op.calculatedDestinationPath, reason: 'Destination path outside execution scope; preserved.' });
        continue;
      }

      let live;
      try {
        live = await streamHashFileAsync(dstAbs);
      } catch (err) {
        refusedFiles.push({ operationId: op.operationId, path: op.calculatedDestinationPath, reason: `Destination missing or unsafe (${err.message}); preserved.` });
        continue;
      }

      if (live.sha256 !== op.destinationSha256 || live.sha256 !== journalRec.destinationSha256 || live.size !== op.bytesCopied) {
        refusedFiles.push({ operationId: op.operationId, path: op.calculatedDestinationPath, reason: 'Destination file was modified after execution; refusing removal.' });
        continue;
      }

      try {
        await fs.promises.unlink(dstAbs);
        op.undone = true;
        op.status = 'undone';
        removedFiles.push(op.calculatedDestinationPath);
        const parentDir = path.dirname(dstAbs);
        if (path.resolve(parentDir).toLowerCase() !== path.resolve(approvedRootReal).toLowerCase()
          && isPathWithin(parentDir, approvedRootReal)) {
          const entries = await fs.promises.readdir(parentDir).catch(() => ['nonempty']);
          if (entries.length === 0) {
            await fs.promises.rmdir(parentDir).catch(() => {});
          }
        }
      } catch (err) {
        refusedFiles.push({ operationId: op.operationId, path: op.calculatedDestinationPath, reason: `Unlink failed: ${err.message}` });
      }
    }

    const undoneAt = new Date().toISOString();
    exec.undoReport = { removedFiles, refusedFiles, verifiedAt: undoneAt };
    exec.undoneAt = undoneAt;
    exec.updatedAt = undoneAt;

    if (refusedFiles.length === 0) {
      exec.undoStatus = 'undone';
      exec.status = 'undone';
      task.reviewDecision = 'reverted';
      task.status = 'undone';
      task.undoneAt = undoneAt;
      addEvent(task, 'undone', `Safe undo removed ${removedFiles.length} verified execution-created file(s).`, { removedFiles });
    } else {
      exec.undoStatus = removedFiles.length > 0 ? 'partial' : 'refused';
      task.reviewDecision = 'undo_partial';
      addEvent(task, 'undo_partial', `Safe undo removed ${removedFiles.length} file(s) and refused ${refusedFiles.length} file(s) whose identity changed or could not be verified.`, { removedFiles, refusedFiles });
    }

    updateTask(task);
    return getTask(taskId);
  });
}

module.exports = {
  startCollegeExecution,
  runCollegeExecutionLoop,
  cancelCollegeExecution,
  reconcileOrganizationExecution,
  keepOrganizationExecution,
  undoOrganizationExecution,
  revalidateBeforeCopy,
  streamHashFileAsync,
};
