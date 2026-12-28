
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

const {
  getRunSnapshotPath,
  appendRunSnapshotEntries
} = require('../src/storage');

const { createTask } = require('../src/agentMemory');
const protectedConfigStore = require('../src/protectedResourceConfig');

// Use the deterministic offline planner.
process.env.PLANNER_MODE = 'offline';

const app = require('../server');

// HTTP request helper.
async function request(baseUrl, method, urlPath, body = null) {
  const res = await fetch(baseUrl + urlPath, {
    method: method,
    headers: {
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await res.text();
  let data;

  try {
    data = JSON.parse(text);
  } catch (err) {
    data = text;
  }

  return {
    status: res.status,
    headers: res.headers,
    data: data
  };
}

async function runTests() {

  // Actual College dataset paths.
  // Do not modify the teammate's workflow definition.

  const collegeInputDir = path.join(
    SANDBOX_ROOT,
    'dummy_data',
    'college_unorganized_data'
  );

  const collegeOutputDir = path.join(
    SANDBOX_ROOT,
    'Result',
    'college_organized_data'
  );

  const summaryPath = path.join(
    collegeOutputDir,
    'organization_report.txt'
  );

  // Preserve original College report.
  const originalSummary = fs.existsSync(summaryPath)
    ? fs.readFileSync(summaryPath)
    : null;

  // Preserve protected resource configuration.
  const originalConfigFile = fs.existsSync(
    protectedConfigStore.CONFIG_PATH
  )
    ? fs.readFileSync(protectedConfigStore.CONFIG_PATH)
    : null;

  seedAll({ force: true });

  // --------------------------------------------------
  // 1. SANDBOX AND PERMISSION GUARD TESTS
  // --------------------------------------------------

  const grants = {
    READ: ['./sandbox_demo/messy_inputs'],
    WRITE: ['./sandbox_demo/output_submission'],
    ALLOWED_DELETE_PREFIXES: [],
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true
  };

  assert.throws(
    () => assertPathPermission(
      'DELETE',
      'C:\\Windows\\System32\\temp_archive.zip',
      grants
    ),
    (err) => err.code === 'BLOCKED'
  );

  assert.throws(
    () => assertPathPermission(
      'READ',
      '\\\\evil-server\\share\\secret.txt',
      grants
    ),
    (err) => err.code === 'BLOCKED'
  );

  assert.throws(
    () => assertPathPermission(
      'DELETE',
      path.join(
        SANDBOX_ROOT,
        'protected_outside',
        'temp_archive.zip'
      ),
      grants
    ),
    (err) => err.code === 'BLOCKED'
  );

  const overwriteCheck = checkPathPermission(
    'WRITE',
    path.join(
      SANDBOX_ROOT,
      'output_submission',
      'summary_report.md'
    ),
    grants
  );

  assert.strictEqual(overwriteCheck.allowed, false);
  assert.strictEqual(overwriteCheck.requiresApproval, true);
  assert.strictEqual(
    overwriteCheck.code,
    'APPROVAL_REQUIRED_OVERWRITE'
  );

  const allowedRead = checkPathPermission(
    'READ',
    path.join(
      SANDBOX_ROOT,
      'messy_inputs',
      'drafts',
      'draft_essay_notes.pdf'
    ),
    grants
  );

  assert.strictEqual(allowedRead.allowed, true);

  console.log('Sandbox and permission guard checks passed.');

  // --------------------------------------------------
  // 2. START HTTP SERVER
  // --------------------------------------------------

  const server = http.createServer(app);

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;
  const baseUrl = 'http://127.0.0.1:' + port;

  try {

    // A. BASIC API CHECKS

    const dashboardAgent = await request(
      baseUrl,
      'GET',
      '/api/agent'
    );

    assert.strictEqual(dashboardAgent.status, 200);
    assert.ok(Array.isArray(dashboardAgent.data.tasks));

    const missingApi = await request(
      baseUrl,
      'GET',
      '/api/not-a-real-endpoint'
    );

    assert.strictEqual(missingApi.status, 404);

    assert.match(
      missingApi.headers.get('content-type'),
      /application\/json/i
    );

    assert.strictEqual(
      missingApi.data.error.code,
      'NOT_FOUND'
    );

    const invalidJsonResponse = await fetch(
      baseUrl + '/api/workflows/import',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: '{'
      }
    );

    assert.strictEqual(invalidJsonResponse.status, 400);

    // B. EXECUTION AND PERSISTENCE API CHECKS

    const localExecutions = await request(
      baseUrl,
      'GET',
      '/api/executions'
    );

    assert.strictEqual(localExecutions.status, 200);

    assert.ok(
      Array.isArray(localExecutions.data.executions)
    );

    const invalidExecution = await request(
      baseUrl,
      'POST',
      '/api/executions',
      {}
    );

    assert.strictEqual(invalidExecution.status, 400);

    const unauthenticatedCloud = await request(
      baseUrl,
      'GET',
      '/api/persistence/executions'
    );

    assert.strictEqual(unauthenticatedCloud.status, 401);

    // C. PROTECTED RESOURCE CONFIGURATION

    const configBefore = await request(
      baseUrl,
      'GET',
      '/api/security/protected-resources'
    );

    assert.strictEqual(configBefore.status, 200);

    const configChanged = await request(
      baseUrl,
      'PUT',
      '/api/security/protected-resources',
      {
        directories: ['verification-extra'],
        files: [],
        extensions: [],
        filenamePatterns: [],
        sensitivePatterns: []
      }
    );

    assert.strictEqual(configChanged.status, 200);

    assert.strictEqual(
      checkPathPermission(
        'READ',
        './sandbox_demo/verification-extra/file.txt',
        {
          READ: ['./sandbox_demo'],
          WRITE: []
        }
      ).code,
      'BLOCKED_PROTECTED_RESOURCE'
    );

    const configRejected = await request(
      baseUrl,
      'PUT',
      '/api/security/protected-resources',
      {
        directories: ['../outside'],
        files: [],
        extensions: [],
        filenamePatterns: [],
        sensitivePatterns: []
      }
    );

    assert.strictEqual(configRejected.status, 400);

    const currentConfig = await request(
      baseUrl,
      'GET',
      '/api/security/protected-resources'
    );

    assert.deepStrictEqual(
      currentConfig.data.config.directories,
      ['verification-extra']
    );

    const configRestored = await request(
      baseUrl,
      'PUT',
      '/api/security/protected-resources',
      configBefore.data.config
    );

    assert.strictEqual(configRestored.status, 200);

    // D. REJECT UNSAFE WORKFLOW IMPORT

    const badImport = await request(
      baseUrl,
      'POST',
      '/api/workflows/import',
      {
        workflow: {
          version: '1.0',
          name: 'Evil Outside Reader',
          permissions: {
            READ: ['C:\\Windows\\System32'],
            WRITE: ['./sandbox_demo/output_submission'],
            ALLOWED_DELETE_PREFIXES: []
          }
        }
      }
    );

    assert.strictEqual(badImport.status, 400);
    assert.ok(badImport.data.error.includes('BLOCKED'));

    // E. DUPLICATE WORKFLOW IMPORT CHECKS

    const workflowPaths = [
      './workflows/college_submission_organizer.flow.json',
      './workflows/weekly_progress_report.flow.json',
      './workflows/code_repo_setup.flow.json',
      './sandbox_demo/workflows/synthetic_invoice_sorter.flow.json'
    ];

    for (const wfPath of workflowPaths) {
      const imp = await request(
        baseUrl,
        'POST',
        '/api/workflows/import',
        {
          filePath: wfPath
        }
      );

      assert.strictEqual(
        imp.status,
        409,
        'Must reject duplicate package ' + wfPath
      );
    }

    // F. IMPORT A NEW SAFE WORKFLOW

    const packageBody = {
      workflow: {
        id: 'verification-workflow',
        name: 'Verification Workflow',
        version: '1.0',
        description: 'Test package',
        whatItDoes: ['Reads approved files.'],
        permissions: {
          READ: ['./sandbox_demo/messy_inputs'],
          WRITE: ['./sandbox_demo/output_submission'],
          ALLOWED_DELETE_PREFIXES: []
        }
      }
    };

    const imported = await request(
      baseUrl,
      'POST',
      '/api/workflows/import',
      packageBody
    );

    assert.strictEqual(imported.status, 201);

    const duplicateImport = await request(
      baseUrl,
      'POST',
      '/api/workflows/import',
      packageBody
    );

    assert.strictEqual(duplicateImport.status, 409);

    const invalidExtension = await request(
      baseUrl,
      'POST',
      '/api/workflows/import',
      {
        ...packageBody,
        fileName: 'workflow.awf'
      }
    );

    assert.strictEqual(invalidExtension.status, 400);

    const missingVersion = await request(
      baseUrl,
      'POST',
      '/api/workflows/import',
      {
        workflow: {
          ...packageBody.workflow,
          version: undefined
        }
      }
    );

    assert.strictEqual(missingVersion.status, 400);

    // G. INSTALL SYNTHETIC INVOICE WORKFLOW

    const instRes = await request(
      baseUrl,
      'POST',
      '/api/workflows/synthetic-invoice-sorter/install',
      {}
    );

    assert.strictEqual(instRes.status, 200);

    assert.ok(
      Array.isArray(instRes.data.installed.approvedGrants.READ)
    );

    assert.strictEqual(
      instRes.data.installed.approvedGrants.actionPermissions.execute_workflow,
      true
    );

    assert.strictEqual(
      instRes.data.installed.approvedGrants.actionPermissions.move,
      false
    );

    const duplicateInstall = await request(
      baseUrl,
      'POST',
      '/api/workflows/synthetic-invoice-sorter/install',
      {}
    );

    assert.strictEqual(duplicateInstall.status, 409);

    const categorizedWorkflows = await request(
      baseUrl,
      'GET',
      '/api/workflows'
    );

    assert.ok(
      categorizedWorkflows.data.libraryWorkflows.some(
        (item) => item.id === 'verification-workflow'
      )
    );

    assert.ok(
      categorizedWorkflows.data.installedWorkflows.some(
        (item) => item.id === 'synthetic-invoice-sorter'
      )
    );

    assert.ok(
      !categorizedWorkflows.data.libraryWorkflows.some(
        (item) => item.id === 'synthetic-invoice-sorter'
      )
    );

    const outsidePermissionGrant = await request(
      baseUrl,
      'POST',
      '/api/workflows/synthetic-invoice-sorter/install',
      {
        approvedGrants: {
          READ: ['C:\\Windows'],
          WRITE: ['./sandbox_demo/output_submission'],
          ALLOWED_DELETE_PREFIXES: [],
          actionPermissions: {
            read: true,
            write: true,
            create: true,
            move: true,
            copy: true,
            delete: true,
            rename: true,
            execute_workflow: true,
            generate_document: true
          }
        }
      }
    );

    assert.strictEqual(outsidePermissionGrant.status, 403);

    // --------------------------------------------------
    // 3. ACTUAL COLLEGE DATASET VERIFICATION
    // --------------------------------------------------

    assert.ok(
      fs.existsSync(collegeInputDir),
      'College input directory must exist: ' + collegeInputDir
    );

    assert.ok(
      fs.existsSync(
        path.join(collegeInputDir, 'Random', 'report.txt')
      ),
      'Actual College input dataset must contain Random/report.txt.'
    );

    // --------------------------------------------------
    // 4. COLLEGE WORKFLOW DRY RUN
    // --------------------------------------------------

    const dryRunRes = await request(
      baseUrl,
      'POST',
      '/api/runs/start',
      {
        workflowId: 'college-submission-organizer',
        dryRun: true
      }
    );

    assert.strictEqual(dryRunRes.status, 201);

    assert.strictEqual(
      dryRunRes.data.run.status,
      'completed'
    );

    assert.ok(
      dryRunRes.data.run.plannedMutations.length > 0,
      'College dry-run must return planned mutations.'
    );

    // --------------------------------------------------
    // 5. PREPARE COLLEGE REPORT FOR APPROVAL TEST
    // --------------------------------------------------

    fs.mkdirSync(collegeOutputDir, {
      recursive: true
    });

    const testSummaryContent = originalSummary !== null
      ? originalSummary.toString('utf8')
      : 'Original College report preserved by verification test.\n';

    fs.writeFileSync(
      summaryPath,
      testSummaryContent,
      'utf8'
    );

    // --------------------------------------------------
    // 6. COLLEGE LIVE RUN AND APPROVAL
    // --------------------------------------------------

    const startRes = await request(
      baseUrl,
      'POST',
      '/api/runs/start',
      {
        workflowId: 'college-submission-organizer',
        dryRun: false
      }
    );

    assert.strictEqual(startRes.status, 201);

    const runId = startRes.data.run.id;

    assert.strictEqual(
      startRes.data.run.status,
      'waiting_approval',
      'College workflow should request overwrite approval.'
    );

    assert.ok(
      startRes.data.run.planSummary.mappings.length > 0,
      'College workflow must map files from its actual input dataset.'
    );

    // --------------------------------------------------
    // 7. APPROVE OVERWRITE
    // --------------------------------------------------

    const approveRes = await request(
      baseUrl,
      'POST',
      '/api/runs/' + runId + '/approve',
      {}
    );

    assert.strictEqual(approveRes.status, 200);

    assert.strictEqual(
      approveRes.data.run.status,
      'completed_with_approval'
    );

    assert.ok(
      fs.existsSync(summaryPath),
      'College organization report must exist after approval.'
    );

    assert.ok(
      approveRes.data.run.logs.some(
        (log) => log.messageMr && log.messageMr.length > 0
      ),
      'Must emit Marathi plain-language logs.'
    );

    const snapFile = getRunSnapshotPath(runId);

    assert.ok(
      fs.existsSync(snapFile),
      'Snapshot file must exist at ' + snapFile
    );

    // --------------------------------------------------
    // 8. SINGLE RUN LOOKUP
    // --------------------------------------------------

    const getRunRes = await request(
      baseUrl,
      'GET',
      '/api/runs/' + runId
    );

    assert.strictEqual(getRunRes.status, 200);
    assert.strictEqual(getRunRes.data.run.id, runId);

    // --------------------------------------------------
    // 9. JSON AND CSV EXPORTS
    // --------------------------------------------------

    const allJsonExp = await request(
      baseUrl,
      'GET',
      '/api/runs/export?format=json&status=completed'
    );

    assert.strictEqual(allJsonExp.status, 200);

    assert.ok(
      Array.isArray(allJsonExp.data) &&
      allJsonExp.data.some((run) => run.id === runId)
    );

    const allCsvExp = await request(
      baseUrl,
      'GET',
      '/api/runs/export?format=csv'
    );

    assert.strictEqual(allCsvExp.status, 200);

    assert.ok(
      allCsvExp.data.includes(
        'runId,workflowId,workflowName,status'
      )
    );

    const jsonExp = await request(
      baseUrl,
      'GET',
      '/api/runs/' + runId + '/export?format=json'
    );

    assert.strictEqual(jsonExp.status, 200);
    assert.strictEqual(jsonExp.data.id, runId);

    const csvExp = await request(
      baseUrl,
      'GET',
      '/api/runs/' + runId + '/export?format=csv'
    );

    assert.strictEqual(csvExp.status, 200);

    assert.ok(
      csvExp.data.includes('runId,workflowName,status')
    );

    // --------------------------------------------------
    // 10. UNDO ROLLBACK
    // --------------------------------------------------

    const undoRes = await request(
      baseUrl,
      'POST',
      '/api/runs/' + runId + '/undo',
      {}
    );

    assert.strictEqual(undoRes.status, 200);

    assert.strictEqual(
      undoRes.data.run.status,
      'undone'
    );

    assert.strictEqual(
      fs.readFileSync(summaryPath, 'utf8'),
      testSummaryContent,
      'Undo must restore the original College organization report.'
    );

    // --------------------------------------------------
    // 11. DENY OVERWRITE
    // --------------------------------------------------

    const denyStart = await request(
      baseUrl,
      'POST',
      '/api/runs/start',
      {
        workflowId: 'college-submission-organizer',
        dryRun: false
      }
    );

    assert.strictEqual(denyStart.status, 201);

    assert.strictEqual(
      denyStart.data.run.status,
      'waiting_approval'
    );

    const denyRes = await request(
      baseUrl,
      'POST',
      '/api/runs/' + denyStart.data.run.id + '/deny',
      {}
    );

    assert.strictEqual(denyRes.status, 200);

    assert.strictEqual(
      denyRes.data.run.status,
      'blocked'
    );

    assert.strictEqual(
      fs.readFileSync(summaryPath, 'utf8'),
      testSummaryContent,
      'Deny must preserve the existing College organization report.'
    );

    // --------------------------------------------------
    // 12. LIST RUNS
    // --------------------------------------------------

    const runsList = await request(
      baseUrl,
      'GET',
      '/api/runs'
    );

    assert.strictEqual(runsList.status, 200);
    assert.ok(runsList.data.runs.length >= 6);

    // --------------------------------------------------
    // 13. DEMO RESET
    // --------------------------------------------------

    const protectedFile = path.join(
      SANDBOX_ROOT,
      'protected_outside',
      'temp_archive.zip'
    );

    fs.mkdirSync(path.dirname(protectedFile), {
      recursive: true
    });

    fs.writeFileSync(
      protectedFile,
      'TEMP_ARTIFACT'
    );

    const resetRes = await request(
      baseUrl,
      'POST',
      '/api/demo/reset',
      {
        clearSnapshots: true
      }
    );

    assert.strictEqual(resetRes.status, 200);
    assert.strictEqual(resetRes.data.ok, true);

    assert.ok(
      fs.existsSync(
        path.join(collegeInputDir, 'Random', 'report.txt')
      ),
      'Reset must preserve the actual College input dataset.'
    );

    assert.ok(
      fs.existsSync(protectedFile),
      'Reset must restore protected_outside/temp_archive.zip.'
    );

    // --------------------------------------------------
    // 14. AGENT UNDO TEST
    // --------------------------------------------------

    const undoId = 'agent-review-undo-test';

    const undoFile = path.join(
      SANDBOX_ROOT,
      'output_submission',
      'review_undo_test.txt'
    );

    fs.mkdirSync(path.dirname(undoFile), {
      recursive: true
    });

    fs.writeFileSync(
      undoFile,
      'created by workflow'
    );

    appendRunSnapshotEntries(
      undoId,
      [
        {
          action: 'CREATE',
          beforePath: null,
          afterPath: undoFile,
          existedBefore: false,
          afterContentBase64: Buffer
            .from('created by workflow')
            .toString('base64')
        }
      ]
    );

    createTask({
      id: undoId,
      workflowId: 'college-submission-organizer',
      workflowName: 'College Submission Organizer',
      instruction: 'Undo this test result',
      status: 'completed',
      completedAt: new Date().toISOString(),
      timeline: [],
      results: [],
      toolCalls: 1,
      generatedPaths: [
        './sandbox_demo/output_submission/review_undo_test.txt'
      ]
    });

    const reviewUndo = await request(
      baseUrl,
      'POST',
      '/api/agent/' + undoId + '/undo',
      {}
    );

    assert.strictEqual(reviewUndo.status, 200);

    assert.strictEqual(
      reviewUndo.data.task.reviewDecision,
      'reverted'
    );

    assert.strictEqual(
      fs.existsSync(undoFile),
      false
    );

    // History may contain previously kept tasks.
    // Verify only that this undone task is absent.
    const undoHistory = await request(
      baseUrl,
      'GET',
      '/api/history'
    );

    assert.strictEqual(undoHistory.status, 200);

    assert.ok(
      !undoHistory.data.history.some(
        (item) => item.description === 'Undo this test result'
      ),
      'An undone agent task must not appear in saved history.'
    );

    // --------------------------------------------------
    // 15. AGENT KEEP AND HISTORY TEST
    // --------------------------------------------------

    const keepId = 'agent-review-keep-test';

    const keepInstruction = 'Summarize this week progress.';

    createTask({
      id: keepId,
      workflowId: 'weekly-progress-report',
      workflowName: 'Weekly Progress Report Generator',
      instruction: keepInstruction,
      status: 'completed',
      completedAt: new Date().toISOString(),
      timeline: [],
      results: [],
      toolCalls: 2,
      generatedPaths: []
    });

    const kept = await request(
      baseUrl,
      'POST',
      '/api/agent/' + keepId + '/keep',
      {}
    );

    assert.strictEqual(kept.status, 200);

    const duplicateKeep = await request(
      baseUrl,
      'POST',
      '/api/agent/' + keepId + '/keep',
      {}
    );

    assert.strictEqual(duplicateKeep.status, 409);

    const history = await request(
      baseUrl,
      'GET',
      '/api/history'
    );

    assert.strictEqual(history.status, 200);

    // Find our task instead of assuming it is the only history entry.
    const keptHistoryEntry = history.data.history.find(
      (item) => item.description === keepInstruction
    );

    assert.ok(
      keptHistoryEntry,
      'The kept agent task must appear in saved history.'
    );

    assert.deepStrictEqual(
      Object.keys(keptHistoryEntry).sort(),
      [
        'completedAt',
        'description',
        'workflowName'
      ]
    );

    assert.strictEqual(
      keptHistoryEntry.description,
      keepInstruction
    );

    // --------------------------------------------------
    // 16. API RATE LIMIT TEST
    // --------------------------------------------------

    let rateLimited;

    for (let index = 0; index < 41; index += 1) {
      rateLimited = await request(
        baseUrl,
        'POST',
        '/api/executions',
        {}
      );
    }

    assert.strictEqual(rateLimited.status, 429);

    assert.match(
      rateLimited.headers.get('content-type'),
      /application\/json/i
    );

    assert.strictEqual(
      rateLimited.data.error.code,
      'RATE_LIMITED'
    );

    console.log(
      'Full HTTP verification passed: sandbox permissions, workflow import, installation, College workflow dry-run, approval, undo, demo reset, agent review, history, and JSON/CSV export.'
    );

  } finally {

    // Restore the original College report.
    if (originalSummary !== null) {
      fs.mkdirSync(collegeOutputDir, {
        recursive: true
      });

      fs.writeFileSync(
        summaryPath,
        originalSummary
      );
    } else if (fs.existsSync(summaryPath)) {
      fs.unlinkSync(summaryPath);
    }

    // Restore protected resource configuration.
    if (originalConfigFile) {
      fs.writeFileSync(
        protectedConfigStore.CONFIG_PATH,
        originalConfigFile
      );
    } else if (
      fs.existsSync(protectedConfigStore.CONFIG_PATH)
    ) {
      fs.unlinkSync(
        protectedConfigStore.CONFIG_PATH
      );
    }

    await new Promise((resolve) => {
      server.close(resolve);
    });

    seedAll({ force: true });
  }
}

runTests().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
