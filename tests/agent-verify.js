const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const { startAgentTask, startWorkflowAgentTask, confirmAgentContext, confirmAgentActionPlan, approveAgentTask, denyAgentTask, pauseAgentTask, resumeAgentTask, cancelAgentTask, retryAgentTask } = require('../src/agent');
const { createAgentTools, validateInput } = require('../src/agentTools');
const { TOOL_DECLARATIONS } = require('../src/agentSchemas');
const { getTask } = require('../src/agentMemory');
const { getAgentTasks, saveAgentTasks, getRunSnapshotPath, getWorkflows, saveWorkflows, getInstalled, saveInstalled } = require('../src/storage');
const { executeUndoActions } = require('../src/sandboxGuard');
const { GeminiClient } = require('../src/geminiClient');
const { ToolRegistry } = require('../src/toolRegistry');
const { z } = require('zod');
const ExcelJS = require('exceljs');
const { resolveWorkflowTarget } = require('../src/agent');
const { WORKSPACE_ROOT, PROJECT_ROOT } = require('../src/sandboxGuard');

const base = path.join(SANDBOX_ROOT, 'agent_test');
const input = path.join(base, 'input');
const output = path.join(base, 'output');
const inputRel = 'agent_test/input';
const outputRel = 'agent_test/output';

class MockClient {
  constructor(responses) { this.responses = responses; this.model = 'mock-unit-test'; this.sent = []; }
  assertConfigured() {}
  async generate(contents, tools) {
    this.sent.push({ contents: JSON.parse(JSON.stringify(contents)), tools });
    assert.deepStrictEqual(tools.map((item) => item.name), TOOL_DECLARATIONS.map((item) => item.name));
    return this.responses.shift();
  }
}
const callResponse = (calls) => ({ content: { role: 'model', parts: calls.map((call) => ({ functionCall: call })) }, functionCalls: calls, text: '' });
const finalResponse = (text) => ({ content: { role: 'model', parts: [{ text }] }, functionCalls: [], text });
async function startAndConfirm(options) {
  const created = await startAgentTask(options);
  let task = getTask(created.id);
  for (let attempt = 0; attempt < 100 && task.status !== 'awaiting_plan_confirmation'; attempt += 1) { await new Promise((resolve) => setTimeout(resolve, 10)); task = getTask(created.id); }
  assert.strictEqual(task.status, 'awaiting_plan_confirmation');
  let result = await confirmAgentContext(task.id, [], options.client, Boolean(options.background));
  if (options.background) return result;
  while (true) {
    if (result.status === 'awaiting_action_plan') result = await confirmAgentActionPlan(task.id, true, options.client, false);
    else if (result.status === 'waiting_approval' && options.autoApprove !== false) result = await approveAgentTask(task.id, options.client, false);
    else break;
  }
  return result;
}

async function waitForActiveTask(taskId) {
  const active = new Set(['pending', 'planning', 'running']);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const task = getTask(taskId);
    if (active.has(task?.status)) return task;
    if (['completed', 'failed', 'cancelled', 'denied'].includes(task?.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return getTask(taskId);
}

async function main() {
  const registry = new ToolRegistry().register({ name: 'sum', description: 'Test tool', schema: z.object({ value: z.number() }), handler: ({ value }) => ({ result: value + 1 }), permissions: ['READ'], risk: 'low' });
  assert.strictEqual(registry.get('sum').name, 'sum'); assert.strictEqual(registry.list().length, 1);
  const registeredResult = await registry.execute('sum', { value: 2 }, { checkPermission: async () => ({ allowed: true }) });
  assert.strictEqual(registeredResult.success, true); assert.deepStrictEqual(registeredResult.data, { result: 3 }); assert.strictEqual(registeredResult.error, null);
  assert.strictEqual((await registry.execute('sum', { value: 'bad' })).error.code, 'INVALID_ARGUMENTS');
  assert.strictEqual((await registry.execute('missing', {})).error.code, 'UNKNOWN_TOOL');
  assert.strictEqual((await registry.execute('sum', { value: 2 })).error.code, 'PERMISSION_CHECK_REQUIRED');
  assert.strictEqual((await registry.execute('sum', { value: 2 }, { checkPermission: async () => ({ allowed: false }) })).error.code, 'PERMISSION_DENIED');

  const originalTasks = getAgentTasks();
  const originalWorkflows = getWorkflows();
  const originalInstalled = getInstalled();
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(input, { recursive: true }); fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(input, 'assignment.txt'), 'Physics: motion and energy');
  const workspaceTarget = path.join(WORKSPACE_ROOT, 'agent_verify_target');
  fs.mkdirSync(workspaceTarget, { recursive: true });
  assert.strictEqual(resolveWorkflowTarget(workspaceTarget).virtualTarget, 'workspace/agent_verify_target');
  assert.throws(() => resolveWorkflowTarget(path.dirname(PROJECT_ROOT)), /outside FlowPack/);
  assert.throws(() => resolveWorkflowTarget(`${WORKSPACE_ROOT}${path.sep}..${path.sep}outside`), /traversal|outside FlowPack/);
  const grants = { READ: [inputRel, outputRel], WRITE: [inputRel, outputRel], ALLOWED_DELETE_PREFIXES: [], requireApprovalForOverwrite: true };

  assert.throws(() => validateInput('unknown_tool', {}), /Unknown agent tool/);
  assert.throws(() => validateInput('read_text_file', { path: '../outside.txt' }), /sandbox relative/);
  const toolsTask = { id: 'agent-tools-test', grants, snapshotEntries: [] };
  const tools = createAgentTools(toolsTask);
  assert.strictEqual((await tools.read_text_file({ path: `${inputRel}/assignment.txt` })).text, 'Physics: motion and energy');
  assert.strictEqual((await tools.read_file({ path: `${inputRel}/assignment.txt` })).text, 'Physics: motion and energy');
  assert.strictEqual((await tools.get_file_metadata({ path: `${inputRel}/assignment.txt` })).extension, '.txt');
  assert.ok((await tools.list_files({ path: inputRel, recursive: true })).count >= 1);
  assert.strictEqual((await tools.search_files({ path: inputRel, query: 'assignment', search_content: true })).count, 1);
  assert.strictEqual((await tools.search_files({ path: inputRel, query: 'motion', search_content: true })).count, 1);
  const symlinkTarget = path.join(base, 'ungranted'); const symlinkPath = path.join(input, 'escape');
  fs.mkdirSync(symlinkTarget, { recursive: true }); fs.writeFileSync(path.join(symlinkTarget, 'secret.txt'), 'outside the grant');
  try {
    fs.symlinkSync(symlinkTarget, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(() => tools.read_file({ path: `${inputRel}/escape/secret.txt` }), /BLOCKED|outside|grant/i);
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'UNKNOWN') throw error;
  } finally { if (fs.existsSync(symlinkPath)) fs.rmSync(symlinkPath, { recursive: true, force: true }); }
  const newFolder = await tools.create_folder({ path: `${outputRel}/new-project` });
  assert.strictEqual(newFolder.verified, true);
  fs.writeFileSync(path.join(input, 'move-me.txt'), 'move test');
  assert.strictEqual((await tools.copy_file({ source: `${inputRel}/move-me.txt`, destination: `${outputRel}/copied.txt` })).verified, true);
  assert.strictEqual((await tools.move_file({ source: `${inputRel}/move-me.txt`, destination: `${outputRel}/moved.txt` })).verified, true);
  assert.strictEqual((await tools.rename_file({ source: `${outputRel}/moved.txt`, destination: `${outputRel}/renamed.txt` })).verified, true);
  const reportPdf = await tools.generate_report({ path: `${outputRel}/report.pdf`, content: '# Test Report\nA real PDF report.\n\n| Topic | Count |\n| --- | --- |\n| Physics | 1 |' });
  assert.strictEqual(reportPdf.verified, true); assert.ok(fs.readFileSync(path.join(output, 'report.pdf')).subarray(0, 4).toString() === '%PDF');
  const reportDocx = await tools.generate_report({ path: `${outputRel}/report.docx`, content: '# Test Report\nA real DOCX report.\n\n| Topic | Count |\n| --- | --- |\n| Physics | 1 |' });
  assert.strictEqual(reportDocx.verified, true);
  const xlsx = await tools.create_spreadsheet({ path: `${outputRel}/report.xlsx`, sheets: [{ name: 'Summary', columns: [{ header: 'Topic', key: 'topic' }, { header: 'Count', key: 'count' }, { header: 'Total', key: 'total' }], rows: [{ topic: 'Physics', count: 1, total: '=SUM(B2:B2)' }] }] });
  assert.strictEqual(xlsx.verified, true);
  const reopenedWorkbook = new ExcelJS.Workbook(); await reopenedWorkbook.xlsx.readFile(path.join(output, 'report.xlsx'));
  assert.strictEqual(reopenedWorkbook.worksheets[0].getCell('C2').formula, 'SUM(B2:B2)');
  const extractedDocx = await tools.read_document({ path: `${outputRel}/report.docx` }); assert.ok(extractedDocx.content.includes('Test Report'));
  const extractedXlsx = await tools.read_document({ path: `${outputRel}/report.xlsx` }); assert.strictEqual(extractedXlsx.structure.sheets[0].rowCount, 2);
  const extractedPdf = await tools.read_document({ path: `${outputRel}/report.pdf` }); assert.ok(extractedPdf.content.includes('Test Report'));
  const deletionTask = { id: 'agent-trash-test', grants: { ...grants, ALLOWED_DELETE_PREFIXES: [inputRel], requireApprovalForDelete: true }, snapshotEntries: [] };
  const deleteTools = createAgentTools(deletionTask);
  const deleteApproval = await deleteTools.delete_file({ path: `${inputRel}/assignment.txt` }); assert.ok(deleteApproval.approval);
  const trashed = await deleteTools.delete_file({ path: `${inputRel}/assignment.txt` }, { approved: true }); assert.strictEqual(trashed.verified, true);
  assert.strictEqual(fs.existsSync(path.join(input, 'assignment.txt')), false);
  assert.ok(executeUndoActions(deletionTask.snapshotEntries).some((entry) => entry.includes('assignment.txt')));
  assert.strictEqual(fs.existsSync(path.join(input, 'assignment.txt')), true);
  await assert.rejects(() => tools.read_text_file({ path: 'protected_outside/temp_archive.zip' }), /BLOCKED|protected_outside/);

  const firstClient = new MockClient([
    callResponse([{ name: 'list_files', args: { path: inputRel, recursive: true } }, { name: 'read_text_file', args: { path: `${inputRel}/assignment.txt` } }]),
    finalResponse('Found one Physics assignment and verified its contents.')
  ]);
  const completed = await startAndConfirm({ instruction: 'Inspect assignment files.', readPaths: [inputRel], writePaths: [outputRel], client: firstClient });
  assert.strictEqual(completed.status, 'completed');
  assert.strictEqual(firstClient.sent.length, 2, 'Multiple function calls should be processed before the next Gemini turn.');
  assert.ok(firstClient.sent[1].contents.some((item) => item.parts?.some((part) => part.functionResponse?.name === 'read_text_file')), 'Actual tool results must be returned to Gemini.');
  assert.ok(JSON.stringify(firstClient.sent[1].contents).includes('UNTRUSTED FILE CONTENT'), 'File text returned to Gemini must be explicitly marked as untrusted data.');
  assert.ok(completed.timeline.some((item) => item.type === 'tool_result'));
  assert.strictEqual(completed.toolCalls, 2);
  assert.deepStrictEqual(completed.generatedPaths, [], 'Read-only calls must not be recorded as generated output paths.');

  const actionPlanClient = new MockClient([callResponse([{ name: 'create_folder', args: { path: `${outputRel}/plan-preview-folder` } }])]);
  const actionPlanTask = await startAgentTask({ instruction: 'Create a folder after I review the proposed action.', readPaths: [inputRel], writePaths: [outputRel], client: actionPlanClient });
  const actionPreview = await confirmAgentContext(actionPlanTask.id, [], actionPlanClient, false);
  assert.strictEqual(actionPreview.status, 'awaiting_action_plan', JSON.stringify({ finalResponse: actionPreview.finalResponse, error: actionPreview.error, failedCall: actionPreview.failedCall, results: actionPreview.results }));
  assert.strictEqual(actionPreview.pendingActionPlan[0].tool, 'create_folder');
  assert.strictEqual(fs.existsSync(path.join(output, 'plan-preview-folder')), false, 'write operations must wait for action-plan review');
  const rejectedPlan = await confirmAgentActionPlan(actionPlanTask.id, false, actionPlanClient, false);
  assert.strictEqual(rejectedPlan.status, 'denied');
  assert.strictEqual(fs.existsSync(path.join(output, 'plan-preview-folder')), false);

  const orgSource = path.join(input, 'organize'); const orgTarget = path.join(output, 'organized');
  fs.mkdirSync(orgSource, { recursive: true });
  for (const name of ['paper.pdf', 'essay.docx', 'data.xlsx']) fs.writeFileSync(path.join(orgSource, name), `fixture ${name}`);
  const orgSourceRel = `${inputRel}/organize`, orgTargetRel = `${outputRel}/organized`;
  const organizationCalls = [
    { name: 'list_files', args: { path: orgSourceRel, recursive: true } },
    ...['PDF', 'DOCX', 'Excel'].map((folder) => ({ name: 'create_folder', args: { path: `${orgTargetRel}/${folder}` } })),
    { name: 'move_file', args: { source: `${orgSourceRel}/paper.pdf`, destination: `${orgTargetRel}/PDF/paper.pdf` } },
    { name: 'move_file', args: { source: `${orgSourceRel}/essay.docx`, destination: `${orgTargetRel}/DOCX/essay.docx` } },
    { name: 'move_file', args: { source: `${orgSourceRel}/data.xlsx`, destination: `${orgTargetRel}/Excel/data.xlsx` } }
  ];
  const organized = await startAndConfirm({ instruction: 'Organize document fixtures by type.', readPaths: [inputRel], writePaths: [outputRel], client: new MockClient([callResponse(organizationCalls), finalResponse('Three files were organized by type.')]) });
  assert.strictEqual(organized.status, 'completed');
  assert.ok(fs.existsSync(path.join(orgTarget, 'PDF', 'paper.pdf')) && fs.existsSync(path.join(orgTarget, 'DOCX', 'essay.docx')) && fs.existsSync(path.join(orgTarget, 'Excel', 'data.xlsx')), JSON.stringify({ timeline: organized.timeline, results: organized.results, finalResponse: organized.finalResponse }));
  assert.strictEqual(organized.toolCalls, 7, 'Queued write-batch calls must increment toolCalls.');
  assert.strictEqual(organized.results.length, 7, 'Queued write-batch calls must be recorded in task.results.');
  assert.ok(organized.generatedPaths.includes(`${orgTargetRel}/PDF/paper.pdf`) && organized.generatedPaths.includes(`${orgTargetRel}/DOCX/essay.docx`) && organized.generatedPaths.includes(`${orgTargetRel}/Excel/data.xlsx`), `Expected moved output paths in generatedPaths: ${JSON.stringify(organized.generatedPaths)}`);
  assert.ok(!organized.generatedPaths.some((item) => item.includes(orgSourceRel)), 'Source input paths must not appear in generatedPaths.');
  executeUndoActions(require('../src/storage').getRunSnapshot(organized.id).entries);
  assert.ok(fs.existsSync(path.join(orgSource, 'paper.pdf')) && fs.existsSync(path.join(orgSource, 'essay.docx')) && fs.existsSync(path.join(orgSource, 'data.xlsx')));

  const failedTask = await startAndConfirm({ instruction: 'Read a file that will be created for retry.', readPaths: [inputRel], writePaths: [outputRel], client: new MockClient([callResponse([{ name: 'read_file', args: { path: `${inputRel}/retry-later.txt` } }]), finalResponse('Tried the read.')]) });
  assert.strictEqual(failedTask.status, 'failed'); assert.ok(failedTask.failedCall);
  fs.writeFileSync(path.join(input, 'retry-later.txt'), 'now available');
  const retried = await retryAgentTask(failedTask.id, new MockClient([finalResponse('Recovered the read.') ]));
  assert.strictEqual(retried.status, 'completed', JSON.stringify({ error: retried.error, finalResponse: retried.finalResponse, failedCall: retried.failedCall, results: retried.results })); assert.strictEqual(retried.retryCount, 1);

  const slowClient = { model: 'slow-mock', assertConfigured() {}, async generate() { await new Promise((resolve) => setTimeout(resolve, 35)); return callResponse([{ name: 'create_folder', args: { path: `${outputRel}/paused-folder` } }]); } };
  const pausedTask = await startAndConfirm({ instruction: 'Pause before creating the folder.', readPaths: [inputRel], writePaths: [outputRel], client: slowClient, background: true });
  const pausedActive = await waitForActiveTask(pausedTask.id);
  assert.ok(['pending', 'planning', 'running'].includes(pausedActive.status), `Pause fixture did not reach an active state: ${pausedActive.status}`);
  pauseAgentTask(pausedTask.id);
  for (let attempt = 0; attempt < 200 && getTask(pausedTask.id).status !== 'paused'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.strictEqual(getTask(pausedTask.id).status, 'paused', JSON.stringify({ control: getTask(pausedTask.id).controlRequested, calls: getTask(pausedTask.id).pendingCalls, timeline: getTask(pausedTask.id).timeline })); assert.strictEqual(fs.existsSync(path.join(output, 'paused-folder')), false);
  let resumed = await resumeAgentTask(pausedTask.id, new MockClient([callResponse([{ name: 'create_folder', args: { path: `${outputRel}/paused-folder` } }]), finalResponse('Folder created after resume.') ]));
  if (resumed.status === 'awaiting_action_plan') resumed = await confirmAgentActionPlan(pausedTask.id, true, new MockClient([finalResponse('Folder created after resume.')]), false);
  assert.strictEqual(resumed.status, 'completed'); assert.strictEqual(fs.existsSync(path.join(output, 'paused-folder')), true);

  const cancelClient = { model: 'cancel-mock', assertConfigured() {}, async generate() { await new Promise((resolve) => setTimeout(resolve, 35)); return callResponse([{ name: 'create_folder', args: { path: `${outputRel}/cancelled-folder` } }]); } };
  const cancelledTask = await startAndConfirm({ instruction: 'Cancel before folder creation.', readPaths: [inputRel], writePaths: [outputRel], client: cancelClient, background: true });
  const cancelledActive = await waitForActiveTask(cancelledTask.id);
  assert.ok(['pending', 'planning', 'running'].includes(cancelledActive.status), `Cancel fixture did not reach an active state: ${cancelledActive.status}`);
  cancelAgentTask(cancelledTask.id);
  for (let attempt = 0; attempt < 200 && getTask(cancelledTask.id).status !== 'cancelled'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.strictEqual(getTask(cancelledTask.id).status, 'cancelled'); assert.strictEqual(fs.existsSync(path.join(output, 'cancelled-folder')), false);

  const workflow = { id: 'agent-verify-workflow', name: 'Agent Verify', description: 'Test workflow context.', whatItDoes: ['Inspect selected folder'], stepsTemplate: [{ key: 'scan', title: 'Scan', subtitle: 'Read selected files' }], permissions: { READ: ['./sandbox_demo/messy_inputs'], WRITE: ['./sandbox_demo/output_submission'] } };
  saveWorkflows([workflow, ...originalWorkflows.filter((item) => item.id !== workflow.id)]);
  saveInstalled([{ workflowId: workflow.id, approvedGrants: { READ: [...workflow.permissions.READ, 'workspace/agent_verify_target'], WRITE: [...workflow.permissions.WRITE, 'workspace/agent_verify_target'] } }, ...originalInstalled.filter((item) => item.workflowId !== workflow.id)]);
  const workflowPending = await startWorkflowAgentTask({ workflowId: workflow.id, targetPath: workspaceTarget, taskDescription: 'List the files in my selected target.', client: new MockClient([]) });
  let workflowTask = await confirmAgentContext(workflowPending.id, [], new MockClient([callResponse([{ name: 'list_files', args: { path: 'workspace/agent_verify_target', recursive: true } }]), finalResponse('The selected folder is empty.')]), false);
  if (workflowTask.status === 'awaiting_action_plan') workflowTask = await confirmAgentActionPlan(workflowPending.id, true, undefined, false);
  assert.strictEqual(workflowTask.status, 'completed', `Workflow execution should finish its verified mock plan: ${JSON.stringify({ status: workflowTask.status, error: workflowTask.error, result: workflowTask.result, results: workflowTask.results, timeline: workflowTask.timeline?.slice(-6) })}`);
  assert.strictEqual(workflowTask.workflowId, workflow.id);
  const initialPrompt = JSON.stringify(workflowTask.contents[0]);
  assert.ok(initialPrompt.includes(workflow.name) && initialPrompt.includes('selected target'), 'Gemini should receive workflow definition and target context.');
  class RevokingClient extends MockClient {
    constructor() { super([]); this.calls = 0; }
    async generate() {
      this.calls += 1;
      if (this.calls > 1) return finalResponse('Access was denied.');
      const current = getInstalled().find((item) => item.workflowId === workflow.id);
      saveInstalled(getInstalled().map((item) => item.workflowId === workflow.id ? { ...item, approvedGrants: { ...item.approvedGrants, actionPermissions: { ...item.approvedGrants.actionPermissions, read: false } } } : item));
      return callResponse([{ name: 'list_files', args: { path: 'workspace/agent_verify_target', recursive: true } }]);
    }
  }
  const revocationPending = await startWorkflowAgentTask({ workflowId: workflow.id, targetPath: workspaceTarget, taskDescription: 'List files after permission review.', client: new MockClient([]) });
  const revocationResult = await confirmAgentContext(revocationPending.id, [], new RevokingClient([]), false);
  assert.strictEqual(revocationResult.status, 'failed');
  assert.ok(revocationResult.results.some((item) => item.result?.success === false && (item.result?.error?.code === 'PERMISSION_DENIED' || item.result?.error?.code === 'BLOCKED_ACTION_PERMISSION')), `Permission revocation must block subsequent calls in an active execution: ${JSON.stringify({ status: revocationResult.status, results: revocationResult.results, timeline: revocationResult.timeline.slice(-5) })}`);
  saveInstalled(originalInstalled);

  fs.writeFileSync(path.join(output, 'existing.md'), 'old');
  const approvalClient = new MockClient([callResponse([{ name: 'generate_report', args: { path: `${outputRel}/existing.md`, content: '# New report' } }])]);
  const pending = await startAndConfirm({ instruction: 'Write a report.', readPaths: [inputRel], writePaths: [outputRel], client: approvalClient, autoApprove: false });
  assert.strictEqual(pending.status, 'waiting_approval');
  assert.strictEqual(fs.readFileSync(path.join(output, 'existing.md'), 'utf8'), 'old');
  const approved = await approveAgentTask(pending.id, new MockClient([finalResponse('Report written and verified.')]));
  assert.strictEqual(approved.status, 'completed');
  assert.strictEqual(approved.toolCalls, 1, 'Approved write operation must increment toolCalls.');
  assert.deepStrictEqual(approved.generatedPaths, [`${outputRel}/existing.md`]);
  assert.strictEqual(fs.readFileSync(path.join(output, 'existing.md'), 'utf8'), '# New report');
  await assert.rejects(() => approveAgentTask(pending.id, new MockClient([])), (error) => error.statusCode === 409);

  fs.writeFileSync(path.join(output, 'denied.md'), 'keep');
  const deniedPending = await startAndConfirm({ instruction: 'Replace the report.', readPaths: [inputRel], writePaths: [outputRel], client: new MockClient([callResponse([{ name: 'generate_report', args: { path: `${outputRel}/denied.md`, content: 'replace' } }])]), autoApprove: false });
  const denied = denyAgentTask(deniedPending.id);
  assert.strictEqual(denied.status, 'denied');
  assert.strictEqual(denied.toolCalls, 0, 'Denied operation must not increment toolCalls.');
  assert.deepStrictEqual(denied.generatedPaths, [], 'Denied operation must not record generatedPaths.');
  assert.strictEqual(fs.readFileSync(path.join(output, 'denied.md'), 'utf8'), 'keep');
  fs.writeFileSync(path.join(output, 'changed-after-review.md'), 'original');
  const changedPending = await startAndConfirm({ instruction: 'Replace this file.', readPaths: [inputRel], writePaths: [outputRel], client: new MockClient([callResponse([{ name: 'generate_report', args: { path: `${outputRel}/changed-after-review.md`, content: 'approved content' } }])]), autoApprove: false });
  assert.strictEqual(changedPending.status, 'waiting_approval');
  fs.writeFileSync(path.join(output, 'changed-after-review.md'), 'user edit after review');
  await assert.rejects(() => approveAgentTask(changedPending.id, new MockClient([])), (error) => error.statusCode === 409);
  assert.strictEqual(fs.readFileSync(path.join(output, 'changed-after-review.md'), 'utf8'), 'user edit after review');
  const undoTask = { id: 'agent-undo-conflict', snapshotEntries: [{ action: 'WRITE', beforePath: null, afterPath: path.join(output, 'undo-conflict.txt'), existedBefore: false, afterContentBase64: Buffer.from('agent output').toString('base64') }] };
  fs.writeFileSync(path.join(output, 'undo-conflict.txt'), 'user edit');
  assert.ok(executeUndoActions(undoTask.snapshotEntries).some((line) => /skip|changed|conflict/i.test(line)));
  assert.strictEqual(fs.readFileSync(path.join(output, 'undo-conflict.txt'), 'utf8'), 'user edit', 'Undo must preserve user changes made after the agent operation.');
  const rolledBack = executeUndoActions(require('../src/storage').getRunSnapshot(approved.id).entries);
  assert.ok(rolledBack.some((line) => line.includes('existing.md')));
  assert.strictEqual(fs.readFileSync(path.join(output, 'existing.md'), 'utf8'), 'old');
  for (const item of [completed, actionPlanTask, organized, workflowTask, revocationPending, pending, deniedPending, changedPending, failedTask, retried, pausedTask, cancelledTask]) fs.rmSync(getRunSnapshotPath(item.id), { force: true });
  saveAgentTasks(originalTasks);
  saveWorkflows(originalWorkflows);
  saveInstalled(originalInstalled);
  assert.throws(() => new GeminiClient({ apiKey: '', model: 'test' }).assertConfigured(), /GEMINI_API_KEY/);
  assert.strictEqual(TOOL_DECLARATIONS.length, 17);
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(path.join(input, 'retry-later.txt'), { force: true });
  fs.rmSync(path.join(output, 'paused-folder'), { recursive: true, force: true });
  fs.rmSync(path.join(output, 'changed-after-review.md'), { force: true }); fs.rmSync(path.join(output, 'undo-conflict.txt'), { force: true });
  fs.rmSync(path.join(WORKSPACE_ROOT, '.flowpack-trash', 'agent-trash-test'), { recursive: true, force: true });
  fs.rmSync(workspaceTarget, { recursive: true, force: true });
  console.log('Agent mocked verification passed: SDK request shape, tools, validation, sandbox, multi-call results, approval and denial.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
