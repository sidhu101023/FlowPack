const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const app = require('../server');
const { GeminiClient } = require('../src/geminiClient');
const { PROJECT_ROOT, SANDBOX_ROOT } = require('../src/sandboxGuard');
const { FILES, getWorkflows, saveWorkflows, getInstalled, saveInstalled } = require('../src/storage');
const { buildContextSnapshot } = require('../src/context/contextManager');
const {
  buildPlanningInput,
  buildPlanningPrompt,
  validateOrganizationPlan,
  generateCollegeSubmissionPlan
} = require('../src/planning/collegeSubmissionPlanner');

const base = path.join(SANDBOX_ROOT, 'college_milestone3a_verify');
const rel = (name) => `./sandbox_demo/college_milestone3a_verify/${name}`;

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

function makeMockJsonClient(handler) {
  return {
    providerLabel: 'Mock Gemini API (3A)',
    model: 'gemini-mock-3a',
    prompts: [],
    assertConfigured() {},
    async aiRequestJson(prompt) {
      this.prompts.push(prompt);
      return handler(prompt);
    }
  };
}

function makeContextTask(readDir, writeDir = rel('output')) {
  return {
    id: 'college-m3a-verify',
    instruction: 'Plan College Submission Organizer without mutating disk.',
    snapshotEntries: [],
    grants: {
      READ: [readDir],
      WRITE: [writeDir],
      ALLOWED_DELETE_PREFIXES: [],
      actionPermissions: {
        read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true
      }
    },
    taskContext: {
      workflowId: 'college-submission-organizer',
      name: 'College Submission Organizer',
      outputTarget: writeDir,
      workflowDefinition: { expectedFolders: [] }
    }
  };
}

function buildValidOperation(opId, sourceRel, category, type = 'COPY', confidence = 0.9, review = false) {
  return {
    operationId: opId,
    sourceRelativePath: sourceRel,
    suggestedCategory: category,
    suggestedDestinationCategory: category,
    operationType: type,
    confidence,
    reasoning: `Classified into ${category} based on verified evidence.`,
    warnings: [],
    requiresUserReview: review
  };
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'output'), { recursive: true });

  try {
    // Prepare realistic synthetic workspace
    const inputDir = path.join(base, 'inputs');
    fs.mkdirSync(path.join(inputDir, 'Random'), { recursive: true });
    fs.mkdirSync(path.join(inputDir, 'Working'), { recursive: true });

    const secretSentinelText = 'UNIQUE_RAW_DOCUMENT_SENTINEL_DO_NOT_SEND_IN_FULL';
    fs.writeFileSync(path.join(inputDir, 'Random', 'py_lab.py'), `import pandas as pd\ndef run():\n    # ${secretSentinelText}\n    return 1\n`);
    fs.writeFileSync(path.join(inputDir, 'Random', 'coa_report.txt'), 'COA pipelining ALU instruction cycle cache memory.');
    fs.writeFileSync(path.join(inputDir, 'Random', 'coa_copy.txt'), 'COA pipelining ALU instruction cycle cache memory.');
    fs.writeFileSync(path.join(inputDir, 'Working', 'empty_notes.txt'), '');
    fs.writeFileSync(path.join(inputDir, 'Working', 'broken.pdf'), '%PDF-CORRUPTED-STREAM');
    fs.writeFileSync(path.join(inputDir, 'Working', 'mixed_notes.txt'), 'Python pandas dataframe alongside COA ALU cache memory.');

    const filesBefore = fs.readdirSync(inputDir, { recursive: true }).sort();
    const snapshot = await buildContextSnapshot(makeContextTask(rel('inputs')), { expectedFolders: [] });
    const planningInput = buildPlanningInput(snapshot, { workflowId: 'college-submission-organizer', name: 'College Submission Organizer' });

    // Verify Part A: prompt does NOT leak unnecessary raw full document body strings
    const promptCheck = buildPlanningPrompt(planningInput);
    assert.strictEqual(promptCheck.includes(secretSentinelText), false, 'Planning prompt must not send full raw document contents');

    // 1. Valid Gemini planning response
    const validClient = makeMockJsonClient(() => ({
      planSummary: 'Organize Python and COA documents via COPY; hold duplicate, empty, corrupted, and mixed files for review.',
      operations: [
        buildValidOperation('op-1', 'Random/py_lab.py', 'Python', 'COPY', 0.96, false),
        buildValidOperation('op-2', 'Random/coa_report.txt', 'COA', 'COPY', 0.85, true),
        buildValidOperation('op-3', 'Random/coa_copy.txt', 'COA', 'REVIEW', 0.85, true),
        buildValidOperation('op-4', 'Working/empty_notes.txt', 'Needs_Review', 'SKIP', 0, true),
        buildValidOperation('op-5', 'Working/broken.pdf', 'Needs_Review', 'REVIEW', 0, true),
        buildValidOperation('op-6', 'Working/mixed_notes.txt', 'Needs_Review', 'REVIEW', 0.54, true)
      ],
      duplicateRecommendations: ['Keep one COA duplicate and review before copying both.'],
      emptyAndCorruptedHandling: ['Skip empty_notes.txt and inspect broken.pdf manually.'],
      reviewNotes: ['Check mixed_notes.txt subject split between Python and COA.']
    }));
    const validResult = await generateCollegeSubmissionPlan({ contextSnapshot: snapshot, taskContext: { workflowId: 'college-submission-organizer' }, client: validClient });
    assert.strictEqual(validResult.status, 'planned');
    assert.strictEqual(validResult.blocked, false);
    assert.strictEqual(validResult.executionPermitted, false);
    assert.strictEqual(validResult.humanReview.counts.totalFilesConsidered, 6);
    assert.strictEqual(validResult.humanReview.counts.proposedForOrganization, 2);
    assert.strictEqual(validResult.humanReview.counts.skipped, 1);
    assert.ok(validResult.humanReview.counts.requiringReview >= 5);
    assert.strictEqual(validResult.humanReview.proposedCategoryDistribution.Python, 1);
    assert.strictEqual(validResult.humanReview.proposedCategoryDistribution.COA, 2);
    assert.strictEqual(validResult.humanReview.proposedCategoryDistribution.Needs_Review, 3);
    assert.ok(validResult.humanReview.duplicateWarnings.length >= 1);

    // Server guardrail check: even if Gemini mistakenly returns COPY & requiresUserReview:false on empty/corrupted/duplicate files, validator must downgrade/flag
    const correctedPlan = validateOrganizationPlan({
      planSummary: 'Careless AI response',
      operations: [
        buildValidOperation('op-a', 'Random/py_lab.py', 'Python', 'COPY', 0.96, false),
        buildValidOperation('op-b', 'Random/coa_report.txt', 'COA', 'COPY', 0.85, false),
        buildValidOperation('op-c', 'Working/empty_notes.txt', 'General_Notes', 'COPY', 0.5, false),
        buildValidOperation('op-d', 'Working/broken.pdf', 'General_Notes', 'COPY', 0.5, false)
      ]
    }, planningInput);
    const correctedEmpty = correctedPlan.operations.find((o) => o.sourceRelativePath === 'Working/empty_notes.txt');
    const correctedBroken = correctedPlan.operations.find((o) => o.sourceRelativePath === 'Working/broken.pdf');
    const correctedDup = correctedPlan.operations.find((o) => o.sourceRelativePath === 'Random/coa_report.txt');
    assert.strictEqual(correctedEmpty.operationType, 'REVIEW');
    assert.strictEqual(correctedEmpty.requiresUserReview, true);
    assert.strictEqual(correctedBroken.operationType, 'REVIEW');
    assert.strictEqual(correctedBroken.requiresUserReview, true);
    assert.strictEqual(correctedDup.requiresUserReview, true);

    // 2. Invalid JSON (client throws invalid JSON)
    const invalidJsonClient = makeMockJsonClient(() => {
      throw new Error('Gemini returned invalid JSON.');
    });
    await assert.rejects(
      generateCollegeSubmissionPlan({ contextSnapshot: snapshot, client: invalidJsonClient }),
      /invalid JSON/i
    );

    // 3. Missing required fields
    assert.throws(
      () => validateOrganizationPlan({ operations: [{ operationId: 'op-1', sourceRelativePath: 'Random/py_lab.py' }] }, planningInput),
      (err) => err.code === 'INVALID_PLAN_OUTPUT' && /missing required field/i.test(err.message)
    );

    // 4. Unknown source file & path traversal rejection
    assert.throws(
      () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', 'Random/does_not_exist.py', 'Python')] }, planningInput),
      (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Unknown sourceRelativePath/i.test(err.message)
    );
    assert.throws(
      () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', '../outside/secret.txt', 'Python')] }, planningInput),
      (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Unsafe or invalid sourceRelativePath/i.test(err.message)
    );
    assert.throws(
      () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', 'C:\\Windows\\win.ini', 'Python')] }, planningInput),
      (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Unsafe or invalid sourceRelativePath/i.test(err.message)
    );

    // 5. Duplicate operation IDs
    assert.throws(
      () => validateOrganizationPlan({
        operations: [
          buildValidOperation('dup-op', 'Random/py_lab.py', 'Python'),
          buildValidOperation('dup-op', 'Random/coa_report.txt', 'COA')
        ]
      }, planningInput),
      (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Duplicate operationId/i.test(err.message)
    );

    // 6. Invalid category (arbitrary folder/path injection or non-enum category)
    for (const badCat of ['../Evil', 'C:\\Out', 'Python/../../etc', 'My_Arbitrary_Folder']) {
      assert.throws(
        () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', 'Random/py_lab.py', badCat)] }, planningInput),
        (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Invalid category identifier/i.test(err.message)
      );
    }

    // 7. Invalid confidence
    for (const badConf of [-0.1, 1.5, Number.NaN, '0.9']) {
      assert.throws(
        () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', 'Random/py_lab.py', 'Python', 'COPY', badConf)] }, planningInput),
        (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Invalid confidence/i.test(err.message)
      );
    }

    // 8. Unsupported operation type (MOVE, DELETE, RENAME rejected)
    for (const badOp of ['MOVE', 'DELETE', 'RENAME', 'OVERWRITE']) {
      assert.throws(
        () => validateOrganizationPlan({ operations: [buildValidOperation('op-1', 'Random/py_lab.py', 'Python', badOp)] }, planningInput),
        (err) => err.code === 'INVALID_PLAN_OUTPUT' && /Unsupported operationType/i.test(err.message)
      );
    }

    // 9. Incomplete scan -> blocked without calling Gemini
    const incompleteClient = makeMockJsonClient(() => {
      throw new Error('Gemini must not be called when scan is incomplete');
    });
    const blockedResult = await generateCollegeSubmissionPlan({
      contextSnapshot: { ...snapshot, scanComplete: false, scanIncomplete: true, scanCompletionReason: 'SCAN_TIMEOUT' },
      client: incompleteClient
    });
    assert.strictEqual(blockedResult.status, 'blocked_incomplete_scan');
    assert.strictEqual(blockedResult.blocked, true);
    assert.strictEqual(blockedResult.requiresRescan, true);
    assert.strictEqual(incompleteClient.prompts.length, 0);

    // 10. Incomplete hashing -> disclosed in prompt & review warnings, duplicates/unhashed flagged for review
    const pyEntry = snapshot.files.find((f) => f.name === 'py_lab.py');
    const incompleteHashSnap = {
      ...snapshot,
      hashingComplete: false,
      hashingIncompleteFiles: [{ path: pyEntry.path, name: pyEntry.name, code: 'FILE_CHANGED_DURING_HASH' }],
      hashingWarnings: [{ path: pyEntry.path, code: 'FILE_CHANGED_DURING_HASH', message: 'Mutated during hash' }],
      duplicateAnalysisComplete: false,
      duplicateAnalysisWarning: 'Full-file hashing was incomplete; duplicate detection could not verify all files.'
    };
    const incHashClient = makeMockJsonClient(() => ({
      planSummary: 'Partial duplicate coverage noticed.',
      operations: [
        buildValidOperation('op-1', 'Random/py_lab.py', 'Python', 'COPY', 0.9, false),
        buildValidOperation('op-2', 'Random/coa_report.txt', 'COA', 'COPY', 0.85, false)
      ]
    }));
    const incHashPlan = await generateCollegeSubmissionPlan({ contextSnapshot: incompleteHashSnap, client: incHashClient });
    assert.ok(incHashClient.prompts[0].includes('hashingComplete=false'));
    assert.strictEqual(incHashPlan.humanReview.filesRequiringReview.length, 2);
    assert.ok(incHashPlan.humanReview.duplicateWarnings.some((w) => /incomplete/i.test(w)));

    // 11. Limited content analysis -> metadata_only distinguished from content_and_metadata
    const limitedContentSnap = await buildContextSnapshot(makeContextTask(rel('inputs')), {
      documentLimits: { maxContentFiles: 1 },
      expectedFolders: []
    });
    assert.strictEqual(limitedContentSnap.contentAnalysisLimited, true);
    const limitedClient = makeMockJsonClient(() => ({
      planSummary: 'Respect content limit.',
      operations: limitedContentSnap.files.map((f, idx) =>
        buildValidOperation(`op-lim-${idx}`, f.relativePath, 'Needs_Review', 'REVIEW', 0.4, true)
      )
    }));
    const limitedPlanResult = await generateCollegeSubmissionPlan({ contextSnapshot: limitedContentSnap, client: limitedClient });
    assert.ok(limitedClient.prompts[0].includes('Content analysis was LIMITED'));
    assert.ok(limitedPlanResult.humanReview.counts.metadataOnly >= 1);
    assert.ok(limitedPlanResult.humanReview.counts.contentAnalyzed >= 1);
    assert.ok(limitedPlanResult.humanReview.contextCompletenessWarnings.some((w) => /Content analysis limited/i.test(w)));

    // 12. Gemini API failure
    const failingClient = makeMockJsonClient(() => {
      throw new Error('Gemini request failed: rate limit 429.');
    });
    await assert.rejects(
      generateCollegeSubmissionPlan({ contextSnapshot: snapshot, client: failingClient }),
      (err) => err.code === 'GEMINI_PLANNING_FAILED' && err.statusCode === 502 && /Gemini planning failed/i.test(err.message)
    );

    // 13. Empty workspace
    const emptyDir = path.join(base, 'empty_ws');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptySnap = await buildContextSnapshot(makeContextTask(rel('empty_ws')), { expectedFolders: [] });
    const emptyRes = await generateCollegeSubmissionPlan({ contextSnapshot: emptySnap, client: incompleteClient });
    assert.strictEqual(emptyRes.status, 'empty_workspace');
    assert.strictEqual(emptyRes.blocked, false);
    assert.strictEqual(emptyRes.plan.operations.length, 0);
    assert.strictEqual(emptyRes.humanReview.totalFilesConsidered, 0);

    // 14. All-ambiguous workspace -> every file requires user review
    const ambigDir = path.join(base, 'all_ambig');
    fs.mkdirSync(ambigDir, { recursive: true });
    fs.writeFileSync(path.join(ambigDir, 'ambig1.txt'), 'Python numpy pandas alongside COA ALU cache pipelining.');
    fs.writeFileSync(path.join(ambigDir, 'ambig2.txt'), 'Unrecognized random token alpha 9912 beta.');
    const ambigSnap = await buildContextSnapshot(makeContextTask(rel('all_ambig')), { expectedFolders: [] });
    const ambigClient = makeMockJsonClient(() => ({
      planSummary: 'All ambiguous files require review.',
      operations: ambigSnap.files.map((f, i) => buildValidOperation(`op-amb-${i}`, f.relativePath, 'Needs_Review', 'REVIEW', 0.4, false))
    }));
    const ambigPlan = await generateCollegeSubmissionPlan({ contextSnapshot: ambigSnap, client: ambigClient });
    assert.strictEqual(ambigPlan.humanReview.counts.proposedForOrganization, 0);
    assert.strictEqual(ambigPlan.humanReview.counts.requiringReview, 2);
    assert.strictEqual(ambigPlan.humanReview.ambiguousClassificationReasons.length, 2);

    // 15. HTTP integration for POST /api/executions/:id/organization-plan + UI preview render check
    const backupFiles = [FILES.workflows, FILES.installed, FILES.agentTasks, FILES.auditLedger];
    const fileBackups = new Map(backupFiles.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origAssert = GeminiClient.prototype.assertConfigured;
    const origJson = GeminiClient.prototype.aiRequestJson;
    GeminiClient.prototype.assertConfigured = () => {};
    GeminiClient.prototype.aiRequestJson = async () => ({
      planSummary: 'Organize via HTTP preview.',
      operations: [
        buildValidOperation('op-h1', 'Random/py_lab.py', 'Python', 'COPY', 0.96, false),
        buildValidOperation('op-h2', 'Random/coa_report.txt', 'COA', 'COPY', 0.85, true),
        buildValidOperation('op-h3', 'Random/coa_copy.txt', 'COA', 'REVIEW', 0.85, true),
        buildValidOperation('op-h4', 'Working/empty_notes.txt', 'Needs_Review', 'SKIP', 0, true),
        buildValidOperation('op-h5', 'Working/broken.pdf', 'Needs_Review', 'REVIEW', 0, true),
        buildValidOperation('op-h6', 'Working/mixed_notes.txt', 'Needs_Review', 'REVIEW', 0.54, true)
      ]
    });

    try {
      const wfId = 'm3a-http-plan-wf';
      saveWorkflows([
        ...getWorkflows().filter((w) => w.id !== wfId),
        { id: wfId, name: 'M3A HTTP Plan Test', permissions: { READ: [rel('inputs')], WRITE: [rel('output')], ALLOWED_DELETE_PREFIXES: [] }, stepsTemplate: [] }
      ]);
      saveInstalled([
        ...getInstalled().filter((i) => i.workflowId !== wfId),
        {
          workflowId: wfId,
          installedAt: new Date().toISOString(),
          approvedGrants: {
            READ: [rel('inputs')], WRITE: [rel('output')], ALLOWED_DELETE_PREFIXES: [],
            requireApprovalForOverwrite: true, requireApprovalForDelete: true,
            actionPermissions: { read: true, write: true, create: true, move: false, copy: true, delete: false, rename: false, execute_workflow: true, generate_document: true }
          }
        }
      ]);

      const started = await httpRequest(baseUrl, 'POST', '/api/executions', { workflowId: wfId, targetPath: rel('inputs'), instruction: 'Plan submissions.' });
      assert.strictEqual(started.status, 202);
      const execId = started.data.execution.id;

      let state = started.data.execution;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 40));
        state = (await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}`)).data.execution;
        if (state.status === 'awaiting_plan_confirmation') break;
      }
      assert.strictEqual(state.status, 'awaiting_plan_confirmation');

      const planRes = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/organization-plan`, {});
      assert.strictEqual(planRes.status, 200);
      assert.strictEqual(planRes.data.ok, true);
      assert.strictEqual(planRes.data.planResult.executionPermitted, false);
      assert.strictEqual(planRes.data.execution.organizationPlan.status, 'planned');

      // UI render check
      const appSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
      const escMatch = appSource.match(/function escHtml[\s\S]*?function applyContextRescanResponse[\s\S]*?\n\}/);
      const renderOrgMatch = appSource.match(/function renderOrganizationPlanReview[\s\S]*?\n\}/);
      assert.ok(escMatch && renderOrgMatch, 'Expected renderOrganizationPlanReview in public/app.js');
      const uiCtx = {};
      vm.runInNewContext(`${escMatch[0]};\n${renderOrgMatch[0]};\nthis.renderOrganizationPlanReview = renderOrganizationPlanReview;`, uiCtx);
      const renderedHtml = uiCtx.renderOrganizationPlanReview(planRes.data.execution);
      assert.ok(renderedHtml.includes('Validated Organization Plan'));
      assert.ok(renderedHtml.includes('py_lab.py'));
      assert.ok(renderedHtml.includes('approving this plan does not execute any copy'));
    } finally {
      GeminiClient.prototype.assertConfigured = origAssert;
      GeminiClient.prototype.aiRequestJson = origJson;
      await new Promise((resolve) => server.close(resolve));
      for (const [f, content] of fileBackups.entries()) {
        if (content !== null) fs.writeFileSync(f, content);
        else if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }

    // Confirm zero filesystem changes occurred to original inputs
    const filesAfter = fs.readdirSync(inputDir, { recursive: true }).sort();
    assert.deepStrictEqual(filesAfter, filesBefore);

    console.log('Milestone 3A Gemini workflow planning engine & safety validation passed (tests 1-15).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
