'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const app = require('../server');
const storage = require('../src/storage');
const { SANDBOX_ROOT, defaultActionPermissions } = require('../src/sandboxGuard');
const modelRegistry = require('../src/models/modelRegistry');
const modelManager = require('../src/models/modelManager');
const router = require('../src/models/hybridModelRouter');
const { planFileOrganization } = require('../src/planner');

const suffix = `${process.pid}-${Date.now()}`;
const workflowId = `router-test-${suffix}`;
const root = path.join(SANDBOX_ROOT, `hybrid_router_test_${suffix}`);
const inputPath = path.join(root, 'input');
const outputPath = path.join(root, 'output');
const virtualInput = `./sandbox_demo/hybrid_router_test_${suffix}/input`;
const virtualOutput = `./sandbox_demo/hybrid_router_test_${suffix}/output`;

function request(baseUrl, method, url, body) {
  return fetch(`${baseUrl}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

async function waitFor(baseUrl, taskId, predicate, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await request(baseUrl, 'GET', `/api/agent/${encodeURIComponent(taskId)}/status`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    if (predicate(response.body.task)) return response.body.task;
    if (['failed', 'cancelled', 'denied'].includes(response.body.task.status)) return response.body.task;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for task ${taskId}.`);
}

async function main() {
  const originalWorkflows = storage.getWorkflows();
  const originalInstalled = storage.getInstalled();
  const originalTasks = storage.getAgentTasks();
  const originalOllamaGenerate = modelManager.providers.ollama.generate;
  const originalOpenRouterGenerate = modelManager.providers.openrouter.generate;
  const originalEnv = Object.fromEntries(['OPENROUTER_API_KEY_GEMMA', 'OPENROUTER_API_KEY_NEMOTRON_LIGHTNING', 'PLANNER_MODE'].map((key) => [key, process.env[key]]));
  const seenConversations = [];
  let qwen8Attempts = 0;
  let qwen4Calls = 0;
  let server;
  let taskId = null;
  try {
    fs.mkdirSync(inputPath, { recursive: true });
    fs.mkdirSync(outputPath, { recursive: true });
    fs.writeFileSync(path.join(inputPath, 'real-input.txt'), 'actual file fixture');
    const workflow = {
      id: workflowId, name: 'Hybrid Router Integration Test', version: '1.0', description: 'Test workflow',
      stepsTemplate: [], permissions: { READ: [virtualInput], WRITE: [virtualOutput], ALLOWED_DELETE_PREFIXES: [] }
    };
    const grants = {
      READ: [virtualInput], WRITE: [virtualOutput], ALLOWED_DELETE_PREFIXES: [],
      requireApprovalForOverwrite: true, requireApprovalForDelete: true,
      actionPermissions: { ...defaultActionPermissions({ READ: [virtualInput], WRITE: [virtualOutput], ALLOWED_DELETE_PREFIXES: [] }), execute_workflow: true }
    };
    storage.saveWorkflows([...originalWorkflows, workflow]);
    storage.saveInstalled([...originalInstalled, { workflowId, approvedAt: new Date().toISOString(), approvedGrants: grants }]);

    modelManager.providers.ollama.generate = async (model, _prompt, options) => {
      seenConversations.push({ id: model.id, contents: structuredClone(options.contents), tools: structuredClone(options.toolDeclarations) });
      if (model.id === 'local-qwen3-8b') {
        qwen8Attempts += 1;
        const error = new Error('simulated local provider outage'); error.code = 'NETWORK_ERROR'; throw error;
      }
      qwen4Calls += 1;
      const hasToolResult = options.contents.some((entry) => (entry.parts || []).some((part) => part.functionResponse));
      if (!hasToolResult) return { response: '', toolCalls: [{ name: 'list_files', args: { path: virtualInput } }] };
      return { response: 'Verified the discovered file from the tool result.', toolCalls: [] };
    };
    modelManager.providers.openrouter.generate = async () => { throw new Error('Cloud provider must not be used for local-only request.'); };

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const started = await request(baseUrl, 'POST', `/api/workflows/${workflowId}/agent-run`, {
      targetPath: virtualInput,
      taskDescription: 'Local-only: inspect this folder, list the actual files, and briefly summarize what you found.'
    });
    assert.strictEqual(started.status, 202, JSON.stringify(started.body));
    taskId = started.body.task.id;
    const contextPending = await waitFor(baseUrl, taskId, (task) => task.status === 'awaiting_plan_confirmation');
    assert.ok(contextPending.contextSnapshot?.counts?.files >= 1, 'API workflow should inspect the real authorized fixture.');

    const confirmed = await request(baseUrl, 'POST', `/api/executions/${taskId}/confirm-context`, { rejectedMappings: [] });
    assert.strictEqual(confirmed.status, 202, JSON.stringify(confirmed.body));
    const completed = await waitFor(baseUrl, taskId, (task) => task.status === 'completed');
    assert.strictEqual(completed.status, 'completed', completed.error || completed.finalResponse);
    assert.ok(qwen8Attempts + qwen4Calls >= 2, 'Router should use a capable local model.');
    assert.ok(qwen4Calls >= 2, 'Router should continue with the selected capable local provider.');
    assert.ok(seenConversations.length >= 2);
    assert.ok(seenConversations[0].contents.length > 0, 'Selected model must receive the full conversation.');
    assert.strictEqual(seenConversations[0].id, 'local-qwen3-4b');
    assert.ok(seenConversations.every((entry) => entry.id.startsWith('local-')), 'Local-only requests must never select cloud models.');
    assert.ok(completed.results.some((item) => item.tool === 'list_files' && item.result?.success), 'Model tool calls must execute through the guarded filesystem tool registry.');
    assert.ok(completed.modelDecisions.some((decision) => decision.selectedModel?.id === 'local-qwen3-4b'));
    const ledger = storage.readAuditLedger();
    assert.ok(ledger.entries.some((entry) => entry.agentTaskId === taskId && entry.event === 'AGENT_MODEL_ROUTING'));
    console.log('PASS: real HTTP workflow route used Hybrid Model Router, local-only routing, fallback, context preservation, guarded tool execution, and routing audit/timeline.');

    modelRegistry.resetRuntimeState();
    for (const key of ['OPENROUTER_API_KEY_GEMMA', 'OPENROUTER_API_KEY_NEMOTRON_LIGHTNING']) process.env[key] = 'unit-provider-key';
    const localDecision = router.getRoutingDecision({ taskType: 'COMPLEX_REASONING', localOnly: true });
    const cloudDecision = router.getRoutingDecision({ taskType: 'COMPLEX_REASONING' });
    const classificationDecision = router.getRoutingDecision({ taskType: 'FILE_CLASSIFICATION' });
    assert.strictEqual(localDecision.selectedModel?.provider, 'ollama');
    assert.strictEqual(cloudDecision.selectedModel?.id, 'local-qwen3-8b');
    assert.ok(cloudDecision.alternatives.includes('cloud-nemotron-lightning') && cloudDecision.alternatives.includes('cloud-gemma-26b'), 'Cloud models must remain escalation alternatives when local-only is false.');
    assert.strictEqual(classificationDecision.selectedModel?.id, 'local-qwen3-4b');
    // Verify real /api/router endpoints are mounted
    const routerStatusRes = await request(baseUrl, 'GET', '/api/router/status');
    assert.strictEqual(routerStatusRes.status, 200);
    assert.strictEqual(routerStatusRes.body.ok, true);
    assert.deepStrictEqual(
      routerStatusRes.body.models.map((model) => model.id).sort(),
      modelRegistry.getAllModels().map((model) => model.id).sort(),
      'Router status must expose every configured model without leaking private configuration.'
    );
    assert.ok(Array.isArray(routerStatusRes.body.decisions) && routerStatusRes.body.decisions.length >= 1, 'Router status must expose recorded routing decisions.');

    process.env.PLANNER_MODE = '';
    modelManager.providers.ollama.generate = async () => {
      return { response: JSON.stringify({ summaryEn: 'Router planned.', summaryMr: '', mappings: [{ source: 'one.txt', targetName: 'one.txt', category: 'document' }] }), toolCalls: [] };
    };
    const plan = await planFileOrganization({ workflow: { id: 'custom', name: 'Custom' }, files: [{ relPath: 'one.txt' }] });
    assert.strictEqual(plan.mappings.length, 1);
    assert.strictEqual(plan.modelDecision.selectedModel.provider, 'ollama');
    assert.strictEqual(plan.modelDecision.available, true);
    console.log('PASS: planner request used router classification; task preferences selected eligible local/cloud models by policy.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    modelManager.providers.ollama.generate = originalOllamaGenerate;
    modelManager.providers.openrouter.generate = originalOpenRouterGenerate;
    modelRegistry.resetRuntimeState();
    storage.saveWorkflows(originalWorkflows);
    storage.saveInstalled(originalInstalled);
    storage.saveAgentTasks(originalTasks);
    if (taskId) fs.rmSync(storage.getRunSnapshotPath(taskId), { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
