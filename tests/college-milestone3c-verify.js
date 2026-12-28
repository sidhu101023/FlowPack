const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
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
  readAuditLedger
} = require('../src/storage');
const { buildContextSnapshot } = require('../src/context/contextManager');
const { getAuthorizedPlanOperations } = require('../src/agent');
const {
  canonicalJsonStringify,
  validateCollegeOrganizationPlan,
  computePlanFingerprint,
  computeApprovalFingerprint,
  buildApprovedOperationSnapshot,
  verifyApprovedOperationsMatch
} = require('../src/planning/collegePlanValidator');

const base = path.join(SANDBOX_ROOT, 'college_milestone3c_verify');
const rel = (name) => `./sandbox_demo/college_milestone3c_verify/${name}`;

async function httpRequest(baseUrl, method, urlPath, body = null) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

function makeOp(id, sourceRel, category, type = 'COPY', confidence = 0.9, warnings = []) {
  return {
    operationId: id,
    sourceRelativePath: sourceRel,
    suggestedCategory: category,
    suggestedDestinationCategory: category,
    operationType: type,
    confidence,
    reasoning: `Classified ${sourceRel} into ${category}`,
    warnings,
    requiresUserReview: type !== 'COPY'
  };
}

async function testFingerprintAndValidatorHardening() {
  const dir = path.join(base, 'fp_ws');
  const outDir = path.join(base, 'fp_out');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a_py.py'), 'import numpy as np\ndef f(): return 1\n');
  fs.writeFileSync(path.join(dir, 'b_coa.txt'), 'COA ALU cache pipelining registers.');
  fs.writeFileSync(path.join(dir, 'c_empty.txt'), '');

  const grants = {
    READ: [rel('fp_ws')],
    WRITE: [rel('fp_out')],
    ALLOWED_DELETE_PREFIXES: [],
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true,
    actionPermissions: {
      read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true
    }
  };

  const snap = await buildContextSnapshot({
    id: 'm3c-fp',
    instruction: 'Fingerprint checks',
    snapshotEntries: [],
    grants,
    taskContext: { outputTarget: rel('fp_out'), workflowDefinition: { expectedFolders: [] } }
  }, { expectedFolders: [] });

  const ops = [
    makeOp('op-1', 'a_py.py', 'Python', 'COPY', 0.95, []),
    makeOp('op-2', 'b_coa.txt', 'COA', 'COPY', 0.91, []),
    makeOp('op-3', 'c_empty.txt', 'Needs_Review', 'SKIP', 0, [])
  ];
  const validated1 = validateCollegeOrganizationPlan({ planId: 'plan-m3c', plan: { operations: ops }, contextSnapshot: snap, grants, outputRoot: rel('fp_out') });
  assert.strictEqual(validated1.valid, true);
  assert.strictEqual(validated1.canApprove, true);

  const fpBase = computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-1', validatedPlan: validated1, contextSnapshot: snap, grants });
  const approvedSnapshot = buildApprovedOperationSnapshot(validated1.operations);
  const approvalFpBase = computeApprovalFingerprint({
    approvalId: 'appr-1',
    approvedPlanId: 'plan-m3c',
    planFingerprint: fpBase,
    executionId: 'exec-1',
    workflowId: 'wf-1',
    approvedOperations: approvedSnapshot,
    grants
  });

  // 7. Changed permission grants
  const grantsNoCopy = { ...grants, actionPermissions: { ...grants.actionPermissions, copy: false } };
  assert.notStrictEqual(
    fpBase,
    computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-1', validatedPlan: validated1, contextSnapshot: snap, grants: grantsNoCopy })
  );

  // 8 & 9. Different executionId & different workflowId
  assert.notStrictEqual(fpBase, computePlanFingerprint({ executionId: 'exec-2', workflowId: 'wf-1', validatedPlan: validated1, contextSnapshot: snap, grants }));
  assert.notStrictEqual(fpBase, computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-2', validatedPlan: validated1, contextSnapshot: snap, grants }));
  assert.notStrictEqual(approvalFpBase, computeApprovalFingerprint({ approvalId: 'appr-1', approvedPlanId: 'plan-m3c', planFingerprint: fpBase, executionId: 'exec-2', workflowId: 'wf-1', approvedOperations: approvedSnapshot, grants }));
  assert.notStrictEqual(approvalFpBase, computeApprovalFingerprint({ approvalId: 'appr-1', approvedPlanId: 'plan-m3c', planFingerprint: fpBase, executionId: 'exec-1', workflowId: 'wf-2', approvedOperations: approvedSnapshot, grants }));

  // 10. Object-key reordering + set-like grant normalization keep fingerprints identical; invalid numbers rejected
  const reorderedGrants = {
    ALLOWED_DELETE_PREFIXES: [],
    WRITE: [rel('fp_out')],
    READ: [rel('fp_ws')],
    actionPermissions: { generate_document: true, execute_workflow: true, rename: false, delete: false, copy: true, move: false, create: true, write: true, read: true }
  };
  assert.strictEqual(fpBase, computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-1', validatedPlan: validated1, contextSnapshot: snap, grants: reorderedGrants }));
  assert.strictEqual(
    approvalFpBase,
    computeApprovalFingerprint({ approvalId: 'appr-1', approvedPlanId: 'plan-m3c', planFingerprint: fpBase, executionId: 'exec-1', workflowId: 'wf-1', approvedOperations: approvedSnapshot, grants: reorderedGrants })
  );
  assert.throws(() => canonicalJsonStringify({ bad: Number.NaN }), /non-finite/i);
  assert.throws(() => canonicalJsonStringify({ bad: [undefined] }), /Unsupported undefined/i);

  // 11. Meaningful operation-array reordering MUST change both fingerprints
  const reorderedValidated = { ...validated1, operations: [validated1.operations[1], validated1.operations[0], validated1.operations[2]] };
  assert.notStrictEqual(fpBase, computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-1', validatedPlan: reorderedValidated, contextSnapshot: snap, grants }));
  assert.notStrictEqual(
    approvalFpBase,
    computeApprovalFingerprint({
      approvalId: 'appr-1', approvedPlanId: 'plan-m3c', planFingerprint: fpBase, executionId: 'exec-1', workflowId: 'wf-1',
      approvedOperations: buildApprovedOperationSnapshot(reorderedValidated.operations), grants
    })
  );

  // 12. Changed confidence & warning metadata MUST change proposed-plan fingerprint
  const modifiedMetaPlan = validateCollegeOrganizationPlan({
    planId: 'plan-m3c',
    plan: { operations: [makeOp('op-1', 'a_py.py', 'Python', 'COPY', 0.62, ['LOW_MARGIN_WARNING']), ops[1], ops[2]] },
    contextSnapshot: snap,
    grants,
    outputRoot: rel('fp_out')
  });
  assert.notStrictEqual(fpBase, computePlanFingerprint({ executionId: 'exec-1', workflowId: 'wf-1', validatedPlan: modifiedMetaPlan, contextSnapshot: snap, grants }));

  // 1-6 direct verifyApprovedOperationsMatch tests
  assert.strictEqual(verifyApprovedOperationsMatch(approvedSnapshot, validated1.operations).matches, true);

  // Tamper destination path (2)
  const badDest = structuredClone(approvedSnapshot);
  badDest[0].calculatedDestinationPath = `${rel('fp_out')}/Physics/a_py.py`;
  assert.strictEqual(verifyApprovedOperationsMatch(badDest, validated1.operations).matches, false);

  // Tamper operationType (3)
  const badType = structuredClone(approvedSnapshot);
  badType[0].operationType = 'SKIP';
  assert.strictEqual(verifyApprovedOperationsMatch(badType, validated1.operations).matches, false);

  // Additional unauthorized operation (4)
  const extraOp = [...approvedSnapshot, { ...approvedSnapshot[0], operationId: 'extra-op' }];
  assert.strictEqual(verifyApprovedOperationsMatch(extraOp, validated1.operations).matches, false);

  // Missing approved operation (5)
  assert.strictEqual(verifyApprovedOperationsMatch(approvedSnapshot.slice(0, 2), validated1.operations).matches, false);

  // Tamper source sha256 fingerprint (6)
  const badHash = structuredClone(approvedSnapshot);
  badHash[0].sha256 = '0'.repeat(64);
  assert.strictEqual(verifyApprovedOperationsMatch(badHash, validated1.operations).matches, false);

  // 13. Invalid outputRoot with ZERO COPY operations must still fail validation & block approval
  const allSkipOps = [
    makeOp('s1', 'a_py.py', 'Unorganized', 'SKIP', 0.9),
    makeOp('s2', 'b_coa.txt', 'Unorganized', 'SKIP', 0.9),
    makeOp('s3', 'c_empty.txt', 'Needs_Review', 'SKIP', 0)
  ];
  for (const badRoot of ['../outside_root', 'C:\\Windows\\System32', rel('unapproved_output'), '\\\\server\\share\\dir']) {
    const zeroCopyBadRoot = validateCollegeOrganizationPlan({
      planId: 'plan-zero-copy-bad',
      plan: { operations: allSkipOps },
      contextSnapshot: snap,
      grants,
      outputRoot: badRoot
    });
    assert.strictEqual(zeroCopyBadRoot.counts.copyCount, 0);
    assert.strictEqual(zeroCopyBadRoot.valid, false, `outputRoot "${badRoot}" must fail even with 0 COPY operations`);
    assert.strictEqual(zeroCopyBadRoot.canApprove, false);
    assert.strictEqual(zeroCopyBadRoot.permissionValidation.writeGranted, false);
    assert.strictEqual(zeroCopyBadRoot.outputRootValidation.valid, false);
  }
}

async function testExecutionLifecycleConcurrencyAndRestart() {
  const httpIn = path.join(base, 'http_in');
  const httpOut = path.join(base, 'http_out');
  fs.mkdirSync(httpIn, { recursive: true });
  fs.mkdirSync(httpOut, { recursive: true });
  fs.writeFileSync(path.join(httpIn, 'py_hw.py'), 'import pandas as pd\ndef run(): return 1\n');
  fs.writeFileSync(path.join(httpIn, 'coa_hw.txt'), 'COA instruction cycle ALU cache memory.');

  const backupFiles = [FILES.workflows, FILES.installed, FILES.agentTasks, FILES.auditLedger];
  const backups = new Map(backupFiles.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const origAssert = GeminiClient.prototype.assertConfigured;
  const origJson = GeminiClient.prototype.aiRequestJson;
  GeminiClient.prototype.assertConfigured = () => {};
  GeminiClient.prototype.aiRequestJson = async () => ({
    planSummary: 'M3C hardening plan.',
    operations: [
      makeOp('op-1', 'py_hw.py', 'Python', 'COPY', 0.95),
      makeOp('op-2', 'coa_hw.txt', 'COA', 'COPY', 0.92)
    ]
  });

  const wfId = 'm3c-http-wf';
  const baseGrants = {
    READ: [rel('http_in')],
    WRITE: [rel('http_out')],
    ALLOWED_DELETE_PREFIXES: [],
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true,
    actionPermissions: { read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true }
  };

  try {
    saveWorkflows([
      ...getWorkflows().filter((w) => w.id !== wfId),
      { id: wfId, name: 'M3C Audit Test', permissions: baseGrants, stepsTemplate: [] }
    ]);
    saveInstalled([
      ...getInstalled().filter((i) => i.workflowId !== wfId),
      { workflowId: wfId, installedAt: new Date().toISOString(), approvedGrants: baseGrants }
    ]);

    const startTask = async () => {
      const res = await httpRequest(baseUrl, 'POST', '/api/executions', { workflowId: wfId, targetPath: rel('http_in'), instruction: 'Plan files.' });
      assert.strictEqual(res.status, 202);
      const id = res.data.execution.id;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 35));
        const poll = (await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(id)}`)).data.execution;
        if (poll.status === 'awaiting_plan_confirmation') return id;
      }
      throw new Error('Task did not reach awaiting_plan_confirmation');
    };

    // 1 (HTTP) & 18: Tampered approvedOperations invalidates approval + consistent audit ledger
    const execId1 = await startTask();
    await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId1)}/organization-plan`, {});
    const appr1 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId1)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(appr1.status, 200);
    assert.strictEqual(appr1.data.approval.status, 'approved');

    // Authorized operations helper succeeds when valid, and returns revalidated operations
    const authRes = await getAuthorizedPlanOperations(execId1);
    assert.strictEqual(authRes.authorizedOperations.length, 2);

    // Tamper stored approvedOperations ONLY (leaving organizationPlan.plan untouched!)
    const stored = getAgentTasks();
    const idx = stored.findIndex((t) => t.id === execId1);
    stored[idx].planApproval.approvedOperations[0].calculatedDestinationPath = `${rel('http_out')}/Chemistry/py_hw.py`;
    saveAgentTasks(stored);

    const afterOpTamper = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId1)}/organization-plan/approval`);
    assert.strictEqual(afterOpTamper.data.approval.status, 'invalidated');
    assert.strictEqual(afterOpTamper.data.valid, false);
    assert.strictEqual(afterOpTamper.data.approval.affectedExecutionId, execId1);
    assert.ok(afterOpTamper.data.approval.invalidatedAt);
    await assert.rejects(getAuthorizedPlanOperations(execId1), /invalidated|not approved/i);

    // 14: Pending approval invalidation after source file drift on disk
    const execIdPendingDrift = await startTask();
    await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execIdPendingDrift)}/organization-plan`, {});
    fs.appendFileSync(path.join(httpIn, 'py_hw.py'), '\n# user modified after plan');

    const pendingStatusAfterDrift = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execIdPendingDrift)}/organization-plan/approval`);
    assert.strictEqual(pendingStatusAfterDrift.data.approval.status, 'invalidated', 'Pending plan must transition to invalidated on source drift');
    assert.strictEqual(pendingStatusAfterDrift.data.valid, false);
    const approveAfterDrift = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execIdPendingDrift)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(approveAfterDrift.status, 409);

    // 15 & 16: Concurrent approval and permission modification must NEVER leave status='approved' with revoked copy!
    for (let round = 0; round < 3; round += 1) {
      await httpRequest(baseUrl, 'PUT', `/api/workflows/${encodeURIComponent(wfId)}/permissions`, { approvedGrants: baseGrants });
      const execConcurrent = await startTask();
      await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execConcurrent)}/organization-plan`, {});

      const [rApprove, rPerm] = await Promise.allSettled([
        httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execConcurrent)}/organization-plan/approve`, { approved: true }),
        httpRequest(baseUrl, 'PUT', `/api/workflows/${encodeURIComponent(wfId)}/permissions`, {
          approvedGrants: { ...baseGrants, actionPermissions: { ...baseGrants.actionPermissions, copy: false } }
        })
      ]);
      assert.strictEqual(rPerm.status, 'fulfilled');
      assert.strictEqual(rPerm.value.status, 200);
      assert.strictEqual(rApprove.status, 'fulfilled');

      const finalStatus = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execConcurrent)}/organization-plan/approval`);
      assert.strictEqual(finalStatus.data.approval.status, 'invalidated', `Round ${round}: concurrent revoke must end invalidated`);
      assert.strictEqual(finalStatus.data.valid, false);
    }

    // Restore valid permissions for restart test (17)
    await httpRequest(baseUrl, 'PUT', `/api/workflows/${encodeURIComponent(wfId)}/permissions`, { approvedGrants: baseGrants });
    const execRestart = await startTask();
    await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execRestart)}/organization-plan`, {});
    const restartApprove = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execRestart)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(restartApprove.status, 200);
    assert.strictEqual(restartApprove.data.approval.status, 'approved');

    // Verify audit chain consistency (18)
    const ledgerCheck = readAuditLedger();
    assert.strictEqual(ledgerCheck.valid, true);
    assert.ok(ledgerCheck.entries.some((e) => e.agentTaskId === execId1 && e.event === 'AGENT_PLAN_APPROVAL_INVALIDATED'));
    assert.ok(ledgerCheck.entries.some((e) => e.agentTaskId === execIdPendingDrift && e.event === 'AGENT_PLAN_APPROVAL_INVALIDATED'));

    // Close in-process server, then verify persistence across a true child-process server restart (17)
    await new Promise((resolve) => server.close(resolve));
    const childCode = `
      const http = require('http');
      const { GeminiClient } = require('./src/geminiClient');
      GeminiClient.prototype.assertConfigured = () => {};
      const app = require('./server');
      const s = http.createServer(app);
      s.listen(0, '127.0.0.1', () => console.log('READY:' + s.address().port));
    `;
    const child = spawn(process.execPath, ['-e', childCode], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    const childPort = await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { const m = d.toString().match(/READY:(\d+)/); if (m) resolve(Number(m[1])); });
      child.on('error', reject);
    });
    try {
      const postRestart = await httpRequest(`http://127.0.0.1:${childPort}`, 'GET', `/api/executions/${encodeURIComponent(execRestart)}/organization-plan/approval`);
      assert.strictEqual(postRestart.status, 200);
      assert.strictEqual(postRestart.data.approval.status, 'approved');
      assert.strictEqual(postRestart.data.valid, true);
      assert.strictEqual(readAuditLedger().valid, true);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  } finally {
    GeminiClient.prototype.assertConfigured = origAssert;
    GeminiClient.prototype.aiRequestJson = origJson;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    for (const [f, content] of backups.entries()) {
      if (content !== null) fs.writeFileSync(f, content);
      else if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  try {
    await testFingerprintAndValidatorHardening();
    await testExecutionLifecycleConcurrencyAndRestart();
    console.log('Milestone 3C approval integrity, canonical fingerprinting, outputRoot validation, concurrency, and restart verification passed (all 18 scenarios).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
