const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const app = require('../server');
const { GeminiClient } = require('../src/geminiClient');
const { PROJECT_ROOT, SANDBOX_ROOT } = require('../src/sandboxGuard');
const {
  FILES,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  readAuditLedger
} = require('../src/storage');
const { getAgentTasks, saveAgentTasks } = require('../src/storage');
const { buildContextSnapshot } = require('../src/context/contextManager');
const { validateCollegeOrganizationPlan, computePlanFingerprint } = require('../src/planning/collegePlanValidator');

const base = path.join(SANDBOX_ROOT, 'college_milestone3b_verify');
const rel = (name) => `./sandbox_demo/college_milestone3b_verify/${name}`;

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

function op(id, sourceRelativePath, category, type = 'COPY', confidence = 0.92, review = false) {
  return {
    operationId: id,
    sourceRelativePath,
    suggestedCategory: category,
    suggestedDestinationCategory: category,
    operationType: type,
    confidence,
    reasoning: `Server-validated rationale for ${sourceRelativePath}.`,
    warnings: [],
    requiresUserReview: review
  };
}

async function testUnitValidationScenarios() {
  const dir = path.join(base, 'unit_ws');
  const outDir = path.join(base, 'unit_out');
  fs.mkdirSync(path.join(dir, 'subA'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'subB'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'Python'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'subA', 'py_script.py'), 'import pandas as pd\ndef solve(): return 1\n');
  fs.writeFileSync(path.join(dir, 'subA', 'coa_unit.txt'), 'COA ALU pipelining cache memory.');
  fs.writeFileSync(path.join(dir, 'subA', 'empty.txt'), '');
  fs.writeFileSync(path.join(dir, 'subB', 'broken.pdf'), '%PDF-CORRUPT');
  // Existing destination collision file on disk
  fs.writeFileSync(path.join(outDir, 'Python', 'existing_target.py'), 'already present on disk');
  fs.writeFileSync(path.join(dir, 'subB', 'existing_target.py'), 'import numpy as np\ndef f(): return 2\n');

  const grants = {
    READ: [rel('unit_ws')],
    WRITE: [rel('unit_out')],
    ALLOWED_DELETE_PREFIXES: [],
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true,
    actionPermissions: {
      read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true
    }
  };

  const snap = await buildContextSnapshot({
    id: 'm3b-unit',
    instruction: 'Validate organization plan',
    snapshotEntries: [],
    grants,
    taskContext: { outputTarget: rel('unit_out'), workflowDefinition: { expectedFolders: [] } }
  }, { expectedFolders: [] });

  // 1. Trusted sourceMetadata comes ONLY from server snapshot, NOT from Gemini fields
  const cleanSnap = {
    ...snap,
    files: snap.files.filter((f) => ['py_script.py', 'coa_unit.txt', 'empty.txt'].includes(f.name))
  };
  const validPlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        { ...op('op-1', 'subA/py_script.py', 'Python', 'COPY', 0.95, false), sha256: 'SPOOFED_HASH', size: 999999 },
        op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY', 0.88, false),
        op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)
      ]
    },
    contextSnapshot: cleanSnap,
    grants,
    outputRoot: rel('unit_out')
  });
  assert.strictEqual(validPlan.valid, true);
  assert.strictEqual(validPlan.canApprove, true);
  assert.strictEqual(validPlan.counts.totalScannedFiles, 3);
  assert.strictEqual(validPlan.counts.copyCount, 2);
  assert.strictEqual(validPlan.counts.skippedCount, 1);
  assert.strictEqual(validPlan.counts.notProposedCount, 0);
  const pyValidated = validPlan.operations.find((o) => o.sourceRelativePath === 'subA/py_script.py');
  assert.strictEqual(pyValidated.sourceMetadata.sha256, cleanSnap.files.find((f) => f.name === 'py_script.py').sha256);
  assert.notStrictEqual(pyValidated.sourceMetadata.sha256, 'SPOOFED_HASH');
  assert.strictEqual(pyValidated.calculatedDestinationPath, `${rel('unit_out')}/Python/py_script.py`);

  // 2. Missing operations -> marked NOT_PROPOSED & blocks approval
  const missingPlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY', 0.95, false)] },
    contextSnapshot: cleanSnap,
    grants
  });
  assert.strictEqual(missingPlan.valid, false);
  assert.strictEqual(missingPlan.canApprove, false);
  assert.strictEqual(missingPlan.counts.notProposedCount, 2);
  assert.ok(missingPlan.operations.some((o) => o.operationType === 'NOT_PROPOSED'));
  assert.ok(missingPlan.validationErrors.some((e) => e.code === 'MISSING_FILE_COVERAGE'));

  // 3. Duplicate operations
  const dupOpsPlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        op('dup-id', 'subA/py_script.py', 'Python'),
        op('dup-id', 'subA/coa_unit.txt', 'COA'),
        op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true),
        op('op-4', 'subA/py_script.py', 'Python')
      ]
    },
    contextSnapshot: cleanSnap,
    grants
  });
  assert.strictEqual(dupOpsPlan.valid, false);
  assert.ok(dupOpsPlan.validationErrors.some((e) => e.code === 'DUPLICATE_OPERATION_ID'));
  assert.ok(dupOpsPlan.validationErrors.some((e) => e.code === 'DUPLICATE_SOURCE_OPERATION'));

  // 4. Existing destination collision
  const existingDestPlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        op('op-1', 'subB/existing_target.py', 'Python', 'COPY', 0.95, false),
        op('op-2', 'subA/py_script.py', 'Python', 'COPY', 0.95, false),
        op('op-3', 'subA/coa_unit.txt', 'COA', 'COPY', 0.9, false),
        op('op-4', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true),
        op('op-5', 'subB/broken.pdf', 'Needs_Review', 'REVIEW', 0, true)
      ]
    },
    contextSnapshot: snap,
    grants,
    outputRoot: rel('unit_out')
  });
  assert.strictEqual(existingDestPlan.canApprove, false);
  assert.ok(existingDestPlan.collisions.some((c) => c.type === 'EXISTING_DESTINATION_COLLISION'));
  const collidingExisting = existingDestPlan.operations.find((o) => o.sourceRelativePath === 'subB/existing_target.py');
  assert.strictEqual(collidingExisting.operationType, 'REVIEW');
  assert.strictEqual(collidingExisting.requiresUserReview, true);

  // 5 & 6. Two source files targeting same destination + Windows case-insensitive collision
  const syntheticSnap = {
    scanComplete: true,
    scanIncomplete: false,
    hashingComplete: true,
    duplicateAnalysisComplete: true,
    files: [
      { path: `${rel('unit_ws')}/a/Notes.txt`, relativePath: 'a/Notes.txt', name: 'Notes.txt', size: 10, sha256: 'a'.repeat(64), hashStatus: 'hashed', contentAnalyzed: true, detectedSubject: 'COA' },
      { path: `${rel('unit_ws')}/b/notes.txt`, relativePath: 'b/notes.txt', name: 'notes.txt', size: 12, sha256: 'b'.repeat(64), hashStatus: 'hashed', contentAnalyzed: true, detectedSubject: 'COA' },
      { path: `${rel('unit_ws')}/c/Notes.txt`, relativePath: 'c/Notes.txt', name: 'Notes.txt', size: 14, sha256: 'c'.repeat(64), hashStatus: 'hashed', contentAnalyzed: true, detectedSubject: 'COA' }
    ]
  };
  const collisionPlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        op('op-1', 'a/Notes.txt', 'COA', 'COPY'),
        op('op-2', 'b/notes.txt', 'COA', 'COPY'),
        op('op-3', 'c/Notes.txt', 'COA', 'COPY')
      ]
    },
    contextSnapshot: syntheticSnap,
    grants
  });
  assert.strictEqual(collisionPlan.canApprove, false);
  assert.ok(collisionPlan.collisions.some((c) => c.type === 'CASE_INSENSITIVE_COLLISION'));
  assert.ok(collisionPlan.operations.every((o) => o.operationType === 'REVIEW' && o.requiresUserReview === true));

  // 7, 8, 9. Reserved Windows filename, Path traversal, Invalid category
  const unsafeSnap = {
    scanComplete: true, hashingComplete: true, duplicateAnalysisComplete: true,
    files: [{ path: `${rel('unit_ws')}/CON.txt`, relativePath: 'CON.txt', name: 'CON.txt', size: 10, sha256: 'd'.repeat(64), hashStatus: 'hashed', contentAnalyzed: true }]
  };
  const unsafePlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        op('op-1', 'CON.txt', '../BadCat', 'COPY'),
        op('op-2', '../outside/evil.txt', 'Python', 'COPY')
      ]
    },
    contextSnapshot: unsafeSnap,
    grants
  });
  assert.strictEqual(unsafePlan.valid, false);
  assert.ok(unsafePlan.validationErrors.some((e) => e.code === 'RESERVED_WINDOWS_FILENAME'));
  assert.ok(unsafePlan.validationErrors.some((e) => e.code === 'PATH_TRAVERSAL'));
  assert.ok(unsafePlan.validationErrors.some((e) => e.code === 'INVALID_CATEGORY'));

  // 10 & 11. Missing READ, WRITE, and COPY permissions
  const noReadPlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY'), op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'), op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)] },
    contextSnapshot: cleanSnap,
    grants: { ...grants, READ: [rel('other_dir')] }
  });
  assert.strictEqual(noReadPlan.canApprove, false);
  assert.ok(noReadPlan.blockingConditions.some((b) => b.code === 'MISSING_READ_PERMISSION'));

  const noWritePlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY'), op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'), op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)] },
    contextSnapshot: cleanSnap,
    grants: { ...grants, WRITE: [rel('other_write_dir')] },
    outputRoot: rel('unit_out')
  });
  assert.strictEqual(noWritePlan.canApprove, false);
  assert.ok(noWritePlan.blockingConditions.some((b) => b.code === 'MISSING_WRITE_PERMISSION'));

  const emptyWritePlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY'), op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'), op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)] },
    contextSnapshot: cleanSnap,
    grants: { ...grants, WRITE: [] }
  });
  assert.strictEqual(emptyWritePlan.canApprove, false);
  assert.ok(emptyWritePlan.blockingConditions.some((b) => b.code === 'MISSING_WRITE_PERMISSION'));

  const noCopyPlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY'), op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'), op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)] },
    contextSnapshot: cleanSnap,
    grants: { ...grants, actionPermissions: { ...grants.actionPermissions, copy: false } }
  });
  assert.strictEqual(noCopyPlan.canApprove, false);
  assert.ok(noCopyPlan.blockingConditions.some((b) => b.code === 'MISSING_COPY_PERMISSION'));

  // 12 & 13. Incomplete hashing & incomplete duplicate analysis
  const incHashPlan = validateCollegeOrganizationPlan({
    plan: { operations: [op('op-1', 'subA/py_script.py', 'Python', 'COPY'), op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'), op('op-3', 'subA/empty.txt', 'Needs_Review', 'SKIP', 0, true)] },
    contextSnapshot: { ...cleanSnap, hashingComplete: false, duplicateAnalysisComplete: false },
    grants
  });
  assert.strictEqual(incHashPlan.canApprove, false);
  assert.ok(incHashPlan.blockingConditions.some((b) => b.code === 'HASHING_INCOMPLETE'));
  assert.ok(incHashPlan.blockingConditions.some((b) => b.code === 'DUPLICATE_ANALYSIS_INCOMPLETE'));

  // 14. Empty & corrupted files cannot be COPY
  const emptyCorruptPlan = validateCollegeOrganizationPlan({
    plan: {
      operations: [
        op('op-1', 'subA/py_script.py', 'Python', 'COPY'),
        op('op-2', 'subA/coa_unit.txt', 'COA', 'COPY'),
        op('op-3', 'subA/empty.txt', 'General_Notes', 'COPY'),
        op('op-4', 'subB/broken.pdf', 'General_Notes', 'COPY')
      ]
    },
    contextSnapshot: {
      ...snap,
      files: snap.files.filter((f) => ['py_script.py', 'coa_unit.txt', 'empty.txt', 'broken.pdf'].includes(f.name))
    },
    grants
  });
  assert.strictEqual(emptyCorruptPlan.canApprove, false);
  assert.ok(emptyCorruptPlan.blockingConditions.some((b) => b.code === 'RISKY_COPY_EMPTY_FILE'));
  assert.ok(emptyCorruptPlan.blockingConditions.some((b) => b.code === 'RISKY_COPY_CORRUPTED_FILE'));
  assert.strictEqual(emptyCorruptPlan.operations.find((o) => o.sourceRelativePath === 'subA/empty.txt').operationType, 'REVIEW');
  assert.strictEqual(emptyCorruptPlan.operations.find((o) => o.sourceRelativePath === 'subB/broken.pdf').operationType, 'REVIEW');
}

async function testHttpApprovalLifecycle() {
  const httpIn = path.join(base, 'http_in');
  const httpOut = path.join(base, 'http_out');
  fs.mkdirSync(path.join(httpIn, 'Random'), { recursive: true });
  fs.mkdirSync(httpOut, { recursive: true });
  fs.writeFileSync(path.join(httpIn, 'Random', 'py_lab.py'), 'import numpy as np\ndef calc(): return 42\n');
  fs.writeFileSync(path.join(httpIn, 'Random', 'coa_hw.txt'), 'Computer Organization and Architecture ALU cache pipeline.');
  fs.writeFileSync(path.join(httpIn, 'Random', 'blank.txt'), '');

  const backupFiles = [FILES.workflows, FILES.installed, FILES.agentTasks, FILES.auditLedger];
  const backups = new Map(backupFiles.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const origAssert = GeminiClient.prototype.assertConfigured;
  const origJson = GeminiClient.prototype.aiRequestJson;
  let mockOperationsFactory = () => [
    op('op-h1', 'Random/py_lab.py', 'Python', 'COPY', 0.95, false),
    op('op-h2', 'Random/coa_hw.txt', 'COA', 'COPY', 0.91, false),
    op('op-h3', 'Random/blank.txt', 'Needs_Review', 'SKIP', 0, true)
  ];
  GeminiClient.prototype.assertConfigured = () => {};
  GeminiClient.prototype.aiRequestJson = async () => ({
    planSummary: 'Validated College Organizer test plan.',
    operations: mockOperationsFactory()
  });

  try {
    const wfId = 'm3b-http-approval-wf';
    saveWorkflows([
      ...getWorkflows().filter((w) => w.id !== wfId),
      { id: wfId, name: 'M3B Approval Workflow', permissions: { READ: [rel('http_in')], WRITE: [rel('http_out')], ALLOWED_DELETE_PREFIXES: [] }, stepsTemplate: [] }
    ]);
    saveInstalled([
      ...getInstalled().filter((i) => i.workflowId !== wfId),
      {
        workflowId: wfId,
        installedAt: new Date().toISOString(),
        approvedGrants: {
          READ: [rel('http_in')], WRITE: [rel('http_out')], ALLOWED_DELETE_PREFIXES: [],
          requireApprovalForOverwrite: true, requireApprovalForDelete: true,
          actionPermissions: { read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true }
        }
      }
    ]);

    const startRes = await httpRequest(baseUrl, 'POST', '/api/executions', { workflowId: wfId, targetPath: rel('http_in'), instruction: 'Validate and approve.' });
    assert.strictEqual(startRes.status, 202);
    const execId = startRes.data.execution.id;

    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const st = (await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}`)).data.execution;
      if (st.status === 'awaiting_plan_confirmation') break;
    }

    // 15. Blocker plan (COPY on empty file) must reject approval (409)
    mockOperationsFactory = () => [
      op('op-b1', 'Random/py_lab.py', 'Python', 'COPY', 0.95, false),
      op('op-b2', 'Random/coa_hw.txt', 'COA', 'COPY', 0.91, false),
      op('op-b3', 'Random/blank.txt', 'General_Notes', 'COPY', 0.4, false)
    ];
    const blockedPlanGen = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
    assert.strictEqual(blockedPlanGen.status, 200);
    assert.strictEqual(blockedPlanGen.data.validatedPlan.canApprove, false);

    const blockedApproveRes = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(blockedApproveRes.status, 409);

    // 16 & 20 & 22. Valid plan -> reject arbitrary operations (400) -> explicit approval (200) + zero disk writes!
    mockOperationsFactory = () => [
      op('op-v1', 'Random/py_lab.py', 'Python', 'COPY', 0.95, false),
      op('op-v2', 'Random/coa_hw.txt', 'COA', 'COPY', 0.91, false),
      op('op-v3', 'Random/blank.txt', 'Needs_Review', 'SKIP', 0, true)
    ];
    const validPlanGen = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
    assert.strictEqual(validPlanGen.status, 200);
    assert.strictEqual(validPlanGen.data.validatedPlan.canApprove, true);
    const planId = validPlanGen.data.validatedPlan.planId;
    const planFp = validPlanGen.data.approval.planFingerprint;

    const getPlanRes = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}/organization-plan`);
    assert.strictEqual(getPlanRes.status, 200);
    assert.strictEqual(getPlanRes.data.validatedPlan.planId, planId);

    const arbitraryOpAttempt = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, {
      approved: true,
      operations: [op('evil', 'Random/py_lab.py', 'COA', 'COPY')]
    });
    assert.strictEqual(arbitraryOpAttempt.status, 400);

    const approveRes = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, {
      approved: true,
      expectedPlanId: planId,
      expectedPlanFingerprint: planFp
    });
    assert.strictEqual(approveRes.status, 200);
    assert.strictEqual(approveRes.data.approval.status, 'approved');
    assert.strictEqual(approveRes.data.approval.approvedPlanId, planId);
    assert.strictEqual(approveRes.data.approval.planFingerprint, planFp);
    assert.ok(approveRes.data.approval.approvedAt);
    assert.strictEqual(approveRes.data.approval.approvedOperations.length, 3);
    assert.strictEqual(fs.readdirSync(httpOut).length, 0, 'Plan approval must NOT execute any filesystem writes or create folders');

    // UI render check
    const appSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
    const escMatch = appSource.match(/function escHtml[\s\S]*?function applyContextRescanResponse[\s\S]*?\n\}/);
    const renderOrgMatch = appSource.match(/function renderOrganizationPlanReview[\s\S]*?\n\}/);
    const uiCtx = {};
    vm.runInNewContext(`${escMatch[0]};\n${renderOrgMatch[0]};\nthis.renderOrganizationPlanReview = renderOrganizationPlanReview;`, uiCtx);
    const approvedHtml = uiCtx.renderOrganizationPlanReview(approveRes.data.execution);
    assert.ok(approvedHtml.includes('APPROVED'));
    assert.ok(approvedHtml.includes('Permission validation'));
    assert.ok(approvedHtml.includes('Risk validation'));
    assert.ok(approvedHtml.includes('id="btn-approve-org-plan"') && approvedHtml.includes('disabled'));

    // 19. Approval invalidated after plan modification
    const storedTasks = getAgentTasks();
    const targetIdx = storedTasks.findIndex((t) => t.id === execId);
    storedTasks[targetIdx].organizationPlan.plan.operations[0].suggestedDestinationCategory = 'Physics';
    saveAgentTasks(storedTasks);

    const afterTamperStatus = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approval`);
    assert.strictEqual(afterTamperStatus.status, 200);
    assert.strictEqual(afterTamperStatus.data.approval.status, 'invalidated');
    assert.strictEqual(afterTamperStatus.data.valid, false);

    // Regenerate & re-approve cleanly, then test 18: invalidation after permission change!
    const regen2 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
    assert.strictEqual(regen2.status, 200);
    const reApprove2 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(reApprove2.status, 200);

    const permChangeRes = await httpRequest(baseUrl, 'PUT', `/api/workflows/${encodeURIComponent(wfId)}/permissions`, {
      approvedGrants: {
        READ: [rel('http_in')], WRITE: [rel('http_out')], ALLOWED_DELETE_PREFIXES: [],
        actionPermissions: { read: true, write: true, create: true, move: false, copy: false, delete: false, rename: false, execute_workflow: true, generate_document: true }
      }
    });
    assert.strictEqual(permChangeRes.status, 200);

    const afterPermStatus = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approval`);
    assert.strictEqual(afterPermStatus.data.approval.status, 'invalidated');
    assert.strictEqual(afterPermStatus.data.valid, false);

    // Restore copy permission, regenerate & approve, then test 17: invalidation after rescan!
    await httpRequest(baseUrl, 'PUT', `/api/workflows/${encodeURIComponent(wfId)}/permissions`, {
      approvedGrants: {
        READ: [rel('http_in')], WRITE: [rel('http_out')], ALLOWED_DELETE_PREFIXES: [],
        actionPermissions: { read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true }
      }
    });
    await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
    const reApprove3 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, { approved: true });
    assert.strictEqual(reApprove3.status, 200);

    const rescanRes = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/rescan-context`, {});
    assert.strictEqual(rescanRes.status, 200);
    assert.strictEqual(rescanRes.data.execution.planApproval.status, 'invalidated');

    // Rejection flow also logs AGENT_PLAN_APPROVAL_REJECTED cleanly
    await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
    const rejectRes = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan/approve`, { approved: false, reason: 'User wants manual check' });
    assert.strictEqual(rejectRes.status, 200);
    assert.strictEqual(rejectRes.data.approval.status, 'rejected');

    // 21. Verify hash-chained audit ledger events
    const ledger = readAuditLedger();
    assert.strictEqual(ledger.valid, true);
    const eventNames = new Set(ledger.entries.filter((e) => e.agentTaskId === execId).map((e) => e.event));
    for (const expectedEvent of [
      'AGENT_PLAN_GENERATED',
      'AGENT_PLAN_VALIDATED',
      'AGENT_PLAN_APPROVAL_REQUESTED',
      'AGENT_PLAN_APPROVAL_ACCEPTED',
      'AGENT_PLAN_APPROVAL_REJECTED',
      'AGENT_PLAN_APPROVAL_INVALIDATED'
    ]) {
      assert.ok(eventNames.has(expectedEvent), `Expected audit event ${expectedEvent} in hash-chained ledger`);
    }
  } finally {
    GeminiClient.prototype.assertConfigured = origAssert;
    GeminiClient.prototype.aiRequestJson = origJson;
    await new Promise((resolve) => server.close(resolve));
    for (const [f, content] of backups.entries()) {
      if (content !== null) fs.writeFileSync(f, content);
      else if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  try {
    await testUnitValidationScenarios();
    await testHttpApprovalLifecycle();
    console.log('Milestone 3B plan validation, explicit approval, invalidation, and audit verification passed (all 22 scenarios).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
