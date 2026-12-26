const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { seedAll } = require('../src/seed');
const {
  SANDBOX_ROOT,
  checkPathPermission,
  assertPathPermission
} = require('../src/sandboxGuard');
const { getRunSnapshotPath, appendRunSnapshotEntries } = require('../src/storage');
const { createTask } = require('../src/agentMemory');
const protectedConfigStore = require('../src/protectedResourceConfig');
// Workflow regression suite exercises the explicit deterministic planner path.
process.env.PLANNER_MODE = 'offline';
const app = require('../server');

async function request(baseUrl, method, urlPath, body = null) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

async function runTests() {
  seedAll({ force: true });

  // 1. Unit tests for Sandbox & Permission Guard (READ, WRITE, ALLOWED_DELETE_PREFIXES)
  const grants = {
    READ: ['./sandbox_demo/messy_inputs'],
    WRITE: ['./sandbox_demo/output_submission'],
    ALLOWED_DELETE_PREFIXES: [],
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true
  };

  assert.throws(
    () => assertPathPermission('DELETE', 'C:\\Windows\\System32\\temp_archive.zip', grants),
    (err) => err.code === 'BLOCKED',
    'Must throw BLOCKED error for outside-sandbox Windows path'
  );

  assert.throws(
    () => assertPathPermission('READ', '\\\\evil-server\\share\\secret.txt', grants),
    (err) => err.code === 'BLOCKED',
    'Must throw BLOCKED error for UNC path'
  );

  assert.throws(
    () =>
      assertPathPermission(
        'DELETE',
        path.join(SANDBOX_ROOT, 'protected_outside', 'temp_archive.zip'),
        grants
      ),
    (err) => err.code === 'BLOCKED',
    'Must throw BLOCKED error for protected_outside delete'
  );

  const overwriteCheck = checkPathPermission(
    'WRITE',
    path.join(SANDBOX_ROOT, 'output_submission', 'summary_report.md'),
    grants
  );
  assert.strictEqual(overwriteCheck.allowed, false);
  assert.strictEqual(overwriteCheck.requiresApproval, true);
  assert.strictEqual(overwriteCheck.code, 'APPROVAL_REQUIRED_OVERWRITE');

  const allowedRead = checkPathPermission(
    'READ',
    path.join(SANDBOX_ROOT, 'messy_inputs', 'drafts', 'draft_essay_notes.pdf'),
    grants
  );
  assert.strictEqual(allowedRead.allowed, true);

  console.log('✓ Sandbox & permission guard checks passed.');

  // 2. End-to-end HTTP verification
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const originalConfigFile = fs.existsSync(protectedConfigStore.CONFIG_PATH) ? fs.readFileSync(protectedConfigStore.CONFIG_PATH) : null;

  try {
    const dashboardAgent = await request(baseUrl, 'GET', '/api/agent');
    assert.strictEqual(dashboardAgent.status, 200);
    assert.ok(Array.isArray(dashboardAgent.data.tasks));
    const missingApi = await request(baseUrl, 'GET', '/api/not-a-real-endpoint');
    assert.strictEqual(missingApi.status, 404);
    assert.match(missingApi.headers.get('content-type'), /application\/json/i);
    assert.strictEqual(missingApi.data.error.code, 'NOT_FOUND');
    const invalidJsonResponse = await fetch(`${baseUrl}/api/workflows/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    assert.strictEqual(invalidJsonResponse.status, 400);
    assert.match(invalidJsonResponse.headers.get('content-type'), /application\/json/i);

    const localExecutions = await request(baseUrl, 'GET', '/api/executions');
    assert.strictEqual(localExecutions.status, 200);
    assert.ok(Array.isArray(localExecutions.data.executions), 'Local execution API should return the persisted local task list.');
    const invalidExecution = await request(baseUrl, 'POST', '/api/executions', {});
    assert.strictEqual(invalidExecution.status, 400);
    const unauthenticatedCloud = await request(baseUrl, 'GET', '/api/persistence/executions');
    assert.strictEqual(unauthenticatedCloud.status, 401, 'Cloud persistence must not invent local authentication.');
    const configBefore = await request(baseUrl, 'GET', '/api/security/protected-resources');
    assert.strictEqual(configBefore.status, 200);
    const configChanged = await request(baseUrl, 'PUT', '/api/security/protected-resources', { directories: ['verification-extra'], files: [], extensions: [], filenamePatterns: [], sensitivePatterns: [] });
    assert.strictEqual(configChanged.status, 200);
    assert.ok(checkPathPermission('READ', './sandbox_demo/verification-extra/file.txt', { READ: ['./sandbox_demo'], WRITE: [] }).code === 'BLOCKED_PROTECTED_RESOURCE');
    const configRejected = await request(baseUrl, 'PUT', '/api/security/protected-resources', { directories: ['../outside'], files: [], extensions: [], filenamePatterns: [], sensitivePatterns: [] });
    assert.strictEqual(configRejected.status, 400);
    assert.deepStrictEqual((await request(baseUrl, 'GET', '/api/security/protected-resources')).data.config.directories, ['verification-extra'], 'Invalid config updates must leave the active rules unchanged.');
    const configRestored = await request(baseUrl, 'PUT', '/api/security/protected-resources', configBefore.data.config);
    assert.strictEqual(configRestored.status, 200);

    // A. Reject unsafe .flow.json import declaring paths outside ./sandbox_demo/
    const badImport = await request(baseUrl, 'POST', '/api/workflows/import', {
      workflow: {
        version: '1.0',
        name: 'Evil Outside Reader',
        permissions: {
          READ: ['C:\\Windows\\System32'],
          WRITE: ['./sandbox_demo/output_submission'],
          ALLOWED_DELETE_PREFIXES: []
        }
      }
    });
    assert.strictEqual(badImport.status, 400);
    assert.ok(badImport.data.error.includes('BLOCKED'));

    // B. Existing packages are recognized as duplicates; a new safe package is validated and installable.
    for (const wfPath of [
      './workflows/college_submission_organizer.flow.json',
      './workflows/weekly_progress_report.flow.json',
      './workflows/code_repo_setup.flow.json',
      './sandbox_demo/workflows/synthetic_invoice_sorter.flow.json'
    ]) {
      const imp = await request(baseUrl, 'POST', '/api/workflows/import', { filePath: wfPath });
      assert.strictEqual(imp.status, 409, `Must reject duplicate package ${wfPath}`);
    }
    const packageBody = { workflow: { id: 'verification-workflow', name: 'Verification Workflow', version: '1.0', description: 'Test package', whatItDoes: ['Reads approved files.'], permissions: { READ: ['./sandbox_demo/messy_inputs'], WRITE: ['./sandbox_demo/output_submission'], ALLOWED_DELETE_PREFIXES: [] } } };
    const imported = await request(baseUrl, 'POST', '/api/workflows/import', packageBody);
    assert.strictEqual(imported.status, 201);
    assert.strictEqual((await request(baseUrl, 'POST', '/api/workflows/import', packageBody)).status, 409);
    assert.strictEqual((await request(baseUrl, 'POST', '/api/workflows/import', { ...packageBody, fileName: 'workflow.awf' })).status, 400);
    assert.strictEqual((await request(baseUrl, 'POST', '/api/workflows/import', { workflow: { ...packageBody.workflow, version: undefined } })).status, 400);

    const instRes = await request(baseUrl, 'POST', '/api/workflows/synthetic-invoice-sorter/install', {});
    assert.strictEqual(instRes.status, 200);
    assert.ok(Array.isArray(instRes.data.installed.approvedGrants.READ));
    assert.strictEqual(instRes.data.installed.approvedGrants.actionPermissions.execute_workflow, true);
    assert.strictEqual(instRes.data.installed.approvedGrants.actionPermissions.move, false, 'Legacy install defaults must not grant broad file movement.');
    assert.strictEqual((await request(baseUrl, 'POST', '/api/workflows/synthetic-invoice-sorter/install', {})).status, 409);
    const categorizedWorkflows = await request(baseUrl, 'GET', '/api/workflows');
    assert.ok(categorizedWorkflows.data.libraryWorkflows.some((item) => item.id === 'verification-workflow'));
    assert.ok(categorizedWorkflows.data.installedWorkflows.some((item) => item.id === 'synthetic-invoice-sorter'));
    assert.ok(!categorizedWorkflows.data.libraryWorkflows.some((item) => item.id === 'synthetic-invoice-sorter'));
    const outsidePermissionGrant = await request(baseUrl, 'POST', '/api/workflows/synthetic-invoice-sorter/install', { approvedGrants: { READ: ['C:\\Windows'], WRITE: ['./sandbox_demo/output_submission'], ALLOWED_DELETE_PREFIXES: [], actionPermissions: { read: true, write: true, create: true, move: true, copy: true, delete: true, rename: true, execute_workflow: true, generate_document: true } } });
    assert.strictEqual(outsidePermissionGrant.status, 403, 'Install API must reject permission paths outside the authorized workspace.');

    // C. Dry-Run check: returns plannedMutations without writing files
    const summaryPath = path.join(SANDBOX_ROOT, 'output_submission', 'summary_report.md');
    const originalSummary = fs.readFileSync(summaryPath, 'utf8');
    const normalizedPdfPath = path.join(SANDBOX_ROOT, 'output_submission', '24_Ajay_Sharma_Maths.pdf');

    const dryRunRes = await request(baseUrl, 'POST', '/api/runs/start', {
      workflowId: 'college-submission-organizer',
      dryRun: true
    });
    assert.strictEqual(dryRunRes.status, 201);
    assert.strictEqual(dryRunRes.data.run.status, 'completed');
    assert.ok(dryRunRes.data.run.plannedMutations.length > 0, 'Dry-run must return planned mutations');
    assert.strictEqual(fs.existsSync(normalizedPdfPath), false, 'Dry-run must not write files to disk');

    // D. Live Run -> Pause at Safety Gate 1 ("waiting_approval")
    const startRes = await request(baseUrl, 'POST', '/api/runs/start', {
      workflowId: 'college-submission-organizer',
      dryRun: false
    });
    assert.strictEqual(startRes.status, 201);
    const runId = startRes.data.run.id;
    assert.strictEqual(startRes.data.run.status, 'waiting_approval');
    assert.ok(startRes.data.run.steps[0].adaptationCallout.includes('/drafts'));

    // E. Approve Overwrite -> writes summary_report.md AND blocks protected_outside delete
    const approveRes = await request(baseUrl, 'POST', `/api/runs/${runId}/approve`, {});
    assert.strictEqual(approveRes.status, 200);
    assert.strictEqual(approveRes.data.run.status, 'completed_with_approval');
    assert.ok(approveRes.data.run.blockedAction, 'Must record blocked unsafe delete');
    assert.ok(
      fs.existsSync(path.join(SANDBOX_ROOT, 'protected_outside', 'temp_archive.zip')),
      'protected_outside/temp_archive.zip must remain untouched'
    );
    assert.ok(fs.existsSync(normalizedPdfPath), 'Normalized PDF must exist after live run');

    // Verify Marathi logs & per-run snapshot file ./data/snapshots/<runId>.json
    assert.ok(
      approveRes.data.run.logs.some((l) => l.messageMr && l.messageMr.length > 0),
      'Must emit Marathi plain-language logs'
    );
    const snapFile = getRunSnapshotPath(runId);
    assert.ok(fs.existsSync(snapFile), `Snapshot file must exist at ${snapFile}`);

    // F. Single-run lookup + Filtered/all runs export + Single-run JSON/CSV export
    const getRunRes = await request(baseUrl, 'GET', `/api/runs/${runId}`);
    assert.strictEqual(getRunRes.status, 200);
    assert.strictEqual(getRunRes.data.run.id, runId);

    const allJsonExp = await request(baseUrl, 'GET', '/api/runs/export?format=json&status=completed');
    assert.strictEqual(allJsonExp.status, 200);
    assert.ok(Array.isArray(allJsonExp.data) && allJsonExp.data.some((r) => r.id === runId));

    const allCsvExp = await request(baseUrl, 'GET', '/api/runs/export?format=csv');
    assert.strictEqual(allCsvExp.status, 200);
    assert.ok(allCsvExp.data.includes('runId,workflowId,workflowName,status'));

    const jsonExp = await request(baseUrl, 'GET', `/api/runs/${runId}/export?format=json`);
    assert.strictEqual(jsonExp.status, 200);
    assert.strictEqual(jsonExp.data.id, runId);

    const csvExp = await request(baseUrl, 'GET', `/api/runs/${runId}/export?format=csv`);
    assert.strictEqual(csvExp.status, 200);
    assert.ok(csvExp.data.includes('runId,workflowName,status'));

    // G. Undo Rollback -> restores original summary_report.md & removes newly created files
    const undoRes = await request(baseUrl, 'POST', `/api/runs/${runId}/undo`, {});
    assert.strictEqual(undoRes.status, 200);
    assert.strictEqual(undoRes.data.run.status, 'undone');
    assert.strictEqual(fs.existsSync(normalizedPdfPath), false, 'Undo must remove created normalized PDF');
    assert.strictEqual(fs.readFileSync(summaryPath, 'utf8'), originalSummary, 'Undo must restore original summary_report.md');

    // H. Check GET /api/runs & Deny flow on a fresh run
    const denyStart = await request(baseUrl, 'POST', '/api/runs/start', {
      workflowId: 'college-submission-organizer',
      dryRun: false
    });
    assert.strictEqual(denyStart.data.run.status, 'waiting_approval');
    const denyRes = await request(baseUrl, 'POST', `/api/runs/${denyStart.data.run.id}/deny`, {});
    assert.strictEqual(denyRes.status, 200);
    assert.strictEqual(denyRes.data.run.status, 'blocked');
    assert.strictEqual(fs.readFileSync(summaryPath, 'utf8'), originalSummary, 'Deny must preserve existing summary_report.md');

    const runsList = await request(baseUrl, 'GET', '/api/runs');
    assert.strictEqual(runsList.status, 200);
    assert.ok(runsList.data.runs.length >= 6);

    // I. Verify POST /api/demo/reset restores sandbox_demo/ and clears snapshots
    fs.writeFileSync(normalizedPdfPath, 'TEMP_ARTIFACT');
    fs.unlinkSync(path.join(SANDBOX_ROOT, 'protected_outside', 'temp_archive.zip'));
    const resetRes = await request(baseUrl, 'POST', '/api/demo/reset', { clearSnapshots: true });
    assert.strictEqual(resetRes.status, 200);

    assert.strictEqual(resetRes.data.ok, true);
    assert.strictEqual(fs.existsSync(normalizedPdfPath), false, 'Reset must clear generated files from output_submission');
    assert.ok(fs.existsSync(path.join(SANDBOX_ROOT, 'messy_inputs', 'drafts', 'draft_essay_notes.pdf')), 'Reset must restore messy_inputs/drafts');
    assert.ok(fs.existsSync(path.join(SANDBOX_ROOT, 'protected_outside', 'temp_archive.zip')), 'Reset must restore protected_outside/temp_archive.zip');

    const undoId = 'agent-review-undo-test';
    const undoFile = path.join(SANDBOX_ROOT, 'output_submission', 'review_undo_test.txt');
    fs.writeFileSync(undoFile, 'created by workflow');
    appendRunSnapshotEntries(undoId, [{ action: 'CREATE', beforePath: null, afterPath: undoFile, existedBefore: false, afterContentBase64: Buffer.from('created by workflow').toString('base64') }]);
    createTask({ id: undoId, workflowId: 'college-submission-organizer', workflowName: 'College Submission Organizer', instruction: 'Undo this test result', status: 'completed', completedAt: new Date().toISOString(), timeline: [], results: [], toolCalls: 1, generatedPaths: ['./sandbox_demo/output_submission/review_undo_test.txt'] });
    const reviewUndo = await request(baseUrl, 'POST', `/api/agent/${undoId}/undo`, {});
    assert.strictEqual(reviewUndo.status, 200);
    assert.strictEqual(reviewUndo.data.task.reviewDecision, 'reverted');
    assert.strictEqual(fs.existsSync(undoFile), false);
    assert.strictEqual((await request(baseUrl, 'GET', '/api/history')).data.history.length, 0);

    const keepId = 'agent-review-keep-test';
    createTask({ id: keepId, workflowId: 'weekly-progress-report', workflowName: 'Weekly Progress Report Generator', instruction: 'Summarize this week’s progress.', status: 'completed', completedAt: new Date().toISOString(), timeline: [], results: [], toolCalls: 2, generatedPaths: [] });
    const kept = await request(baseUrl, 'POST', `/api/agent/${keepId}/keep`, {});
    assert.strictEqual(kept.status, 200);
    assert.strictEqual((await request(baseUrl, 'POST', `/api/agent/${keepId}/keep`, {})).status, 409);
    const history = await request(baseUrl, 'GET', '/api/history');
    assert.strictEqual(history.data.history.length, 1);
    assert.deepStrictEqual(Object.keys(history.data.history[0]).sort(), ['completedAt', 'description', 'workflowName']);
    assert.strictEqual(history.data.history[0].description, 'Summarize this week’s progress.');

    let rateLimited;
    for (let index = 0; index < 41; index += 1) rateLimited = await request(baseUrl, 'POST', '/api/executions', {});
    assert.strictEqual(rateLimited.status, 429);
    assert.match(rateLimited.headers.get('content-type'), /application\/json/i);
    assert.strictEqual(rateLimited.data.error.code, 'RATE_LIMITED');

    console.log('✓ Full HTTP verification passed: import schema and duplicate checks, installation permissions and library split, execution/approval, safe rollback, Keep/history idempotency, demo reset, and JSON/CSV export.');
  } finally {
    if (originalConfigFile) fs.writeFileSync(protectedConfigStore.CONFIG_PATH, originalConfigFile);
    else if (fs.existsSync(protectedConfigStore.CONFIG_PATH)) fs.unlinkSync(protectedConfigStore.CONFIG_PATH);
    await new Promise((resolve) => server.close(resolve));
    seedAll({ force: true });
  }
}

runTests().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
