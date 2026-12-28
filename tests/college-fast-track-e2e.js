const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const vm = require('vm');
const { execFileSync } = require('child_process');
const app = require('../server');
const { GeminiClient } = require('../src/geminiClient');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const {
  FILES,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  getAgentTasks,
  saveAgentTasks,
} = require('../src/storage');
const { executeApprovedOrganizationPlan } = require('../src/agent');

const INPUT_REL = './sandbox_demo/Dummy_data/college_unorganized_data';
const OUTPUT_REL = './sandbox_demo/Result/college_organized_data';
const INPUT_ABS = path.join(SANDBOX_ROOT, 'Dummy_data', 'college_unorganized_data');
const OUTPUT_ABS = path.join(SANDBOX_ROOT, 'Result', 'college_organized_data');

const SUBJECT_TO_CATEGORY = {
  'Python': 'Python',
  'C Programming': 'C_Programming',
  'COA': 'COA',
  'Excel': 'Excel',
  'Mathematics': 'Mathematics',
  'Physics': 'Physics',
  'Chemistry': 'Chemistry',
  'Biology': 'Biology',
  'General Notes': 'General_Notes',
};

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotTree(dirAbs) {
  const result = new Map();
  if (!fs.existsSync(dirAbs)) return result;
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(dirAbs, full).replace(/\\/g, '/');
        const st = fs.statSync(full);
        result.set(rel, { size: st.size, sha256: sha256File(full) });
      }
    }
  }
  walk(dirAbs);
  return result;
}

async function httpRequest(baseUrl, method, urlPath, body = null) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function waitForStatus(baseUrl, taskId, predicate, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(taskId)}`);
    if (res.status === 200 && res.data?.execution && predicate(res.data.execution)) {
      return res.data.execution;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for execution ${taskId}`);
}

function buildRealisticPlanFromTask(task) {
  const files = task.contextSnapshot?.files || [];
  const operations = [];
  const seenDest = new Set();

  files.forEach((file, idx) => {
    const opId = `op-e2e-${idx + 1}`;
    const rel = String(file.relativePath || '').replace(/\\/g, '/');
    const isEmpty = Boolean(file.empty || file.size === 0);
    const isCorrupted = Boolean(file.corrupted);
    const isDuplicate = Boolean(file.isExactDuplicate);
    const category = SUBJECT_TO_CATEGORY[file.detectedSubject];
    const base = path.posix.basename(rel);

    if (isEmpty) {
      operations.push({
        operationId: opId,
        sourceRelativePath: rel,
        suggestedCategory: 'Needs_Review',
        suggestedDestinationCategory: 'Needs_Review',
        operationType: 'SKIP',
        confidence: 0.95,
        reasoning: 'Zero-byte file preserved and skipped from organization copy.',
        warnings: ['Empty (0-byte) file skipped.'],
        requiresUserReview: true,
      });
      return;
    }

    if (isCorrupted || isDuplicate || !category || file.needsReview) {
      operations.push({
        operationId: opId,
        sourceRelativePath: rel,
        suggestedCategory: category || 'Needs_Review',
        suggestedDestinationCategory: 'Needs_Review',
        operationType: 'REVIEW',
        confidence: typeof file.confidence === 'number' ? file.confidence : 0.45,
        reasoning: isDuplicate
          ? `Exact duplicate (${file.duplicateGroupId}); requires manual review.`
          : 'Ambiguous or flagged document requires manual review.',
        warnings: Array.isArray(file.warnings) ? file.warnings : [],
        requiresUserReview: true,
      });
      return;
    }

    const destKey = `${category}/${base}`.toLowerCase();
    if (seenDest.has(destKey)) {
      operations.push({
        operationId: opId,
        sourceRelativePath: rel,
        suggestedCategory: category,
        suggestedDestinationCategory: 'Needs_Review',
        operationType: 'REVIEW',
        confidence: typeof file.confidence === 'number' ? file.confidence : 0.7,
        reasoning: `Filename "${base}" collides with another source in ${category}; routed to review.`,
        warnings: ['Same-category destination filename collision avoided.'],
        requiresUserReview: true,
      });
      return;
    }

    seenDest.add(destKey);
    operations.push({
      operationId: opId,
      sourceRelativePath: rel,
      suggestedCategory: category,
      suggestedDestinationCategory: category,
      operationType: 'COPY',
      confidence: typeof file.confidence === 'number' ? file.confidence : 0.88,
      reasoning: `Classified into ${category} using document content and metadata.`,
      warnings: [],
      requiresUserReview: false,
    });
  });

  return {
    planSummary: 'Organize confident subject files into subject categories; skip empty files and flag duplicates/ambiguous files for review.',
    operations,
  };
}

async function run() {
  const backupData = {
    workflows: getWorkflows(),
    installed: getInstalled(),
    tasks: getAgentTasks(),
    snapshotsRaw: fs.existsSync(FILES.snapshots) ? fs.readFileSync(FILES.snapshots, 'utf8') : null,
    ledger: fs.existsSync(FILES.auditLedger) ? fs.readFileSync(FILES.auditLedger, 'utf8') : null,
  };
  const backupInput = snapshotTree(INPUT_ABS);
  const preExistingOutputSnapshot = snapshotTree(OUTPUT_ABS);
  const createdTopLevelEntries = [];

  const origAssertConfigured = GeminiClient.prototype.assertConfigured;
  const origAiRequestJson = GeminiClient.prototype.aiRequestJson;
  let activeMockTask = null;

  GeminiClient.prototype.assertConfigured = function () {};
  GeminiClient.prototype.aiRequestJson = async function () {
    assert.ok(activeMockTask, 'Mock Gemini requires active context task');
    return buildRealisticPlanFromTask(activeMockTask);
  };

  let server;
  try {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Ensure College Submission Organizer is installed & explicitly consented (no move/delete/rename).
    const grantsPayload = {
      READ: [INPUT_REL],
      WRITE: [OUTPUT_REL],
      ALLOWED_DELETE_PREFIXES: [],
      actionPermissions: {
        read: true,
        write: true,
        create: true,
        copy: true,
        generate_document: true,
        execute_workflow: true,
        move: false,
        rename: false,
        delete: false,
      },
    };
    const installRes = await httpRequest(baseUrl, 'POST', '/api/workflows/college-submission-organizer/install', {
      approvedGrants: grantsPayload,
    });
    if (installRes.status === 409) {
      const permRes = await httpRequest(baseUrl, 'PUT', '/api/workflows/college-submission-organizer/permissions', { approvedGrants: grantsPayload });
      assert.strictEqual(permRes.status, 200, `Permissions update failed: ${JSON.stringify(permRes.data)}`);
    } else {
      assert.strictEqual(installRes.status, 200, `Install failed: ${JSON.stringify(installRes.data)}`);
    }

    // 2. Start workflow execution -> scans sandbox_demo/Dummy_data/college_unorganized_data and classifies docs.
    const startRes = await httpRequest(baseUrl, 'POST', '/api/workflows/college-submission-organizer/agent-run', {
      targetPath: INPUT_REL,
      taskDescription: 'Organize college submissions into subject folders without modifying originals.',
    });
    assert.strictEqual(startRes.status, 202);
    const taskId = startRes.data.task.id;

    const scannedTask = await waitForStatus(
      baseUrl,
      taskId,
      (t) => ['awaiting_plan_confirmation', 'failed', 'completed'].includes(t.status),
    );
    assert.strictEqual(scannedTask.status, 'awaiting_plan_confirmation', `Expected awaiting_plan_confirmation, got ${scannedTask.status}`);
    assert.strictEqual(scannedTask.contextSnapshot.scanComplete, true);
    assert.ok(scannedTask.contextSnapshot.files.length === backupInput.size, `Scanned count ${scannedTask.contextSnapshot.files.length} != ${backupInput.size}`);

    // Track current task on server storage for deterministic planner output matching real scanned context.
    activeMockTask = getAgentTasks().find((t) => t.id === taskId);

    // 3. Generate and validate organization plan.
    const planRes = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/organization-plan`, {});
    assert.strictEqual(planRes.status, 200, `Plan generation failed: ${JSON.stringify(planRes.data)}`);
    assert.strictEqual(planRes.data.validatedPlan.valid, true, `Plan invalid: ${JSON.stringify(planRes.data.validatedPlan.blockingConditions)}`);
    assert.strictEqual(planRes.data.validatedPlan.canApprove, true);
    assert.ok(planRes.data.validatedPlan.counts.copyCount > 0, 'Expected at least 1 COPY operation');

    // Negative check: execution before approval must fail with 409.
    const execBeforeApprove = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/execute-plan`, { background: false });
    assert.strictEqual(execBeforeApprove.status, 409);

    // Negative check: client supplying operations must fail with 400.
    const execTamperedBody = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/execute-plan`, {
      operations: [{ operationId: 'evil', sourceRelativePath: 'x', calculatedDestinationPath: 'y' }],
    });
    assert.strictEqual(execTamperedBody.status, 400);

    // 4. Review permissions & approve plan explicitly.
    const approveRes = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/organization-plan/approve`, {
      approved: true,
      expectedPlanId: planRes.data.validatedPlan.planId,
      expectedPlanFingerprint: planRes.data.execution.organizationPlan.planFingerprint,
      reason: 'E2E explicit user approval',
    });
    assert.strictEqual(approveRes.status, 200);
    assert.strictEqual(approveRes.data.approval.status, 'approved');

    // Verify 0 new output files exist before starting execution.
    assert.strictEqual(snapshotTree(OUTPUT_ABS).size, preExistingOutputSnapshot.size);

    // 5. Execute approved COPY operations sequentially via API.
    const execRes = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/execute-plan`, { background: false });
    assert.strictEqual(execRes.status, 200, `Execution failed: ${JSON.stringify(execRes.data)}`);
    const exec = execRes.data.organizationExecution;
    assert.strictEqual(exec.status, 'completed', `Expected completed, got ${exec.status}: ${execRes.data.execution.finalResponse}`);
    assert.strictEqual(exec.completedCopies, exec.totalCopyOperations);
    assert.strictEqual(exec.failedCopies, 0);
    assert.strictEqual(exec.remainingCopies, 0);
    assert.strictEqual(exec.recoveryRequired, false);

    // Record created category folders / journal so cleanup removes ONLY test-created artifacts.
    for (const op of exec.operations) {
      if (op.operationType === 'COPY') {
        assert.strictEqual(op.status, 'copied');
        assert.strictEqual(op.journalState, 'committed');
        const dstAbs = op.destinationAbsolutePath;
        assert.ok(fs.existsSync(dstAbs), `Missing copied file: ${dstAbs}`);
        const srcAbs = path.join(INPUT_ABS, op.sourceRelativePath);
        assert.strictEqual(sha256File(dstAbs), sha256File(srcAbs), `Hash mismatch on copied file ${op.sourceRelativePath}`);
        assert.strictEqual(op.destinationSha256, sha256File(srcAbs));
        const topEntry = path.relative(OUTPUT_ABS, dstAbs).split(path.sep)[0];
        if (!createdTopLevelEntries.includes(topEntry)) createdTopLevelEntries.push(topEntry);
      } else {
        assert.ok(['preserved_review', 'preserved_skipped', 'preserved_not_proposed'].includes(op.status));
        if (op.calculatedDestinationPath) {
          assert.ok(!fs.existsSync(path.join(SANDBOX_ROOT, op.calculatedDestinationPath.replace(/^\.\/sandbox_demo\//, ''))));
        }
      }
    }
    if (exec.journalPath && fs.existsSync(exec.journalPath)) {
      createdTopLevelEntries.push(path.basename(exec.journalPath));
    }

    // 6. Verify NO original file changed and NO pre-existing output file overwritten!
    const afterInput = snapshotTree(INPUT_ABS);
    assert.strictEqual(afterInput.size, backupInput.size, 'Original input file count changed!');
    for (const [rel, meta] of backupInput.entries()) {
      const cur = afterInput.get(rel);
      assert.ok(cur && cur.sha256 === meta.sha256 && cur.size === meta.size, `Original file mutated: ${rel}`);
    }
    const afterOutput = snapshotTree(OUTPUT_ABS);
    for (const [rel, meta] of preExistingOutputSnapshot.entries()) {
      const cur = afterOutput.get(rel);
      assert.ok(cur && cur.sha256 === meta.sha256 && cur.size === meta.size, `Pre-existing output overwritten: ${rel}`);
    }

    // 7. Verify frontend Monitor renders all required execution fields & controls without syntax/runtime errors.
    const appJsRes = await fetch(`${baseUrl}/app.js`);
    assert.strictEqual(appJsRes.status, 200);
    const appJsSource = await appJsRes.text();
    const renderedHtml = {};
    const sandbox = {
      document: {
        addEventListener: () => {},
        getElementById: (id) => ({
          addEventListener: () => {},
          set innerHTML(v) { renderedHtml[id] = v; },
          get innerHTML() { return renderedHtml[id] || ''; },
          classList: { add: () => {}, remove: () => {}, toggle: () => {} },
        }),
        querySelectorAll: () => [],
      },
      window: { confirm: () => true },
      fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
      setInterval: () => 1,
      clearInterval: () => {},
      console,
      Date,
      Math,
      Number,
      String,
      Array,
      Object,
      JSON,
      encodeURIComponent,
      decodeURIComponent,
    };
    vm.runInNewContext(`${appJsSource}\nthis.__test = { state, renderMonitor };`, sandbox);
    sandbox.__test.state.workflows = getWorkflows().map((w) => ({
      ...w,
      isInstalled: w.id === 'college-submission-organizer',
      installedMeta: getInstalled().find((i) => i.workflowId === w.id),
    }));
    sandbox.__test.state.monitorWorkflowId = 'college-submission-organizer';
    sandbox.__test.state.activeAgentTaskId = taskId;
    sandbox.__test.state.activeAgentTask = execRes.data.execution;
    sandbox.__test.renderMonitor();
    const monitorMarkup = renderedHtml['monitor-content'] || '';
    assert.ok(monitorMarkup.includes('Safe Copy Execution'), 'Monitor must render execution panel');
    assert.ok(monitorMarkup.includes(`Total COPY: <strong>${exec.totalCopyOperations}</strong>`));
    assert.ok(monitorMarkup.includes(`Completed: <strong>${exec.completedCopies}</strong>`));
    assert.ok(monitorMarkup.includes('Cancel execution'));
    assert.ok(monitorMarkup.includes('Refresh execution state'));
    assert.ok(monitorMarkup.includes('View copied files'));
    assert.ok(monitorMarkup.includes('View unresolved files'));
    assert.ok(monitorMarkup.includes('Keep verified output'));
    assert.ok(monitorMarkup.includes('Safe Undo copied files'));

    // 8. Verify Keep succeeds ONLY on verified intact outputs, and refuses if modified; verify Safe Undo refuses changed file & removes unchanged only.
    const copiedOps = exec.operations.filter((o) => o.operationType === 'COPY');
    assert.ok(copiedOps.length >= 2, 'Expected at least 2 copied files to test Keep/Undo verification');
    const keepRes = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/execute-plan/keep`, {});
    assert.strictEqual(keepRes.status, 200);
    assert.strictEqual(keepRes.data.organizationExecution.keepStatus, 'kept');

    // Undo on kept execution must fail with 409.
    const undoAfterKeep = await httpRequest(baseUrl, 'POST', `/api/executions/${taskId}/execute-plan/undo`, { confirmed: true });
    assert.strictEqual(undoAfterKeep.status, 409);

    // 9. Test Safe Undo (without Keep), Cancellation between ops, Failure visibility, and Server Restart Recovery in isolated temp run on a copy of subset.
    const simDir = path.join(SANDBOX_ROOT, `_e2e_lifecycle_${process.pid}`);
    const simIn = path.join(simDir, 'in');
    const simOut = path.join(simDir, 'out');
    fs.mkdirSync(simIn, { recursive: true });
    fs.mkdirSync(simOut, { recursive: true });
    try {
      const fA = path.join(simIn, 'py_ok.py');
      const fB = path.join(simIn, 'py_fail_dest.py');
      const fC = path.join(simIn, 'py_cancel.py');
      fs.writeFileSync(fA, 'import os\nimport sys\n\ndef solve_alpha(items):\n    return [x for x in items]\n\nif __name__ == "__main__":\n    print(solve_alpha([1, 2, 3]))\n');
      fs.writeFileSync(fB, 'import json\nimport math\n\nclass BetaCalculator:\n    def compute(self, n):\n        return math.sqrt(n)\n');
      fs.writeFileSync(fC, 'import pathlib\nfrom collections import defaultdict\n\ndef build_gamma_map(rows):\n    return dict(enumerate(rows))\n');

      // Reconfigure workflow grants temporarily for simDir to test partial failure, cancellation, undo, and restart recovery safely.
      const simInRel = `./sandbox_demo/_e2e_lifecycle_${process.pid}/in`;
      const simOutRel = `./sandbox_demo/_e2e_lifecycle_${process.pid}/out`;
      await httpRequest(baseUrl, 'PUT', '/api/workflows/college-submission-organizer/permissions', {
        approvedGrants: {
          READ: [simInRel],
          WRITE: [simOutRel],
          ALLOWED_DELETE_PREFIXES: [],
          actionPermissions: {
            read: true, write: true, create: true, copy: true, generate_document: false, execute_workflow: true, move: false, rename: false, delete: false,
          },
        },
      });

      const simStart = await httpRequest(baseUrl, 'POST', '/api/workflows/college-submission-organizer/agent-run', {
        targetPath: simInRel,
        taskDescription: 'Organize temporary lifecycle test workspace.',
      });
      const simId = simStart.data.task.id;
      await waitForStatus(baseUrl, simId, (t) => t.status === 'awaiting_plan_confirmation');
      activeMockTask = getAgentTasks().find((t) => t.id === simId);

      const simPlanRes = await httpRequest(baseUrl, 'POST', `/api/executions/${simId}/organization-plan`, {});
      assert.strictEqual(simPlanRes.status, 200);
      assert.strictEqual(simPlanRes.data.validatedPlan.counts.copyCount, 3, `Expected 3 COPY ops in lifecycle test, got ${JSON.stringify(simPlanRes.data.validatedPlan.counts)}`);
      await httpRequest(baseUrl, 'POST', `/api/executions/${simId}/organization-plan/approve`, {
        approved: true,
        expectedPlanId: simPlanRes.data.validatedPlan.planId,
        expectedPlanFingerprint: simPlanRes.data.execution.organizationPlan.planFingerprint,
      });

      // 1) Creating a colliding destination AFTER approval and BEFORE execution start must block execution at start gate (409).
      fs.mkdirSync(path.join(simOut, 'Python'), { recursive: true });
      const collidePath = path.join(simOut, 'Python', 'py_fail_dest.py');
      fs.writeFileSync(collidePath, 'preexisting collision after approval');
      const blockedStart = await httpRequest(baseUrl, 'POST', `/api/executions/${simId}/execute-plan`, { background: false });
      assert.strictEqual(blockedStart.status, 409, 'Pre-execution destination drift must fail closed with 409');

      // Remove pre-start collision, approve clean fresh plan, and simulate a collision appearing DURING execution.
      fs.rmSync(collidePath, { force: true });
      const simStart2 = await httpRequest(baseUrl, 'POST', '/api/workflows/college-submission-organizer/agent-run', {
        targetPath: simInRel,
        taskDescription: 'Organize temporary lifecycle test workspace (mid-run collision).',
      });
      const simId2 = simStart2.data.task.id;
      await waitForStatus(baseUrl, simId2, (t) => t.status === 'awaiting_plan_confirmation');
      activeMockTask = getAgentTasks().find((t) => t.id === simId2);
      const simPlan2 = await httpRequest(baseUrl, 'POST', `/api/executions/${simId2}/organization-plan`, {});
      await httpRequest(baseUrl, 'POST', `/api/executions/${simId2}/organization-plan/approve`, {
        approved: true,
        expectedPlanId: simPlan2.data.validatedPlan.planId,
        expectedPlanFingerprint: simPlan2.data.execution.organizationPlan.planFingerprint,
      });

      let droppedCollision = false;
      const simAfterExec = await executeApprovedOrganizationPlan(simId2, {
        background: false,
        executorOptions: {
          onChunk: async () => {
            if (!droppedCollision) {
              droppedCollision = true;
              fs.writeFileSync(collidePath, 'preexisting collision during execution');
            }
          },
        },
      });
      const simExec = simAfterExec.organizationExecution;
      assert.strictEqual(simExec.status, 'partial_failure');
      assert.strictEqual(simExec.completedCopies, 2);
      assert.strictEqual(simExec.failedCopies, 1);

      // Modify fA's destination slightly to verify Safe Undo refuses changed file, removes unchanged fC, and never deletes fB's pre-existing file!
      const copiedA = path.join(simOut, 'Python', 'py_ok.py');
      const copiedC = path.join(simOut, 'Python', 'py_cancel.py');
      fs.writeFileSync(copiedA, 'USER EDITED FILE - MUST NOT DELETE\n');
      const undoNoConfirm = await httpRequest(baseUrl, 'POST', `/api/executions/${simId2}/execute-plan/undo`, {});
      assert.strictEqual(undoNoConfirm.status, 400);
      const undoRes = await httpRequest(baseUrl, 'POST', `/api/executions/${simId2}/execute-plan/undo`, { confirmed: true });
      assert.strictEqual(undoRes.status, 200);
      assert.strictEqual(undoRes.data.organizationExecution.undoReport.removedFiles.length, 1);
      assert.strictEqual(undoRes.data.organizationExecution.undoReport.refusedFiles.length, 1);
      assert.strictEqual(fs.existsSync(copiedC), false, 'Verified unchanged copy must be undone');
      assert.strictEqual(fs.existsSync(copiedA), true, 'Modified copy must NOT be deleted by Undo');
      assert.strictEqual(fs.existsSync(path.join(simOut, 'Python', 'py_fail_dest.py')), true, 'Pre-existing colliding file must remain intact');

      // Test Cancellation between operations + Server Restart Recovery (no duplicate copy)!
      const cancelDir = path.join(simDir, 'cancel_ws');
      const cancelOut = path.join(simDir, 'cancel_out');
      fs.mkdirSync(cancelDir, { recursive: true });
      fs.mkdirSync(cancelOut, { recursive: true });
      fs.writeFileSync(path.join(cancelDir, 'p1.py'), 'import os\n\ndef p1_task(x):\n    return x * 2\n');
      fs.writeFileSync(path.join(cancelDir, 'p2.py'), 'import sys\n\nclass P2Runner:\n    def run(self):\n        return True\n');
      await httpRequest(baseUrl, 'PUT', '/api/workflows/college-submission-organizer/permissions', {
        approvedGrants: {
          READ: [`./sandbox_demo/_e2e_lifecycle_${process.pid}/cancel_ws`],
          WRITE: [`./sandbox_demo/_e2e_lifecycle_${process.pid}/cancel_out`],
          ALLOWED_DELETE_PREFIXES: [],
          actionPermissions: {
            read: true, write: true, create: true, copy: true, generate_document: false, execute_workflow: true, move: false, rename: false, delete: false,
          },
        },
      });
      const canStart = await httpRequest(baseUrl, 'POST', '/api/workflows/college-submission-organizer/agent-run', {
        targetPath: `./sandbox_demo/_e2e_lifecycle_${process.pid}/cancel_ws`,
        taskDescription: 'Organize and test cancel & restart recovery.',
      });
      const canId = canStart.data.task.id;
      await waitForStatus(baseUrl, canId, (t) => t.status === 'awaiting_plan_confirmation');
      activeMockTask = getAgentTasks().find((t) => t.id === canId);
      const canPlanRes = await httpRequest(baseUrl, 'POST', `/api/executions/${canId}/organization-plan`, {});
      await httpRequest(baseUrl, 'POST', `/api/executions/${canId}/organization-plan/approve`, {
        approved: true,
        expectedPlanId: canPlanRes.data.validatedPlan.planId,
        expectedPlanFingerprint: canPlanRes.data.execution.organizationPlan.planFingerprint,
      });

      // Run 1 op via pre-set cancel after chunk 1 using executeApprovedOrganizationPlan directly so cancellation between op1 and op2 is deterministic.
      let didCancel = false;
      const canTaskAfterCancel = await executeApprovedOrganizationPlan(canId, {
        background: false,
        executorOptions: {
          onChunk: async () => {
            if (!didCancel) {
              didCancel = true;
              const t = getAgentTasks().find((item) => item.id === canId);
              t.organizationExecution.cancelRequested = true;
              const all = getAgentTasks().map((item) => item.id === canId ? t : item);
              saveAgentTasks(all);
            }
          },
        },
      });
      assert.strictEqual(canTaskAfterCancel.organizationExecution.status, 'cancelled');
      assert.strictEqual(canTaskAfterCancel.organizationExecution.completedCopies, 1);
      assert.strictEqual(canTaskAfterCancel.organizationExecution.cancelledCopies, 1);

      // Simulate interrupted execution across fresh Node process restart (journal has 'verified', task still marked 'running').
      const tasksNow = getAgentTasks();
      const restartTask = { ...canTaskAfterCancel, id: `restart-${canId}` };
      const restartJournal = path.join(cancelOut, `.flowpack_exec_${restartTask.id}.jsonl`);
      const verifiedDest = path.join(cancelOut, 'Python', 'p1.py');
      const restartOp1 = restartTask.organizationExecution.operations[0];
      const restartOp2 = restartTask.organizationExecution.operations[1];
      const { appendJournalRecord } = require('../src/execution/copyJournal');
      appendJournalRecord(restartJournal, {
        executionId: restartTask.id,
        approvedPlanId: restartTask.organizationExecution.approvedPlanId,
        operationId: restartOp1.operationId,
        sourcePath: path.join(cancelDir, 'p1.py'),
        destinationPath: verifiedDest,
        expectedSourceSha256: restartOp1.expectedSourceSha256,
        expectedSourceSize: restartOp1.expectedSourceSize,
        tempPath: null,
        state: 'verified',
      });
      restartTask.organizationExecution = {
        ...restartTask.organizationExecution,
        executionId: restartTask.id,
        status: 'running',
        cancelRequested: false,
        journalPath: restartJournal,
        operations: [
          { ...restartOp1, status: 'in_progress', journalState: 'verified', destinationAbsolutePath: null, destinationSha256: null, bytesCopied: null },
          { ...restartOp2, status: 'pending', journalState: null, destinationAbsolutePath: null, destinationSha256: null, bytesCopied: null },
        ],
      };
      saveAgentTasks([restartTask, ...tasksNow]);

      const childOut = execFileSync(
        process.execPath,
        ['-e', `const { reconcileInterruptedOrganizationExecutions } = require('./src/agent'); reconcileInterruptedOrganizationExecutions().then((r) => console.log(JSON.stringify(r.find((x) => x.id === ${JSON.stringify(restartTask.id)})?.organizationExecution)));`],
        { encoding: 'utf8' },
      );
      const recoveredExec = JSON.parse(childOut.trim().split(/\r?\n/).pop());
      assert.strictEqual(recoveredExec.completedCopies, 1, 'Restart recovery must recognize verified dest p1.py as copied');
      assert.strictEqual(recoveredExec.failedCopies, 1, 'Interrupted unstarted p2.py must remain unresolved/failed, never silently duplicated');
      assert.strictEqual(recoveredExec.status, 'partial_failure');
      // Verify re-running recovery does not duplicate copies or mutate existing file.
      const beforeHash = sha256File(verifiedDest);
      const secondRecover = await httpRequest(baseUrl, 'POST', `/api/executions/${restartTask.id}/execute-plan/recover`, {});
      assert.strictEqual(secondRecover.status, 200);
      assert.strictEqual(sha256File(verifiedDest), beforeHash);
    } finally {
      fs.rmSync(simDir, { recursive: true, force: true });
    }

    const metrics = {
      filesScanned: scannedTask.contextSnapshot.files.length,
      filesClassified: scannedTask.contextSnapshot.files.length,
      proposedCopy: planRes.data.validatedPlan.counts.copyCount,
      approvedCopy: approveRes.data.validatedPlan.counts.copyCount,
      copiedSuccessfully: exec.completedCopies,
      reviewRequired: exec.reviewCount,
      skipped: exec.skippedCount,
      notProposed: exec.notProposedCount,
      failed: exec.failedCopies,
      outputDirectory: OUTPUT_REL,
      preExistingPreservedCount: preExistingOutputSnapshot.size,
      originalsVerifiedUnchanged: backupInput.size,
    };
    console.log('E2E_METRICS:', JSON.stringify(metrics));
    console.log('Fast-Track College Submission Organizer E2E verification passed (all 14 criteria).');
  } finally {
    GeminiClient.prototype.assertConfigured = origAssertConfigured;
    GeminiClient.prototype.aiRequestJson = origAiRequestJson;
    if (server) await new Promise((resolve) => server.close(resolve));
    for (const relTop of createdTopLevelEntries) {
      const target = path.join(OUTPUT_ABS, relTop);
      if (fs.existsSync(target) && relTop !== 'notes' && relTop !== 'organization_report.txt') {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    saveWorkflows(backupData.workflows);
    saveInstalled(backupData.installed);
    saveAgentTasks(backupData.tasks);
    if (backupData.snapshotsRaw !== null) fs.writeFileSync(FILES.snapshots, backupData.snapshotsRaw, 'utf8');
    if (backupData.ledger !== null) fs.writeFileSync(FILES.auditLedger, backupData.ledger, 'utf8');
  }
}

run().catch((err) => {
  console.error('Fast-Track E2E test failed:', err);
  process.exit(1);
});
