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
const { startAgentTask, confirmAgentContext, rescanAgentContext } = require('../src/agent');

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

const base = path.join(SANDBOX_ROOT, 'college_milestone2_2_verify');
const rel = (name) => `./sandbox_demo/college_milestone2_2_verify/${name}`;

function makeTask(roots, writeDir = rel('output')) {
  return {
    id: 'college-m2-2-verify',
    instruction: 'Inspect scan completeness and classification limits safely.',
    snapshotEntries: [],
    grants: {
      READ: Array.isArray(roots) ? roots : [roots],
      WRITE: [writeDir],
      ALLOWED_DELETE_PREFIXES: [],
      actionPermissions: {
        read: true,
        write: true,
        create: true,
        copy: false,
        move: false,
        rename: false,
        delete: false,
        generate_document: true,
        execute_workflow: true
      }
    },
    taskContext: {
      outputTarget: writeDir,
      workflowDefinition: { expectedFolders: [] }
    }
  };
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'output'), { recursive: true });

  try {
    // 1. Complete scan across multiple roots
    const root1 = path.join(base, 'multi_r1');
    const root2 = path.join(base, 'multi_r2');
    fs.mkdirSync(root1, { recursive: true });
    fs.mkdirSync(root2, { recursive: true });
    fs.writeFileSync(path.join(root1, 'py_one.py'), 'import pandas as pd\ndef f(): return 1\n');
    fs.writeFileSync(path.join(root2, 'coa_two.txt'), 'COA pipelining ALU cache memory instruction cycle.');

    const multiComplete = await buildContextSnapshot(makeTask([rel('multi_r1'), rel('multi_r2')]), { expectedFolders: [] });
    assert.strictEqual(multiComplete.scanComplete, true);
    assert.strictEqual(multiComplete.scanIncomplete, false);
    assert.strictEqual(multiComplete.scanTruncated, false);
    assert.strictEqual(multiComplete.scanCompletionReason, 'COMPLETE');
    assert.strictEqual(multiComplete.duplicateAnalysisComplete, true);
    assert.strictEqual(multiComplete.duplicateAnalysisWarning, null);
    assert.strictEqual(multiComplete.contentAnalysisComplete, true);
    assert.strictEqual(multiComplete.summary.scanComplete, true);
    assert.strictEqual(multiComplete.summary.counts.files, 2);

    // 2. Timeout during first root
    const origDateNow = Date.now;
    let nowCall = 0;
    Date.now = () => {
      nowCall += 1;
      return nowCall === 1 ? 1000 : 50000;
    };
    let timeoutFirstRoot;
    try {
      timeoutFirstRoot = await buildContextSnapshot(makeTask([rel('multi_r1'), rel('multi_r2')]), {
        limits: { maxDurationMs: 500 },
        expectedFolders: []
      });
    } finally {
      Date.now = origDateNow;
    }
    assert.strictEqual(timeoutFirstRoot.scanIncomplete, true);
    assert.strictEqual(timeoutFirstRoot.scanComplete, false);
    assert.strictEqual(timeoutFirstRoot.scanTruncated, true);
    assert.strictEqual(timeoutFirstRoot.scanCompletionReason, 'SCAN_TIMEOUT');
    assert.ok(timeoutFirstRoot.scanWarnings.some((w) => w.code === 'SCAN_TIMEOUT'));

    // 3. Timeout before second root begins
    const rootTickDir = path.join(base, 'timeout_r1');
    const rootSkippedDir = path.join(base, 'timeout_r2');
    fs.mkdirSync(rootTickDir, { recursive: true });
    fs.mkdirSync(rootSkippedDir, { recursive: true });
    fs.writeFileSync(path.join(rootTickDir, 'a.txt'), 'Physics mechanics force velocity.');
    fs.writeFileSync(path.join(rootSkippedDir, 'b.txt'), 'Chemistry reaction titration stoichiometry.');

    let tickCalls = 0;
    Date.now = () => {
      tickCalls += 1;
      return tickCalls <= 6 ? 1000 : 50000;
    };
    let timeoutSecondRoot;
    try {
      timeoutSecondRoot = await buildContextSnapshot(makeTask([rel('timeout_r1'), rel('timeout_r2')]), {
        limits: { maxDurationMs: 500 },
        expectedFolders: []
      });
    } finally {
      Date.now = origDateNow;
    }
    assert.strictEqual(timeoutSecondRoot.scanIncomplete, true);
    assert.strictEqual(timeoutSecondRoot.scanCompletionReason, 'SCAN_TIMEOUT');
    assert.strictEqual(timeoutSecondRoot.roots.length, 1, 'Second root must not be started after deadline');
    assert.strictEqual(timeoutSecondRoot.files.some((f) => f.name === 'b.txt'), false);

    // 4. Maximum file count
    const maxFileDir = path.join(base, 'max_files');
    fs.mkdirSync(maxFileDir, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(maxFileDir, `note_${i}.txt`), `Python pandas numpy exercise ${i}`);
    }
    const maxFilesSnap = await buildContextSnapshot(makeTask(rel('max_files')), {
      limits: { maxFiles: 2 },
      expectedFolders: []
    });
    assert.strictEqual(maxFilesSnap.scanIncomplete, true);
    assert.strictEqual(maxFilesSnap.scanCompletionReason, 'MAX_FILES_REACHED');
    assert.strictEqual(maxFilesSnap.files.length, 2);
    assert.ok(maxFilesSnap.scanWarnings.some((w) => w.code === 'MAX_FILES_REACHED'));

    // 5. Maximum result count
    const maxResultSnap = await buildContextSnapshot(makeTask(rel('max_files')), {
      limits: { maxResults: 3 },
      expectedFolders: []
    });
    assert.strictEqual(maxResultSnap.scanIncomplete, true);
    assert.strictEqual(maxResultSnap.scanCompletionReason, 'MAX_RESULTS_REACHED');
    assert.ok(maxResultSnap.scanWarnings.some((w) => w.code === 'MAX_RESULTS_REACHED'));

    // 6. Maximum directory depth
    const depthDir = path.join(base, 'depth_root');
    const nestedChild = path.join(depthDir, 'lvl1', 'lvl2');
    fs.mkdirSync(nestedChild, { recursive: true });
    fs.writeFileSync(path.join(nestedChild, 'deep_file.txt'), 'COA instruction cycle ALU.');
    const depthSnap = await buildContextSnapshot(makeTask(rel('depth_root')), {
      limits: { maxDepth: 1 },
      expectedFolders: []
    });
    assert.strictEqual(depthSnap.scanIncomplete, true);
    assert.strictEqual(depthSnap.scanCompletionReason, 'MAX_DEPTH_REACHED');
    assert.ok(depthSnap.scanWarnings.some((w) => w.code === 'MAX_DEPTH_REACHED'));
    assert.strictEqual(depthSnap.files.length, 0);

    // 7. Warning cap (100 warnings) reached before completion failure must NOT suppress critical warning
    const warnCapDir = path.join(base, 'warn_cap');
    fs.mkdirSync(warnCapDir, { recursive: true });
    for (let i = 0; i < 105; i += 1) {
      fs.writeFileSync(path.join(warnCapDir, `secret_${String(i).padStart(3, '0')}.pem`), 'protected key placeholder');
    }
    fs.writeFileSync(path.join(warnCapDir, 'valid_1.txt'), 'Python test file');
    fs.writeFileSync(path.join(warnCapDir, 'valid_2.txt'), 'Python second file');
    const warnCapSnap = await buildContextSnapshot(makeTask(rel('warn_cap')), {
      limits: { maxFiles: 1 },
      expectedFolders: []
    });
    assert.strictEqual(warnCapSnap.scanIncomplete, true);
    assert.strictEqual(warnCapSnap.scanCompletionReason, 'MAX_FILES_REACHED');
    assert.ok(warnCapSnap.scanWarnings.some((w) => w.code === 'MAX_FILES_REACHED'));
    assert.ok(warnCapSnap.warnings.some((w) => w.code === 'MAX_FILES_REACHED'));

    // 8. Partial scan with duplicate files preserves groups while marking duplicate analysis incomplete
    const partialDupDir = path.join(base, 'partial_dups');
    const unvisitedSub = path.join(partialDupDir, 'z_unvisited', 'inner');
    fs.mkdirSync(unvisitedSub, { recursive: true });
    const sharedText = 'Physics thermodynamics entropy velocity momentum mechanics formulas.';
    fs.writeFileSync(path.join(partialDupDir, 'a_dup1.txt'), sharedText);
    fs.writeFileSync(path.join(partialDupDir, 'b_dup2.txt'), sharedText);
    fs.writeFileSync(path.join(unvisitedSub, 'deep_dup.txt'), sharedText);

    const partialDupSnap = await buildContextSnapshot(makeTask(rel('partial_dups')), {
      limits: { maxDepth: 1 },
      expectedFolders: []
    });
    assert.strictEqual(partialDupSnap.scanIncomplete, true);
    assert.strictEqual(partialDupSnap.exactDuplicates.length, 1);
    assert.strictEqual(partialDupSnap.exactDuplicates[0].incompleteScan, true);
    assert.strictEqual(partialDupSnap.duplicateAnalysisComplete, false);
    assert.ok(partialDupSnap.duplicateAnalysisWarning);
    assert.strictEqual(partialDupSnap.summary.duplicateAnalysisComplete, false);

    // 9. Content analysis limit reached (scanComplete=true, contentAnalysisComplete=false)
    const contentLimitDir = path.join(base, 'content_limit');
    fs.mkdirSync(contentLimitDir, { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(contentLimitDir, `doc_${i}.txt`), `Chemistry stoichiometry titration ${i}`);
    }
    const contentLimitSnap = await buildContextSnapshot(makeTask(rel('content_limit')), {
      documentLimits: { maxContentFiles: 2 },
      expectedFolders: []
    });
    assert.strictEqual(contentLimitSnap.scanComplete, true);
    assert.strictEqual(contentLimitSnap.scanIncomplete, false);
    assert.strictEqual(contentLimitSnap.contentAnalysisComplete, false);
    assert.strictEqual(contentLimitSnap.contentAnalysisLimited, true);
    assert.strictEqual(contentLimitSnap.contentAnalysisLimit, 2);
    assert.strictEqual(contentLimitSnap.contentFilesAnalyzed, 2);
    assert.strictEqual(contentLimitSnap.contentFilesSkipped, 2);
    assert.strictEqual(contentLimitSnap.contentSkippedFiles.length, 2);
    assert.strictEqual(contentLimitSnap.summary.reviewRequiredFiles.filter((f) => f.skippedContentAnalysis).length, 2);

    // 10. Summary display-array truncation independent from scan truncation (205 supported files)
    const summaryCapDir = path.join(base, 'summary_cap');
    fs.mkdirSync(summaryCapDir, { recursive: true });
    for (let i = 0; i < 205; i += 1) {
      fs.writeFileSync(path.join(summaryCapDir, `item_${String(i).padStart(3, '0')}.txt`), 'General notes item.');
    }
    const summaryCapSnap = await buildContextSnapshot(makeTask(rel('summary_cap')), {
      limits: { maxFiles: 500, maxResults: 500 },
      documentLimits: { maxContentFiles: 1 },
      expectedFolders: []
    });
    assert.strictEqual(summaryCapSnap.scanComplete, true);
    assert.strictEqual(summaryCapSnap.scanIncomplete, false);
    assert.strictEqual(summaryCapSnap.scanTruncated, false);
    assert.strictEqual(summaryCapSnap.summary.summaryTruncated, true);
    assert.strictEqual(summaryCapSnap.summary.sectionTruncation.supportedFiles.truncated, true);
    assert.strictEqual(summaryCapSnap.summary.sectionTruncation.supportedFiles.totalCount, 205);
    assert.strictEqual(summaryCapSnap.summary.sectionTruncation.supportedFiles.shownCount, 200);
    assert.strictEqual(summaryCapSnap.summary.sectionTruncation.emptyFiles.truncated, false);
    assert.strictEqual(summaryCapSnap.summary.contentFilesSkipped, 204);

    // 11 & 12. Agent blocks normal confirmation on incomplete scan, allows safe rescan, and warns planner
    const agentDir = path.join(base, 'agent_rescan_flow');
    let deepCursor = agentDir;
    for (let d = 1; d <= 12; d += 1) deepCursor = path.join(deepCursor, `d${d}`);
    fs.mkdirSync(deepCursor, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'py_script.py'), 'import numpy as np\ndef calc(): return 1\n');
    fs.writeFileSync(path.join(deepCursor, 'too_deep.txt'), 'COA deep cache memory.');

    const mockClient = {
      model: 'mock-m22',
      providerLabel: 'Mock',
      assertConfigured() {},
      async generate() { return { content: { role: 'model', parts: [] }, text: 'Reviewed incomplete limit safely.', functionCalls: [] }; }
    };

    const incompleteTask = await startAgentTask({
      instruction: 'Organize documents safely.',
      readPaths: [rel('agent_rescan_flow')],
      writePaths: [rel('output')],
      client: mockClient,
      background: false
    });
    assert.strictEqual(incompleteTask.status, 'awaiting_plan_confirmation');
    assert.strictEqual(incompleteTask.contextSnapshot.scanIncomplete, true);
    assert.strictEqual(incompleteTask.contextSnapshot.scanCompletionReason, 'MAX_DEPTH_REACHED');
    assert.strictEqual(incompleteTask.pendingContextConfirmation, false);
    assert.strictEqual(incompleteTask.pendingContextRescan, true);

    await assert.rejects(
      confirmAgentContext(incompleteTask.id, [], mockClient, false),
      (err) => err && err.statusCode === 409 && /incomplete/i.test(err.message)
    );

    // Remove overly deep subtree, then add 102 files to also trigger contentAnalysisLimited on complete rescan
    fs.rmSync(path.join(agentDir, 'd1'), { recursive: true, force: true });
    for (let i = 0; i < 102; i += 1) {
      fs.writeFileSync(path.join(agentDir, `batch_${i}.txt`), 'Python pandas data notes');
    }

    const rescannedTask = await rescanAgentContext(incompleteTask.id);
    assert.strictEqual(rescannedTask.contextSnapshot.scanComplete, true);
    assert.strictEqual(rescannedTask.contextSnapshot.scanIncomplete, false);
    assert.strictEqual(rescannedTask.contextSnapshot.contentAnalysisLimited, true);
    assert.strictEqual(rescannedTask.pendingContextConfirmation, true);
    assert.strictEqual(rescannedTask.pendingContextRescan, false);

    const confirmedTask = await confirmAgentContext(rescannedTask.id, [], mockClient, false);
    assert.strictEqual(confirmedTask.status, 'completed');
    const plannerPrompt = confirmedTask.contents.map((c) => c.parts?.map((p) => p.text || '').join('\n')).join('\n');
    assert.ok(plannerPrompt.includes('"scanComplete":true'));
    assert.ok(plannerPrompt.includes('"hashingComplete":true'));
    assert.ok(plannerPrompt.includes('"contentAnalysisLimited":true'));
    assert.ok(plannerPrompt.includes('Do NOT assume this workspace inventory, duplicate list, or file summary is complete'));

    // 13 (Part A): Completed workspace scan where hashing fails/mutates/disappears MUST mark duplicateAnalysisComplete=false while preserving found duplicate groups
    const hashFailDir = path.join(base, 'hash_fail_complete_scan');
    fs.mkdirSync(hashFailDir, { recursive: true });
    const dupBytes = 'Python numpy dataframe exact duplicate sample.\n';
    fs.writeFileSync(path.join(hashFailDir, 'dup_a.txt'), dupBytes);
    fs.writeFileSync(path.join(hashFailDir, 'dup_b.txt'), dupBytes);
    fs.writeFileSync(path.join(hashFailDir, 'mutated_file.txt'), 'Initial bytes before mid-hash change.');

    const origCreateReadStream = fs.createReadStream;
    let mutatedTriggered = false;
    fs.createReadStream = function (filePath, options) {
      const stream = origCreateReadStream.call(fs, filePath, options);
      if (!mutatedTriggered && String(filePath).endsWith('mutated_file.txt')) {
        mutatedTriggered = true;
        fs.appendFileSync(filePath, ' EXTRA_BYTES');
      }
      return stream;
    };
    let hashFailSnap;
    try {
      hashFailSnap = await buildContextSnapshot(makeTask(rel('hash_fail_complete_scan')), { expectedFolders: [] });
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
    assert.strictEqual(hashFailSnap.scanComplete, true, 'Workspace traversal completed');
    assert.strictEqual(hashFailSnap.hashingComplete, false, 'Hashing must report incomplete after mid-hash mutation');
    assert.strictEqual(hashFailSnap.hashingIncompleteFiles.length, 1);
    assert.strictEqual(hashFailSnap.hashingIncompleteFiles[0].code, 'FILE_CHANGED_DURING_HASH');
    assert.strictEqual(hashFailSnap.duplicateAnalysisComplete, false, 'duplicateAnalysisComplete must be false when hashing is incomplete');
    assert.ok(hashFailSnap.duplicateAnalysisWarning && /hashing/i.test(hashFailSnap.duplicateAnalysisWarning));
    assert.strictEqual(hashFailSnap.exactDuplicates.length, 1, 'Valid duplicate group must be preserved');
    assert.strictEqual(hashFailSnap.exactDuplicates[0].incompleteHashing, true);
    assert.strictEqual(hashFailSnap.summary.hashingComplete, false);
    assert.strictEqual(hashFailSnap.summary.duplicateAnalysisComplete, false);

    // 13b (Part A): File disappearing while streaming hash must also make hashingComplete=false & duplicateAnalysisComplete=false
    const hashVanishDir = path.join(base, 'hash_vanish_scan');
    fs.mkdirSync(hashVanishDir, { recursive: true });
    fs.writeFileSync(path.join(hashVanishDir, 'stable.txt'), 'Physics energy momentum');
    fs.writeFileSync(path.join(hashVanishDir, 'vanish_mid.txt'), 'To be deleted during hashing.');
    fs.createReadStream = function (filePath, options) {
      if (String(filePath).endsWith('vanish_mid.txt') && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      return origCreateReadStream.call(fs, filePath, options);
    };
    let vanishSnap;
    try {
      vanishSnap = await buildContextSnapshot(makeTask(rel('hash_vanish_scan')), { expectedFolders: [] });
    } finally {
      fs.createReadStream = origCreateReadStream;
    }
    assert.strictEqual(vanishSnap.hashingComplete, false);
    assert.strictEqual(vanishSnap.duplicateAnalysisComplete, false);
    assert.ok(vanishSnap.hashingIncompleteFiles.some((f) => f.code === 'FILE_DISAPPEARED_DURING_HASH'));

    // 14 (Part B): Directory at maxDepth containing ONLY files and empty folders MUST complete cleanly; subdirs mark MAX_DEPTH_REACHED
    const leafDepthDir = path.join(base, 'leaf_depth_root');
    const leafFilesOnly = path.join(leafDepthDir, 'leaf_with_files');
    const leafEmpty = path.join(leafDepthDir, 'leaf_empty');
    fs.mkdirSync(leafFilesOnly, { recursive: true });
    fs.mkdirSync(leafEmpty, { recursive: true });
    fs.writeFileSync(path.join(leafFilesOnly, 'inside_leaf.txt'), 'Python matplotlib dataframe plot');

    const leafDepthSnap = await buildContextSnapshot(makeTask(rel('leaf_depth_root')), {
      limits: { maxDepth: 1 },
      expectedFolders: []
    });
    assert.strictEqual(leafDepthSnap.scanComplete, true, 'Leaf directory with no subdirectories at maxDepth must be scanComplete=true');
    assert.strictEqual(leafDepthSnap.scanIncomplete, false);
    assert.strictEqual(leafDepthSnap.scanCompletionReason, 'COMPLETE');
    assert.ok(leafDepthSnap.files.some((f) => f.name === 'inside_leaf.txt'));
    assert.ok(leafDepthSnap.emptyFolders.some((p) => p.endsWith('/leaf_empty')));

    // 15 (Part C): Real HTTP integration test for POST /api/executions/:id/rescan-context & frontend helper
    const backupFiles = [FILES.workflows, FILES.installed, FILES.agentTasks, FILES.auditLedger];
    const fileBackups = new Map(backupFiles.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));
    const httpDir = path.join(base, 'http_rescan_root');
    let httpDeep = httpDir;
    for (let d = 1; d <= 12; d += 1) httpDeep = path.join(httpDeep, `nested_${d}`);
    fs.mkdirSync(httpDeep, { recursive: true });
    fs.writeFileSync(path.join(httpDir, 'intro.txt'), 'COA instruction pipeline cache memory.');
    fs.writeFileSync(path.join(httpDeep, 'deep_note.txt'), 'Too deep for default depth 10.');

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const origAssertConfigured = GeminiClient.prototype.assertConfigured;
    const origGenerate = GeminiClient.prototype.generate;
    GeminiClient.prototype.assertConfigured = () => {};
    GeminiClient.prototype.generate = async () => ({
      content: { role: 'model', parts: [{ text: 'HTTP rescan verified without side effects.' }] },
      text: 'HTTP rescan verified without side effects.',
      functionCalls: []
    });
    try {
      const wfId = 'm22-http-rescan-wf';
      saveWorkflows([
        ...getWorkflows().filter((w) => w.id !== wfId),
        {
          id: wfId,
          name: 'HTTP Rescan Test',
          permissions: { READ: [rel('http_rescan_root')], WRITE: [rel('output')], ALLOWED_DELETE_PREFIXES: [] },
          stepsTemplate: []
        }
      ]);
      saveInstalled([
        ...getInstalled().filter((i) => i.workflowId !== wfId),
        {
          workflowId: wfId,
          installedAt: new Date().toISOString(),
          approvedGrants: {
            READ: [rel('http_rescan_root')],
            WRITE: [rel('output')],
            ALLOWED_DELETE_PREFIXES: [],
            requireApprovalForOverwrite: true,
            requireApprovalForDelete: true,
            actionPermissions: {
              read: true, write: true, create: true, move: false, copy: false, delete: false, rename: false, execute_workflow: true, generate_document: true
            }
          }
        }
      ]);

      const startRes = await httpRequest(baseUrl, 'POST', '/api/executions', {
        workflowId: wfId,
        targetPath: rel('http_rescan_root'),
        instruction: 'Scan and inspect workspace.'
      });
      assert.strictEqual(startRes.status, 202);
      const execId = startRes.data.execution.id;

      // Wait until initial background scan reaches awaiting_plan_confirmation
      let execState = startRes.data.execution;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((r) => setTimeout(r, 40));
        const poll = await httpRequest(baseUrl, 'GET', `/api/executions/${encodeURIComponent(execId)}`);
        execState = poll.data.execution;
        if (execState.status === 'awaiting_plan_confirmation') break;
      }
      assert.strictEqual(execState.status, 'awaiting_plan_confirmation');
      assert.strictEqual(execState.contextSnapshot.scanIncomplete, true);

      // Blocked before rescan
      const blockedConfirm1 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/confirm-context`, { rejectedMappings: [] });
      assert.strictEqual(blockedConfirm1.status, 409);

      // 1st HTTP rescan while deep subtree still exists -> still incomplete & blocked, same ID
      const incompleteRescan = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/rescan-context`, {});
      assert.strictEqual(incompleteRescan.status, 200);
      assert.strictEqual(incompleteRescan.data.ok, true);
      assert.strictEqual(incompleteRescan.data.execution.id, execId);
      assert.strictEqual(incompleteRescan.data.execution.contextSnapshot.scanIncomplete, true);

      const blockedConfirm2 = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/confirm-context`, { rejectedMappings: [] });
      assert.strictEqual(blockedConfirm2.status, 409);

      // Remove nested >10 subtree, then run 2nd HTTP rescan -> succeeds, enables confirm-context, same ID
      fs.rmSync(path.join(httpDir, 'nested_1'), { recursive: true, force: true });
      const completeRescan = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/rescan-context`, {});
      assert.strictEqual(completeRescan.status, 200);
      assert.strictEqual(completeRescan.data.ok, true);
      assert.strictEqual(completeRescan.data.execution.id, execId);
      assert.strictEqual(completeRescan.data.execution.contextSnapshot.scanComplete, true);
      assert.strictEqual(completeRescan.data.execution.contextSnapshot.scanIncomplete, false);
      assert.strictEqual(completeRescan.data.execution.pendingContextConfirmation, true);

      // Frontend state & render handler verification against real HTTP payloads
      const appSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
      const helperMatch = appSource.match(/function escHtml[\s\S]*?function applyContextRescanResponse[\s\S]*?\n\}/);
      const renderMatch = appSource.match(/function renderContextReview[\s\S]*?\n\}/);
      assert.ok(helperMatch && renderMatch, 'Expected frontend context review & rescan helpers in public/app.js');
      const ctx = { state: { activeAgentTask: null, activeAgentTaskId: null } };
      vm.runInNewContext(`${helperMatch[0]};\n${renderMatch[0]};\nthis.applyContextRescanResponse = applyContextRescanResponse;\nthis.renderContextReview = renderContextReview;`, ctx);

      const uiIncompleteTask = ctx.applyContextRescanResponse(incompleteRescan.data);
      assert.strictEqual(ctx.state.activeAgentTaskId, execId);
      const incompleteHtml = ctx.renderContextReview(uiIncompleteTask);
      assert.ok(incompleteHtml.includes('id="btn-context-rescan"'));
      assert.ok(incompleteHtml.includes('id="btn-context-confirm" disabled'));
      assert.ok(incompleteHtml.includes('MAX_DEPTH_REACHED'));

      const uiCompleteTask = ctx.applyContextRescanResponse(completeRescan.data);
      const completeHtml = ctx.renderContextReview(uiCompleteTask);
      assert.ok(!completeHtml.includes('id="btn-context-confirm" disabled'));
      assert.ok(completeHtml.includes('id="btn-context-confirm"'));

      // Confirm-context gate now clears (HTTP 202) and passes execution ID cleanly
      const allowedConfirm = await httpRequest(baseUrl, 'POST', `/api/executions/${encodeURIComponent(execId)}/confirm-context`, { rejectedMappings: [] });
      assert.strictEqual(allowedConfirm.status, 202);
      assert.strictEqual(allowedConfirm.data.execution.id, execId);
      assert.strictEqual(allowedConfirm.data.execution.contextConfirmed, true);
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      GeminiClient.prototype.assertConfigured = origAssertConfigured;
      GeminiClient.prototype.generate = origGenerate;
      await new Promise((resolve) => server.close(resolve));
      for (const [f, content] of fileBackups.entries()) {
        if (content !== null) fs.writeFileSync(f, content);
        else if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }

    console.log('Milestone 2.2.1 context integrity, independent hashing completeness, maxDepth semantics, and HTTP rescan verification passed (tests 1-15).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
