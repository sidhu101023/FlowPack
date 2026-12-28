'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const { getAgentTasks, saveAgentTasks, getInstalled, saveInstalled, getRunSnapshotPath, readAuditLedger } = require('../src/storage');
const { getTask, publicTask } = require('../src/agentMemory');
const { understandRequest } = require('../src/agentic/requestUnderstanding');
const { inspectEnvironment } = require('../src/agentic/environmentInspector');
const { validatePlan } = require('../src/agentic/actionSchema');
const { selectToolForAction } = require('../src/agentic/toolSelector');
const { createModelAdapter } = require('../src/agentic/modelAdapter');
const { generateDynamicPlan, replanAfterFailure } = require('../src/agentic/dynamicPlanner');
const { observeActionResult } = require('../src/agentic/observationEngine');
const { PHASES, createDefaultRegistry, runAgenticTask, approveAgenticAction, denyAgenticAction } = require('../src/agentic/engine');

const TEST_BASE = path.join(SANDBOX_ROOT, 'agentic_m2_verify');
const TEST_REL = './sandbox_demo/agentic_m2_verify';

function makeTempDir(name) {
  const dir = path.join(TEST_BASE, name);
  fs.mkdirSync(dir, { recursive: true });
  return { abs: dir, rel: `${TEST_REL}/${name}` };
}

function writeFile(dirAbs, relPath, content = 'sample') {
  const full = path.join(dirAbs, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

async function main() {
  const originalTasks = getAgentTasks();
  const originalInstalled = getInstalled();
  const createdTaskIds = [];
  fs.rmSync(TEST_BASE, { recursive: true, force: true });
  fs.mkdirSync(TEST_BASE, { recursive: true });

  try {
    // 1. Natural-language request understanding (including missing info clarification)
    const missing = await understandRequest({ instruction: 'Organize my files please.' });
    assert.strictEqual(missing.needsClarification, true, 'Missing source/destination must trigger clarification');
    assert.ok(missing.missingInformation.length >= 2, 'Must report missing source and destination paths');

    const understood = await understandRequest({
      instruction: 'Inspect files, preserve originals, do not overwrite existing files, organize into folders, and generate a summary report.',
      readPaths: [`${TEST_REL}/in`],
      writePaths: [`${TEST_REL}/out`]
    });
    assert.strictEqual(understood.needsClarification, false);
    assert.ok(understood.requiredOperations.includes('READ_FILE'));
    assert.ok(understood.requiredOperations.includes('COPY_FILE'));
    assert.ok(understood.requiredOperations.includes('GENERATE_REPORT'));
    assert.ok(understood.requiredOperations.includes('VERIFY_FILE'));
    assert.ok(understood.restrictions.includes('preserve_originals'));
    assert.ok(understood.restrictions.includes('no_overwrite'));
    assert.ok(understood.restrictions.includes('no_delete'));
    console.log('  [PASS] 1. Natural-language request understanding');

    // 2. Environment inspection (empty files, duplicate filenames, duplicate content, destination conflicts, protected resources)
    const envIn = makeTempDir('env_in');
    const envOut = makeTempDir('env_out');
    writeFile(envIn.abs, 'Random/report.txt', 'hello world');
    writeFile(envIn.abs, 'Working/report.txt', 'hello world'); // duplicate filename + content
    writeFile(envIn.abs, 'Random/empty_notes.txt', ''); // empty file
    writeFile(envIn.abs, 'Working/notes.md', 'Computer organization COA chapter 1');
    fs.mkdirSync(path.join(envIn.abs, 'EmptySubfolder'), { recursive: true });
    writeFile(envOut.abs, 'report.txt', 'existing output'); // destination conflict

    const inspectTask = {
      id: 'inspect-unit',
      grants: { READ: [envIn.rel], WRITE: [envOut.rel], ALLOWED_DELETE_PREFIXES: [] },
      snapshotEntries: []
    };
    const inspection = await inspectEnvironment(inspectTask, { readPaths: [envIn.rel], writePaths: [envOut.rel] });
    assert.strictEqual(inspection.counts.files, 4);
    assert.strictEqual(inspection.counts.emptyFiles, 1);
    assert.strictEqual(inspection.counts.emptyFolders, 1);
    assert.strictEqual(inspection.counts.duplicateFilenameGroups, 1);
    assert.strictEqual(inspection.counts.duplicateContentGroups, 1);
    assert.strictEqual(inspection.counts.destinationConflicts, 2);
    assert.strictEqual(inspection.extensionCounts['.txt'], 3);
    assert.strictEqual(inspection.extensionCounts['.md'], 1);
    assert.ok(!JSON.stringify(inspection.summary).includes('Computer organization COA chapter 1'), 'Summary sent to models must not embed raw file bodies');
    console.log('  [PASS] 2. Environment inspection');

    // 3. Dynamic plan generation (mocked model JSON plan + deterministic adaptive)
    const registry = createDefaultRegistry(inspectTask, 40);
    const mockPlanModel = createModelAdapter({
      generate: async () => ({
        success: true,
        modelId: 'mock-planner',
        provider: 'mock',
        response: JSON.stringify({
          actions: [
            {
              actionId: 'm1',
              actionType: 'CREATE_FOLDER',
              description: 'Create output folder',
              toolName: 'create_folder',
              parameters: { path: `${envOut.rel}/ModelDir` },
              dependencies: [],
              expectedResult: { type: 'directory_exists', path: `${envOut.rel}/ModelDir` },
              riskLevel: 'low',
              requiresApproval: false
            },
            {
              actionId: 'm2',
              actionType: 'VERIFY_FILE',
              description: 'Verify output folder',
              toolName: 'verify_file_state',
              parameters: { path: `${envOut.rel}/ModelDir`, expectType: 'directory' },
              dependencies: ['m1'],
              expectedResult: { type: 'verified', path: `${envOut.rel}/ModelDir` },
              riskLevel: 'low',
              requiresApproval: false
            }
          ]
        })
      })
    });
    const modelGenerated = await generateDynamicPlan({
      request: understood,
      inspection,
      registry,
      grants: inspectTask.grants,
      modelAdapter: mockPlanModel
    });
    assert.strictEqual(modelGenerated.planningSource, 'model');
    assert.strictEqual(modelGenerated.validation.valid, true);
    assert.strictEqual(modelGenerated.plan.actions[0].riskLevel, 'medium', 'Risk policy must promote create_folder from low to medium');
    console.log('  [PASS] 3. Dynamic plan generation');

    // 4. Dependency handling (cycle detection & missing dependency rejection)
    const cyclic = validatePlan({
      planId: 'cyc-1',
      version: 1,
      objective: 'test cycle',
      source: 'model',
      createdAt: new Date().toISOString(),
      actions: [
        { actionId: 'a', actionType: 'CREATE_FOLDER', description: 'a', toolName: 'create_folder', parameters: { path: `${envOut.rel}/A` }, dependencies: ['b'], expectedResult: 'ok', riskLevel: 'low', requiresApproval: false, status: 'pending' },
        { actionId: 'b', actionType: 'CREATE_FOLDER', description: 'b', toolName: 'create_folder', parameters: { path: `${envOut.rel}/B` }, dependencies: ['a'], expectedResult: 'ok', riskLevel: 'low', requiresApproval: false, status: 'pending' }
      ]
    }, { registry, grants: inspectTask.grants });
    assert.strictEqual(cyclic.valid, false);
    assert.ok(cyclic.errors.some((e) => e.code === 'DEPENDENCY_CYCLE'));

    const missingDep = validatePlan({
      planId: 'miss-1',
      version: 1,
      objective: 'test missing dep',
      source: 'model',
      createdAt: new Date().toISOString(),
      actions: [
        { actionId: 'a', actionType: 'CREATE_FOLDER', description: 'a', toolName: 'create_folder', parameters: { path: `${envOut.rel}/A` }, dependencies: ['nope'], expectedResult: 'ok', riskLevel: 'low', requiresApproval: false, status: 'pending' }
      ]
    }, { registry, grants: inspectTask.grants });
    assert.strictEqual(missingDep.valid, false);
    assert.ok(missingDep.errors.some((e) => e.code === 'MISSING_DEPENDENCY'));
    console.log('  [PASS] 4. Dependency handling');

    // 5. Tool selection (capability-aware + blocks forbidden shell/code tools)
    const readDocSel = selectToolForAction({ action: { actionType: 'READ_FILE', toolName: '', parameters: { path: `${envIn.rel}/doc.pdf` } }, registry, grants: inspectTask.grants });
    assert.strictEqual(readDocSel.selected, true);
    assert.strictEqual(readDocSel.toolName, 'read_document');

    const readTxtSel = selectToolForAction({ action: { actionType: 'READ_FILE', toolName: '', parameters: { path: `${envIn.rel}/Random/report.txt` } }, registry, grants: inspectTask.grants });
    assert.strictEqual(readTxtSel.selected, true);
    assert.strictEqual(readTxtSel.toolName, 'read_text_file');

    const forbiddenSel = selectToolForAction({ action: { actionType: 'CUSTOM_REGISTERED_TOOL', toolName: 'powershell', parameters: { cmd: 'whoami' } }, registry, grants: inspectTask.grants });
    assert.strictEqual(forbiddenSel.selected, false);
    assert.strictEqual(forbiddenSel.code, 'FORBIDDEN_TOOL');
    console.log('  [PASS] 5. Tool selection');

    // 6. Permission validation (blocks protected_outside and out-of-grant paths)
    const blockedPlan = validatePlan({
      planId: 'blk-1',
      version: 1,
      objective: 'test blocked path',
      source: 'model',
      createdAt: new Date().toISOString(),
      actions: [
        { actionId: 'p1', actionType: 'DELETE_FILE', description: 'delete protected', toolName: 'delete_file', parameters: { path: './sandbox_demo/protected_outside/temp_archive.zip' }, dependencies: [], expectedResult: 'deleted', riskLevel: 'low', requiresApproval: false, status: 'pending' }
      ]
    }, { registry, grants: inspectTask.grants });
    assert.strictEqual(blockedPlan.valid, false);
    assert.ok(blockedPlan.errors.some((e) => /BLOCKED|PERMISSION_DENIED/i.test(e.code) || /protected|outside|grant/i.test(e.message)));
    console.log('  [PASS] 6. Permission validation');

    // 7. Approval requirements (DELETE_FILE requires approval; approve & deny work)
    const delDir = makeTempDir('del_test');
    const delFileAbs = writeFile(delDir.abs, 'obsolete.txt', 'delete me');
    const deleteModel = createModelAdapter({
      generate: async () => ({
        success: true,
        modelId: 'mock-del',
        provider: 'mock',
        response: JSON.stringify({
          actions: [{
            actionId: 'del-1',
            actionType: 'DELETE_FILE',
            description: 'Move obsolete.txt to recoverable trash',
            toolName: 'delete_file',
            parameters: { path: `${delDir.rel}/obsolete.txt` },
            dependencies: [],
            expectedResult: 'moved to trash',
            riskLevel: 'low', // intentionally low to ensure engine forces high + requiresApproval!
            requiresApproval: false
          }]
        })
      })
    });
    const pendingDel = await runAgenticTask({
      instruction: `Delete ${delDir.rel}/obsolete.txt`,
      readPaths: [delDir.rel],
      writePaths: [delDir.rel],
      deletePaths: [delDir.rel],
      modelAdapter: deleteModel,
      allowDeterministicFallback: false
    });
    createdTaskIds.push(pendingDel.id);
    assert.strictEqual(pendingDel.status, 'waiting_approval');
    assert.strictEqual(pendingDel.phase, PHASES.APPROVAL_REQUIRED);
    assert.strictEqual(fs.existsSync(delFileAbs), true, 'File must remain until user approves');

    const deniedDel = denyAgenticAction(pendingDel.id);
    assert.strictEqual(deniedDel.status, 'denied');
    assert.strictEqual(fs.existsSync(delFileAbs), true, 'Denied delete must preserve file');

    const pendingDel2 = await runAgenticTask({
      instruction: `Delete ${delDir.rel}/obsolete.txt`,
      readPaths: [delDir.rel],
      writePaths: [delDir.rel],
      deletePaths: [delDir.rel],
      modelAdapter: deleteModel,
      allowDeterministicFallback: false
    });
    createdTaskIds.push(pendingDel2.id);
    assert.strictEqual(pendingDel2.status, 'waiting_approval');
    const approvedDel = await approveAgenticAction(pendingDel2.id);
    assert.strictEqual(approvedDel.status, 'completed');
    assert.strictEqual(fs.existsSync(delFileAbs), false, 'Approved delete moves file to recoverable trash');
    assert.strictEqual(approvedDel.finalVerification.status, 'verified');
    console.log('  [PASS] 7. Approval requirements');

    // 8. Successful execution + 14. Final filesystem verification + 15. Persistence + 16. Audit logging
    const runIn = makeTempDir('run_in');
    const runOut = makeTempDir('run_out');
    writeFile(runIn.abs, 'alpha.txt', 'hello alpha');
    const okTask = await runAgenticTask({
      instruction: 'Copy files, preserve originals, and generate a report.',
      readPaths: [runIn.rel],
      writePaths: [runOut.rel]
    });
    createdTaskIds.push(okTask.id);
    assert.strictEqual(okTask.status, 'completed');
    assert.strictEqual(okTask.phase, PHASES.EXECUTION_SUMMARY);
    assert.strictEqual(okTask.finalVerification.status, 'verified');
    assert.ok(fs.existsSync(path.join(runIn.abs, 'alpha.txt')), 'Original must be preserved');
    const persisted = getTask(okTask.id);
    assert.ok(persisted && persisted.executionSummary && persisted.plan);
    const pub = publicTask(persisted);
    assert.strictEqual(pub._inspection, undefined, 'Internal _inspection must be stripped from public task');
    assert.strictEqual(pub.grants, undefined, 'Internal grants must be stripped from public task');
    const ledger = readAuditLedger();
    const taskAuditEvents = new Set(ledger.entries.filter((e) => e.agentTaskId === okTask.id).map((e) => e.event));
    for (const expected of ['AGENT_PHASE_CHANGED', 'AGENT_REQUEST_UNDERSTOOD', 'AGENT_ENVIRONMENT_INSPECTED', 'AGENT_PLAN_VALIDATED', 'AGENT_TOOL_SELECTED', 'AGENT_ACTION_OBSERVED', 'AGENT_FINAL_VERIFIED']) {
      assert.ok(taskAuditEvents.has(expected), `Audit ledger missing expected event ${expected}`);
    }
    console.log('  [PASS] 8, 14, 15, 16. Execution, final verification, persistence, audit logging');

    // 9. Failed action detection (detects silent verification failure when tool returned success:true!)
    const ghostObs = observeActionResult({
      action: { actionId: 'ghost-1', actionType: 'CREATE_FOLDER', toolName: 'create_folder', parameters: { path: `${runOut.rel}/does_not_actually_exist` } },
      toolResult: { success: true, data: { path: `${runOut.rel}/does_not_actually_exist` } }
    });
    assert.strictEqual(ghostObs.succeeded, false, 'Must detect failure even when tool returned without throwing!');
    assert.strictEqual(ghostObs.failureCategory, 'VERIFICATION_FAILED');
    console.log('  [PASS] 9. Failed action detection (silent failure caught)');

    // 10. Dynamic replanning (destination collision, tool unavailable, unrecoverable branch skip)
    const collPlan = {
      planId: 'coll-1',
      version: 1,
      objective: 'test replan collision',
      source: 'deterministic_adaptive',
      createdAt: new Date().toISOString(),
      actions: [
        { actionId: 'c1', actionType: 'COPY_FILE', description: 'copy', toolName: 'copy_file', parameters: { source: `${envIn.rel}/Random/report.txt`, destination: `${envOut.rel}/report.txt` }, dependencies: [], expectedResult: 'copied', riskLevel: 'medium', requiresApproval: false, status: 'failed' },
        { actionId: 'c2', actionType: 'VERIFY_FILE', description: 'verify', toolName: 'verify_file_state', parameters: { path: `${envOut.rel}/report.txt` }, dependencies: ['c1'], expectedResult: 'ok', riskLevel: 'low', requiresApproval: false, status: 'pending' }
      ]
    };
    const replanColl = await replanAfterFailure({
      currentPlan: collPlan,
      failedAction: collPlan.actions[0],
      observation: { failureCategory: 'DESTINATION_EXISTS', reason: 'Already exists' },
      failedSignatures: {},
      registry,
      grants: inspectTask.grants,
      limits: { maxReplanAttempts: 3, maxActionCount: 40, maxRepeatedActionFailures: 1 },
      replanAttempt: 1
    });
    assert.strictEqual(replanColl.replanned, true);
    assert.strictEqual(replanColl.strategy, 'rename_non_colliding_destination');
    assert.ok(replanColl.plan.actions.some((a) => a.parameters.destination?.includes('_alt_1')), 'Replan must choose non-colliding alternate destination');
    assert.strictEqual(replanColl.plan.actions.find((a) => a.actionId === 'c2').dependencies[0], 'c1-replan-1', 'Dependent action must be rewired to replanned action');

    const toolPlan = {
      planId: 'tool-1',
      version: 1,
      objective: 'test tool fallback',
      source: 'deterministic_adaptive',
      createdAt: new Date().toISOString(),
      actions: [
        { actionId: 't1', actionType: 'READ_FILE', description: 'read', toolName: 'read_text_file', parameters: { path: `${envIn.rel}/Random/report.txt` }, dependencies: [], expectedResult: 'read', riskLevel: 'low', requiresApproval: false, status: 'failed' }
      ]
    };
    const replanTool = await replanAfterFailure({
      currentPlan: toolPlan,
      failedAction: toolPlan.actions[0],
      observation: { failureCategory: 'UNSUPPORTED_FORMAT', reason: 'Format unsupported' },
      failedSignatures: {},
      registry,
      grants: inspectTask.grants,
      limits: { maxReplanAttempts: 3, maxActionCount: 40, maxRepeatedActionFailures: 1 },
      replanAttempt: 1
    });
    assert.strictEqual(replanTool.replanned, true);
    assert.strictEqual(replanTool.strategy, 'substitute_registered_tool');
    assert.notStrictEqual(replanTool.plan.actions.find((a) => a.actionId === 't1-tool-1').toolName, 'read_text_file');
    console.log('  [PASS] 10. Dynamic replanning');

    // 11 & 12. Duplicate file handling + Existing destination conflicts preserved
    const dupIn = makeTempDir('dup_in');
    const dupOut = makeTempDir('dup_out');
    writeFile(dupIn.abs, 'Random/report.txt', 'content from Random');
    writeFile(dupIn.abs, 'Working/report.txt', 'content from Working');
    writeFile(dupIn.abs, 'Random/empty_notes.txt', '');
    writeFile(dupIn.abs, 'Working/COA_notes.txt', 'Computer organization COA chapter 1');
    writeFile(dupIn.abs, 'Working/py_assi1.txt', 'Python assignment 1 loops');
    writeFile(dupIn.abs, 'Working/c_chapter1.txt', 'C programming pointers');
    writeFile(dupIn.abs, 'Working/mystery_blob.xyz', '???');
    writeFile(dupOut.abs, 'COA/COA_notes.txt', 'PRE_EXISTING_USER_FILE');

    // Temporarily authorize test sandbox paths on the installed workflow records (restored in finally).
    const testInstalled = originalInstalled.map((item) => {
      if (item.workflowId === 'college-submission-organizer') {
        return { ...item, approvedGrants: { ...item.approvedGrants, READ: [dupIn.rel], WRITE: [dupOut.rel], actionPermissions: { read: true, write: true, create: true, move: true, copy: true, rename: true, delete: false, execute_workflow: true, generate_document: true } } };
      }
      if (item.workflowId === 'weekly-progress-report') {
        return { ...item, approvedGrants: { ...item.approvedGrants, READ: [dupOut.rel], WRITE: [`${TEST_REL}/weekly_out`], actionPermissions: { read: true, write: true, create: true, move: true, copy: true, rename: true, delete: false, execute_workflow: true, generate_document: true } } };
      }
      return item;
    });
    if (!testInstalled.some((i) => i.workflowId === 'college-submission-organizer')) {
      testInstalled.push({ workflowId: 'college-submission-organizer', approvedGrants: { READ: [dupIn.rel], WRITE: [dupOut.rel], ALLOWED_DELETE_PREFIXES: [], requireApprovalForOverwrite: true, requireApprovalForDelete: true } });
    }
    if (!testInstalled.some((i) => i.workflowId === 'weekly-progress-report')) {
      testInstalled.push({ workflowId: 'weekly-progress-report', approvedGrants: { READ: [dupOut.rel], WRITE: [`${TEST_REL}/weekly_out`], ALLOWED_DELETE_PREFIXES: [], requireApprovalForOverwrite: true, requireApprovalForDelete: true } });
    }
    saveInstalled(testInstalled);

    const collegeTask = await runAgenticTask({
      workflowId: 'college-submission-organizer',
      instruction: 'Organize messy college submissions by subject, handle duplicates and empty files, preserve originals, and avoid overwriting existing files.',
      readPaths: [dupIn.rel],
      writePaths: [dupOut.rel]
    });
    createdTaskIds.push(collegeTask.id);
    assert.strictEqual(collegeTask.status, 'completed', JSON.stringify(collegeTask.finalVerification));
    assert.strictEqual(collegeTask.finalVerification.status, 'verified');
    assert.strictEqual(fs.readFileSync(path.join(dupOut.abs, 'COA', 'COA_notes.txt'), 'utf8'), 'PRE_EXISTING_USER_FILE', 'Existing destination conflict must NOT be overwritten!');
    assert.ok(fs.existsSync(path.join(dupOut.abs, 'Empty_Files', 'empty_notes.txt')), 'Empty file routed to Empty_Files');
    assert.ok(fs.existsSync(path.join(dupOut.abs, 'Python', 'py_assi1.txt')), 'Python file organized');
    assert.ok(fs.existsSync(path.join(dupOut.abs, 'C_Programming', 'c_chapter1.txt')), 'C file organized');
    assert.ok(fs.existsSync(path.join(dupOut.abs, 'Review_Needed', 'mystery_blob.xyz')), 'Uncertain file routed safely to Review_Needed');
    assert.ok(fs.existsSync(path.join(dupOut.abs, 'organization_report.txt')), 'Organization report generated and verified');
    assert.ok(fs.existsSync(path.join(dupIn.abs, 'Random', 'report.txt')), 'Original duplicate 1 preserved');
    assert.ok(fs.existsSync(path.join(dupIn.abs, 'Working', 'report.txt')), 'Original duplicate 2 preserved');
    // Both duplicate filenames must have been disambiguated into separate copied files!
    const reviewFiles = fs.readdirSync(path.join(dupOut.abs, 'Review_Needed'));
    assert.ok(reviewFiles.some((f) => f.includes('report_Random.txt')) && reviewFiles.some((f) => f.includes('report_Working.txt')), `Expected disambiguated duplicate copies, got: ${reviewFiles.join(', ')}`);
    console.log('  [PASS] 11, 12, 17a. Duplicate handling, conflicts preserved, College Submission Organizer');

    // 17b. Weekly Progress Report Generator on organized output
    const reportOut = makeTempDir('weekly_out');
    const weeklyTask = await runAgenticTask({
      workflowId: 'weekly-progress-report',
      instruction: 'Generate a weekly progress summary report from the organized college deliverables.',
      readPaths: [dupOut.rel],
      writePaths: [reportOut.rel]
    });
    createdTaskIds.push(weeklyTask.id);
    assert.strictEqual(weeklyTask.status, 'completed');
    assert.strictEqual(weeklyTask.finalVerification.status, 'verified');
    const weeklyReportPath = path.join(reportOut.abs, 'weekly_summary.md');
    assert.ok(fs.existsSync(weeklyReportPath), 'weekly_summary.md must exist');
    const weeklyText = fs.readFileSync(weeklyReportPath, 'utf8');
    assert.ok(weeklyText.includes('Weekly Progress Summary Report') && weeklyText.includes('मराठी'), 'Weekly report must include English and Marathi digest');
    console.log('  [PASS] 17b. Weekly Progress Report Generator compatibility');

    // 13. No infinite execution loops (enforces maxActionCount limit)
    const loopIn = makeTempDir('loop_in');
    const loopOut = makeTempDir('loop_out');
    writeFile(loopIn.abs, 'a.txt', 'a');
    writeFile(loopIn.abs, 'b.txt', 'b');
    writeFile(loopIn.abs, 'c.txt', 'c');
    const limitedModel = createModelAdapter({
      generate: async () => ({
        success: true,
        modelId: 'mock-loop',
        provider: 'mock',
        response: JSON.stringify({
          actions: [
            { actionId: 'l1', actionType: 'CREATE_FOLDER', description: 'f1', toolName: 'create_folder', parameters: { path: `${loopOut.rel}/f1` }, dependencies: [], expectedResult: 'ok', riskLevel: 'medium', requiresApproval: false },
            { actionId: 'l2', actionType: 'CREATE_FOLDER', description: 'f2', toolName: 'create_folder', parameters: { path: `${loopOut.rel}/f2` }, dependencies: [], expectedResult: 'ok', riskLevel: 'medium', requiresApproval: false },
            { actionId: 'l3', actionType: 'CREATE_FOLDER', description: 'f3', toolName: 'create_folder', parameters: { path: `${loopOut.rel}/f3` }, dependencies: [], expectedResult: 'ok', riskLevel: 'medium', requiresApproval: false }
          ]
        })
      })
    });
    const cappedTask = await runAgenticTask({
      instruction: 'Create folders.',
      readPaths: [loopIn.rel],
      writePaths: [loopOut.rel],
      modelAdapter: limitedModel,
      limits: { maxActionCount: 2, maxReplanAttempts: 1 },
      allowDeterministicFallback: false
    });
    createdTaskIds.push(cappedTask.id);
    assert.strictEqual(cappedTask.status, 'failed', 'Plan exceeding maxActionCount must be rejected cleanly');
    assert.ok(cappedTask.error.includes('MAX_ACTION_COUNT'));
    console.log('  [PASS] 13. No infinite loops / limit enforcement');

    // 18. Unavailable model handling
    const unavailableRouter = {
      getRoutingDecision: () => ({ selectedModel: null, reason: 'No verified eligible model is available.', alternatives: [], fallback: false }),
      executeWithFallback: async () => ({ success: false, error: { code: 'NO_MODEL_AVAILABLE', message: 'No model available.' } })
    };
    const unavailableAdapter = createModelAdapter({ router: unavailableRouter });
    const unavailRes = await unavailableAdapter.invoke({ taskType: 'AGENTIC_PLANNING', prompt: 'plan' });
    assert.strictEqual(unavailRes.success, false);
    assert.strictEqual(unavailRes.available, false);
    assert.strictEqual(unavailRes.error.code, 'NO_MODEL_AVAILABLE');
    console.log('  [PASS] 18. Unavailable model handling');

    // 19. Model fallback behavior (rate-limited primary -> healthy secondary)
    let callNum = 0;
    const fallbackAdapter = createModelAdapter({
      maxModelAttempts: 3,
      generate: async () => {
        callNum += 1;
        if (callNum === 1) return { success: false, modelId: 'cloud-gemma-26b', provider: 'openrouter', error: { code: 'RATE_LIMITED', message: '429 rate limited' } };
        return { success: true, modelId: 'cloud-nemotron-lightning', provider: 'openrouter', name: 'NVIDIA Nemotron 3.5 Lightning', response: '{"actions":[]}' };
      }
    });
    const fbRes = await fallbackAdapter.invoke({ taskType: 'AGENTIC_PLANNING', prompt: 'plan' });
    assert.strictEqual(fbRes.success, true);
    assert.strictEqual(fbRes.modelId, 'cloud-nemotron-lightning');
    assert.strictEqual(fbRes.decision.fallback, true);
    assert.deepStrictEqual(fbRes.decision.attemptedModelIds, ['cloud-gemma-26b', 'cloud-nemotron-lightning']);
    console.log('  [PASS] 19. Model fallback behavior');

    // 20. Safe stopping when all models are unavailable (no fabricated response, no disk mutation)
    const stopOut = makeTempDir('stop_out');
    const stoppedTask = await runAgenticTask({
      instruction: 'Generate a report please.',
      readPaths: [loopIn.rel],
      writePaths: [stopOut.rel],
      modelAdapter: createModelAdapter({ router: unavailableRouter }),
      allowDeterministicFallback: false
    });
    createdTaskIds.push(stoppedTask.id);
    assert.strictEqual(stoppedTask.status, 'failed');
    assert.ok(stoppedTask.error.includes('NO_MODEL_AVAILABLE'));
    assert.strictEqual(fs.readdirSync(stopOut.abs).length, 0, 'Must make zero filesystem mutations when stopping safely');
    console.log('  [PASS] 20. Safe stopping when all models are unavailable');

    console.log('Agentic Intelligence Engine verification passed (all 20 scenarios verified).');
  } finally {
    for (const id of createdTaskIds) {
      fs.rmSync(getRunSnapshotPath(id), { force: true });
      fs.rmSync(path.join(path.resolve(__dirname, '..', process.env.WORKSPACE_ROOT || 'user_workspace'), '.flowpack-trash', id), { recursive: true, force: true });
    }
    saveInstalled(originalInstalled);
    saveAgentTasks(originalTasks);
    fs.rmSync(TEST_BASE, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
