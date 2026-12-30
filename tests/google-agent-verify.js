'use strict';

const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { TOOL_DECLARATIONS, TOOL_NAMES } = require('../src/agentSchemas');
const { createAgentTools, validateInput } = require('../src/agentTools');
const { createRegistry, startAgentTask, startWorkflowAgentTask, confirmAgentContext, confirmAgentActionPlan, approveAgentTask } = require('../src/agent');
const { createOptionalSupabaseMiddleware } = require('../src/persistence/authMiddleware');
const { classifyOperation } = require('../src/riskPolicy');
const { getTask, publicTask } = require('../src/agentMemory');
const { getAgentTasks, saveAgentTasks, getWorkflows, getInstalled } = require('../src/storage');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const { GoogleDriveService } = require('../src/integrations/google/googleDriveService');
const { saveCredentials } = require('../src/integrations/google/googleTokenStore');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const VALID_HEX_KEY = crypto.randomBytes(32).toString('hex');
const VALID_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

function makeValidEnv() {
  return {
    GOOGLE_INTEGRATIONS_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: '1234567890-agent-test.apps.googleusercontent.com',
    GOOGLE_OAUTH_CLIENT_SECRET: 'agent-test-client-secret-not-real',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3456/api/integrations/google/callback',
    GOOGLE_OAUTH_STATE_SIGNING_KEY: VALID_SIGNING_KEY,
    CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: VALID_HEX_KEY,
    INTEGRATION_FRONTEND_URL: 'http://localhost:3456'
  };
}

function projectColumns(row, selectClause) {
  if (!row || !selectClause) return row;
  const cols = selectClause.split(',').map((c) => c.trim()).filter(Boolean);
  const out = {};
  for (const col of cols) {
    if (Object.prototype.hasOwnProperty.call(row, col)) out[col] = row[col];
  }
  return out;
}

class FakeServiceQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.mode = 'select';
    this.payload = null;
    this.selectClause = null;
    this.returnMode = 'many';
  }
  select(cols) { this.selectClause = cols; return this; }
  upsert(row, opts = {}) { this.mode = 'upsert'; this.payload = row; this.onConflict = opts.onConflict || 'user_id'; return this; }
  eq(col, val) { this.filters.push((r) => r[col] === val); return this; }
  single() { this.returnMode = 'single'; return this; }
  maybeSingle() { this.returnMode = 'maybeSingle'; return this; }
  then(resolve, reject) { return Promise.resolve().then(() => this.execute()).then(resolve, reject); }
  execute() {
    const rows = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    const matches = (row) => this.filters.every((fn) => fn(row));
    let data = [];
    if (this.mode === 'upsert') {
      const now = new Date().toISOString();
      const idx = rows.findIndex((r) => r[this.onConflict] === this.payload[this.onConflict]);
      const saved = idx >= 0
        ? (rows[idx] = { ...rows[idx], ...this.payload, updated_at: now })
        : (rows.push({ created_at: now, updated_at: now, ...this.payload }), rows[rows.length - 1]);
      data = [projectColumns(saved, this.selectClause)];
    } else {
      data = rows.filter(matches).map((r) => projectColumns(r, this.selectClause));
    }
    if (this.returnMode === 'single') return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116' } };
    if (this.returnMode === 'maybeSingle') return { data: data[0] || null, error: null };
    return { data, error: null };
  }
}

class FakeServiceClient {
  constructor() { this.tables = {}; }
  from(table) { return new FakeServiceQuery(this, table); }
}

class MockAgentClient {
  constructor(responses, driveServiceFactory = null) {
    this.responses = responses;
    this.model = 'mock-drive-agent';
    this.providerLabel = 'Mock Agent';
    this.driveServiceFactory = driveServiceFactory;
    this.sent = [];
  }
  assertConfigured() {}
  async generate(contents, tools) {
    this.sent.push({ contents: JSON.parse(JSON.stringify(contents)), tools });
    assert.deepStrictEqual(tools.map((t) => t.name), TOOL_DECLARATIONS.map((t) => t.name));
    return this.responses.shift();
  }
}

const callResponse = (calls) => ({
  content: { role: 'model', parts: calls.map((call) => ({ functionCall: call })) },
  functionCalls: calls,
  text: ''
});
const finalResponse = (text) => ({
  content: { role: 'model', parts: [{ text }] },
  functionCalls: [],
  text
});

async function main() {
  const originalTasks = getAgentTasks();
  const base = path.join(SANDBOX_ROOT, 'google_agent_test');
  const inputRel = 'google_agent_test/input';
  const outputRel = 'google_agent_test/output';
  const inputDir = path.join(base, 'input');
  const outputDir = path.join(base, 'output');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(inputDir, 'local.txt'), 'existing local file');

  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  await saveCredentials(USER_A, {
    access_token: 'ya29.secret-agent-access-token',
    refresh_token: '1//0g-secret-agent-refresh-token',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    expiry_date: Date.now() + 600_000
  }, { google_email: 'agent-user@example.com' }, { serviceClient, env });

  let mockFetchImpl = null;
  const maxDownloadBytes = 256;
  const driveFactory = (userId) => new GoogleDriveService({
    userId,
    serviceClient,
    env,
    maxDownloadBytes,
    fetchImpl: (...args) => mockFetchImpl(...args)
  });

  try {
    // 1. All three tools are registered in schemas & ToolRegistry.
    for (const toolName of ['drive_list_files', 'drive_search_files', 'drive_download_file']) {
      assert.ok(TOOL_NAMES.has(toolName), `${toolName} must be in TOOL_NAMES`);
    }
    const baseTask = {
      id: 'agent-drive-unit',
      authUserId: USER_A,
      grants: { READ: [inputRel], WRITE: [outputRel], ALLOWED_DELETE_PREFIXES: [], requireApprovalForOverwrite: true },
      snapshotEntries: [],
      driveServiceFactory: driveFactory
    };
    const tools = createAgentTools(baseTask);
    const registry = createRegistry(tools);
    for (const toolName of ['drive_list_files', 'drive_search_files', 'drive_download_file']) {
      assert.ok(registry.get(toolName), `${toolName} must be registered in ToolRegistry`);
    }

    // 2. Valid and invalid tool arguments + path traversal rejection.
    assert.deepStrictEqual(validateInput('drive_list_files', { pageSize: 10 }), { pageSize: 10 });
    assert.throws(() => validateInput('drive_list_files', { pageSize: 999 }), /Invalid drive_list_files/);
    assert.throws(() => validateInput('drive_list_files', { userId: USER_B }), /Invalid drive_list_files/);
    assert.throws(() => validateInput('drive_search_files', { extraField: 'nope' }), /Invalid drive_search_files/);
    assert.throws(() => validateInput('drive_download_file', { fileId: '../bad', destination: `${outputRel}/a.pdf` }), /Invalid drive_download_file/);
    assert.throws(() => validateInput('drive_download_file', { fileId: 'file_1', destination: '../outside.pdf' }), /sandbox relative/);
    assert.throws(() => validateInput('drive_download_file', { fileId: 'file_1', destination: 'C:\\Windows\\system.ini' }), /sandbox relative/);

    // Risk classification checks.
    assert.strictEqual(classifyOperation('drive_list_files', {}).risk, 'low');
    assert.strictEqual(classifyOperation('drive_list_files', {}).requiresApproval, false);
    assert.strictEqual(classifyOperation('drive_search_files', { q: 'report' }).risk, 'low');
    assert.strictEqual(classifyOperation('drive_download_file', { fileId: 'f1', destination: `${outputRel}/new.pdf` }).risk, 'medium');

    // 3. Listing and searching with mocked Drive responses.
    mockFetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/drive/v3/files' && !parsed.searchParams.get('q').includes('name contains')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            nextPageToken: 'next-1',
            files: [{ id: 'drive_f1', name: 'syllabus.pdf', mimeType: 'application/pdf', size: '16' }]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          files: [{ id: 'drive_f2', name: 'notes.txt', mimeType: 'text/plain', size: '11' }]
        })
      };
    };
    const listed = await tools.drive_list_files({ pageSize: 5 });
    assert.strictEqual(listed.files[0].id, 'drive_f1');
    assert.strictEqual(listed.nextPageToken, 'next-1');
    assert.ok(!JSON.stringify(listed).includes('ya29.secret-agent-access-token'));

    const searched = await tools.drive_search_files({ q: 'notes' });
    assert.strictEqual(searched.files[0].id, 'drive_f2');

    // 4. Unauthorized / unauthenticated user rejection (missing authUserId or disconnected user).
    const unauthTools = createAgentTools({ ...baseTask, authUserId: null });
    await assert.rejects(() => unauthTools.drive_list_files({}), (err) => err.code === 'AUTH_REQUIRED');

    const userBTools = createAgentTools({ ...baseTask, authUserId: USER_B });
    await assert.rejects(() => userBTools.drive_list_files({}), (err) => err.code === 'GOOGLE_NOT_CONNECTED');

    // 5. Oversized download rejection.
    mockFetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'big_f', name: 'big.bin', mimeType: 'application/octet-stream', size: '9999' })
    });
    await assert.rejects(
      () => tools.drive_download_file({ fileId: 'big_f', destination: `${outputRel}/big.bin` }),
      (err) => err.code === 'DRIVE_FILE_TOO_LARGE'
    );
    assert.strictEqual(fs.existsSync(path.join(outputDir, 'big.bin')), false);

    // 6. Existing agent tools remain functional.
    assert.strictEqual((await tools.read_text_file({ path: `${inputRel}/local.txt` })).text, 'existing local file');

    // 7. End-to-end agent loop:
    //    - List Drive files -> download into approved workspace (action plan confirmation)
    //    - Attempt overwrite of existing file -> exact-action approval enforcement -> approve -> verified write
    //    - Ensure no credential leakage in task/timeline/results.
    const sampleBytes = Buffer.from('Drive PDF Payload v1');
    const updatedBytes = Buffer.from('Drive PDF Payload v2');
    let downloadCount = 0;
    mockFetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/drive/v3/files?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ files: [{ id: 'drive_f1', name: 'syllabus.pdf', mimeType: 'application/pdf', size: String(sampleBytes.length) }] })
        };
      }
      if (u.includes('alt=media')) {
        downloadCount += 1;
        const buf = downloadCount === 1 ? sampleBytes : updatedBytes;
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(buf.length) },
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'drive_f1', name: 'syllabus.pdf', mimeType: 'application/pdf', size: String(sampleBytes.length) })
      };
    };

    const client = new MockAgentClient([
      callResponse([{ name: 'drive_list_files', args: { pageSize: 5 } }]),
      callResponse([{ name: 'drive_download_file', args: { fileId: 'drive_f1', destination: `${outputRel}/syllabus.pdf` } }]),
      callResponse([{ name: 'drive_download_file', args: { fileId: 'drive_f1', destination: `${outputRel}/syllabus.pdf` } }]),
      finalResponse('Downloaded syllabus.pdf twice (with overwrite approval).')
    ], driveFactory);

    const created = await startAgentTask({
      instruction: 'List Drive files and download syllabus.pdf to output.',
      readPaths: [inputRel],
      writePaths: [outputRel],
      authUserId: USER_A,
      client
    });
    const task = getTask(created.id);

    // Confirm context -> runs drive_list_files -> pauses at awaiting_action_plan for first drive_download_file.
    const afterCtx = await confirmAgentContext(task.id, [], client, false);
    assert.strictEqual(afterCtx.status, 'awaiting_action_plan');
    assert.strictEqual(afterCtx.pendingActionPlan[0].tool, 'drive_download_file');

    // Confirm first download -> succeeds and creates file -> next turn proposes overwrite -> pauses at awaiting_action_plan.
    const afterFirstDl = await confirmAgentActionPlan(task.id, true, client, false);
    assert.strictEqual(fs.readFileSync(path.join(outputDir, 'syllabus.pdf')).toString(), 'Drive PDF Payload v1');
    assert.strictEqual(afterFirstDl.status, 'awaiting_action_plan');
    assert.strictEqual(afterFirstDl.pendingActionPlan[0].risk, 'high', 'Existing destination overwrite must be classified high risk.');

    // Confirm write batch -> pauses at waiting_approval for exact-action overwrite approval!
    const waitingApproval = await confirmAgentActionPlan(task.id, true, client, false);
    assert.strictEqual(waitingApproval.status, 'waiting_approval');
    assert.strictEqual(waitingApproval.pendingApproval.tool, 'drive_download_file');
    assert.strictEqual(fs.readFileSync(path.join(outputDir, 'syllabus.pdf')).toString(), 'Drive PDF Payload v1');

    // Approve overwrite -> executes and completes.
    const completed = await approveAgentTask(task.id, client, false);
    assert.strictEqual(completed.status, 'completed');
    assert.strictEqual(fs.readFileSync(path.join(outputDir, 'syllabus.pdf')).toString(), 'Drive PDF Payload v2');

    // Ensure zero credential/token leakage in persisted task, timeline, or model messages.
    const serializedTask = JSON.stringify(completed);
    assert.ok(!serializedTask.includes('ya29.secret-agent-access-token'));
    assert.ok(!serializedTask.includes('1//0g-secret-agent-refresh-token'));
    assert.ok(!serializedTask.includes(VALID_HEX_KEY));

    // 8. HTTP Supabase auth wiring for /api/agent/start and /api/workflows/:id/agent-run:
    const tokenUsers = new Map([['valid-token-a', USER_A], ['valid-token-b', USER_B]]);
    const optionalAuth = createOptionalSupabaseMiddleware({
      verifier: {
        auth: {
          async getUser(tok) {
            const uid = tokenUsers.get(tok);
            return uid ? { data: { user: { id: uid } }, error: null } : { data: { user: null }, error: { message: 'Invalid JWT' } };
          }
        }
      },
      createUserScopedClient: (tok) => ({ token: tok, from() {} })
    });

    const wfId = getInstalled()[0]?.workflowId || getWorkflows()[0]?.id;
    const app = express();
    app.use(express.json());
    app.post('/api/agent/start', optionalAuth, async (req, res) => {
      if (req.body?.authUserId !== undefined || req.body?.userId !== undefined) {
        return res.status(400).json({ ok: false, error: 'Client-supplied authUserId or userId is not allowed.' });
      }
      try {
        const t = await startAgentTask({
          instruction: req.body?.instruction,
          readPaths: req.body?.readPaths,
          writePaths: req.body?.writePaths,
          authUserId: req.authUserId || null,
          client: new MockAgentClient([finalResponse('done')]),
          background: false
        });
        return res.status(202).json({ ok: true, task: publicTask(t) });
      } catch (err) {
        return res.status(err.statusCode || 502).json({ ok: false, error: err.message });
      }
    });
    app.post('/api/workflows/:id/agent-run', optionalAuth, async (req, res) => {
      if (req.body?.authUserId !== undefined || req.body?.userId !== undefined) {
        return res.status(400).json({ ok: false, error: 'Client-supplied authUserId or userId is not allowed.' });
      }
      try {
        const t = await startWorkflowAgentTask({
          workflowId: req.params.id,
          targetPath: req.body?.targetPath,
          taskDescription: req.body?.taskDescription,
          authUserId: req.authUserId || null,
          client: new MockAgentClient([finalResponse('done')]),
          background: false
        });
        return res.status(202).json({ ok: true, task: publicTask(t) });
      } catch (err) {
        return res.status(err.statusCode || 502).json({ ok: false, error: err.message });
      }
    });
    app.post('/api/agent/:taskId/approve', optionalAuth, async (req, res) => {
      const existing = getTask(req.params.taskId);
      if (existing?.authUserId) {
        if (!req.authUserId) return res.status(401).json({ ok: false, error: 'Authentication required.' });
        if (req.authUserId !== existing.authUserId) return res.status(403).json({ ok: false, error: 'Forbidden.' });
      }
      return res.status(202).json({ ok: true });
    });

    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      const postJson = (urlPath, body, token = null) => fetch(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(body)
      });

      const badTok = await postJson('/api/agent/start', { instruction: 'Check files', readPaths: [inputRel], writePaths: [outputRel] }, 'bad-jwt');
      assert.strictEqual(badTok.status, 401);

      const spoofed = await postJson('/api/agent/start', { instruction: 'Check files', authUserId: USER_B }, 'valid-token-a');
      assert.strictEqual(spoofed.status, 400);

      const okStart = await postJson('/api/agent/start', { instruction: 'List files', readPaths: [inputRel], writePaths: [outputRel] }, 'valid-token-a');
      assert.strictEqual(okStart.status, 202);
      const startedTaskId = (await okStart.json()).task.id;
      assert.strictEqual(getTask(startedTaskId).authUserId, USER_A);

      const localStart = await postJson('/api/agent/start', { instruction: 'List local files', readPaths: [inputRel], writePaths: [outputRel] });
      assert.strictEqual(localStart.status, 202);
      assert.strictEqual(getTask((await localStart.json()).task.id).authUserId, null);

      assert.strictEqual((await postJson(`/api/agent/${startedTaskId}/approve`, {})).status, 401);
      assert.strictEqual((await postJson(`/api/agent/${startedTaskId}/approve`, {}, 'valid-token-b')).status, 403);

      if (wfId && getWorkflows().some((w) => w.id === wfId)) {
        const installed = getInstalled().find((i) => i.workflowId === wfId);
        const wfTarget = installed?.approvedGrants?.READ?.[0];
        if (wfTarget) {
          const wfRes = await postJson(`/api/workflows/${encodeURIComponent(wfId)}/agent-run`, { targetPath: wfTarget, taskDescription: 'Inspect workflow files' }, 'valid-token-a');
          assert.strictEqual(wfRes.status, 202);
          assert.strictEqual(getTask((await wfRes.json()).task.id).authUserId, USER_A);
        }
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('Google Drive AI agent integration verification passed.');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    saveAgentTasks(originalTasks);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
