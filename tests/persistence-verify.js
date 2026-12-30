const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSupabaseClient, checkSupabaseConnection, resetClientCacheForTests } = require('../src/supabaseClient');
const common = require('../src/persistence/common');
const repositories = require('../src/persistence');
const storage = require('../src/storage');

const userA = '11111111-1111-4111-8111-111111111111';
const userB = '22222222-2222-4222-8222-222222222222';

class FakeQuery {
  constructor(client, table) { this.client = client; this.table = table; this.filters = []; this.mode = 'select'; this.payload = null; this.returnMode = 'many'; }
  select() { this.returnSelected = true; return this; }
  insert(value) { this.mode = 'insert'; this.payload = value; return this; }
  update(value) { this.mode = 'update'; this.payload = value; return this; }
  delete() { this.mode = 'delete'; return this; }
  eq(column, value) { this.filters.push([column, value]); return this; }
  order() { return this; }
  range(start, end) { this.start = start; this.end = end; return this; }
  limit(value) { this.max = value; return this; }
  single() { this.returnMode = 'single'; return this; }
  maybeSingle() { this.returnMode = 'maybeSingle'; return this; }
  then(resolve, reject) { return Promise.resolve().then(() => this.execute()).then(resolve, reject); }
  execute() {
    const rows = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    const matches = (row) => this.filters.every(([key, value]) => row[key] === value) && this.client.ownsChild(this.table, row);
    let data;
    if (this.mode === 'insert') {
      const values = Array.isArray(this.payload) ? this.payload : [this.payload];
      data = values.map((row) => ({ id: row.id || crypto.randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...row }));
      if (this.table === 'execution_steps' && data.some((next) => rows.some((row) => row.execution_id === next.execution_id && row.step_number === next.step_number))) return { data: null, error: { code: '23505' } };
      rows.push(...data);
    } else if (this.mode === 'update') {
      data = rows.filter(matches).map((row) => Object.assign(row, this.payload));
    } else if (this.mode === 'delete') {
      data = rows.filter(matches); this.client.tables[this.table] = rows.filter((row) => !matches(row));
    } else {
      data = rows.filter(matches);
    }
    if (this.start !== undefined) data = data.slice(this.start, this.end + 1);
    if (this.max !== undefined) data = data.slice(0, this.max);
    if (this.returnMode === 'single') return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116' } };
    if (this.returnMode === 'maybeSingle') return { data: data[0] || null, error: null };
    return { data, error: null, count: data.length };
  }
}
class FakeClient {
  constructor(userId) { this.userId = userId; this.tables = {}; }
  from(table) { return new FakeQuery(this, table); }
  ownsChild(table, row) {
    if (!['execution_steps', 'execution_events', 'execution_snapshots'].includes(table)) return true;
    const execution = (this.tables.executions || []).find((item) => item.id === row.execution_id);
    return Boolean(execution && execution.user_id === this.userId);
  }
}

async function main() {
  const factoryCalls = [];
  const made = createSupabaseClient('service', { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'unit-test-service-placeholder' }, { createClient: (...args) => { factoryCalls.push(args); return { marker: true }; } });
  assert.strictEqual(made.marker, true);
  assert.strictEqual(factoryCalls.length, 1);
  assert.throws(() => createSupabaseClient('anon', { SUPABASE_URL: 'https://example.supabase.co' }), (error) => error.code === 'SUPABASE_CONFIG_MISSING' && error.message.includes('SUPABASE_ANON_KEY'));
  const healthy = await checkSupabaseConnection({ from: () => ({ select() { return this; }, limit: async () => ({ error: null }) }) });
  assert.deepStrictEqual(healthy, { configured: true, connected: true, schemaReady: true });
  const noSchema = await checkSupabaseConnection({ from: () => ({ select() { return this; }, limit: async () => ({ error: { code: 'PGRST205' } }) }) });
  assert.strictEqual(noSchema.connected, true); assert.strictEqual(noSchema.schemaReady, false);
  const unreachable = await checkSupabaseConnection({ from: () => ({ select() { return this; }, limit: async () => ({ error: { message: 'fetch failed: ECONNREFUSED' } }) }) });
  assert.strictEqual(unreachable.errorCode, 'SUPABASE_UNREACHABLE');
  const oldUrl = process.env.SUPABASE_URL, oldAnon = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL; delete process.env.SUPABASE_ANON_KEY; resetClientCacheForTests();
  const missing = await checkSupabaseConnection();
  assert.strictEqual(missing.configured, false); assert.deepStrictEqual(missing.missing.sort(), ['SUPABASE_ANON_KEY', 'SUPABASE_URL']);
  if (oldUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = oldUrl;
  if (oldAnon === undefined) delete process.env.SUPABASE_ANON_KEY; else process.env.SUPABASE_ANON_KEY = oldAnon;

  const clientA = new FakeClient(userA), clientB = new FakeClient(userB);
  const workflow = await repositories.workflows.createWorkflow(clientA, userA, { name: 'My Flow', description: 'Local workflow definition', workflow_definition: { name: 'My Flow', permissions: { READ: ['workspace/assignments'] } } });
  assert.strictEqual(workflow.user_id, userA);
  assert.strictEqual((await repositories.workflows.listWorkflows(clientA, userA)).length, 1);
  assert.strictEqual((await repositories.workflows.listWorkflows(clientB, userB)).length, 0);
  await assert.rejects(() => repositories.workflows.createWorkflow(clientA, userA, { user_id: userB, name: 'spoof', workflow_definition: {} }), (error) => error.code === 'VALIDATION_ERROR');
  await assert.rejects(() => repositories.workflows.getWorkflow(clientB, userB, workflow.id), (error) => error.code === 'NOT_FOUND' && error.statusCode === 404);

  const execution = await repositories.executions.createExecution(clientA, userA, { workflow_id: workflow.id, target_path: 'workspace/assignments', user_instruction: 'Organize metadata only.' });
  assert.strictEqual(execution.status, 'pending');
  assert.strictEqual((await repositories.executions.listExecutions(clientB, userB)).length, 0);
  assert.throws(() => common.safeTargetPath('C:\\Users\\someone\\Documents'), (error) => error.code === 'INVALID_TARGET_PATH');
  await assert.rejects(() => repositories.executions.updateExecution(clientA, userA, execution.id, { status: 'completed' }), (error) => error.code === 'INVALID_STATUS_TRANSITION');
  const planning = await repositories.executions.updateExecution(clientA, userA, execution.id, { status: 'planning' });
  assert.strictEqual(planning.status, 'planning');

  const step = await repositories.steps.createStep(clientA, userA, execution.id, { step_number: 1, tool_name: 'list_files', tool_arguments: { path: 'workspace/assignments' } });
  assert.strictEqual(step.step_number, 1);
  await assert.rejects(() => repositories.steps.createStep(clientA, userA, execution.id, { step_number: 2, tool_name: 'read_text_file', tool_arguments: { document_content: 'private body' } }), (error) => error.code === 'SENSITIVE_METADATA');
  assert.strictEqual((await repositories.steps.listSteps(clientA, userA, execution.id)).length, 1);
  await repositories.events.createEvent(clientA, userA, execution.id, { event_type: 'planning_started', message: 'Planning started.', metadata: { workflow_id: workflow.id } });
  assert.strictEqual((await repositories.events.listEvents(clientA, userA, execution.id)).length, 1);
  await repositories.snapshots.createSnapshot(clientA, userA, execution.id, { step_number: 0, state_data: { status: 'planning', safe_summary: 'Started' } });
  assert.strictEqual((await repositories.snapshots.listSnapshots(clientA, userA, execution.id)).length, 1);
  await assert.rejects(() => repositories.snapshots.createSnapshot(clientA, userA, execution.id, { step_number: 1, state_data: { access_token: 'never store' } }), (error) => error.code === 'SENSITIVE_METADATA');

  const workspace = await repositories.workspaces.createWorkspace(clientA, userA, { workspace_name: 'Assignments', workspace_identifier: 'assignments-1', permissions: { read: true, write: false } });
  assert.strictEqual((await repositories.workspaces.getWorkspace(clientA, userA, workspace.id)).user_id, userA);
  assert.strictEqual((await repositories.workspaces.listWorkspaces(clientB, userB)).length, 0);
  const audit = await repositories.audit.appendAuditRecord(clientA, userA, { execution_id: execution.id, action: 'workspace_scanned', resource: 'workspace/assignments', metadata: { file_count: 2 } });
  assert.strictEqual(audit.user_id, userA);
  assert.strictEqual((await repositories.audit.listAuditRecords(clientB, userB)).length, 0);
  assert.strictEqual(typeof repositories.audit.updateAuditRecord, 'undefined');
  await assert.rejects(() => common.runQuery(Promise.reject(new Error('private network detail')), 'test query'), (error) => error.code === 'SUPABASE_UNAVAILABLE' && !error.message.includes('private network detail'));
  assert.strictEqual(Array.isArray(storage.getRuns()), true, 'Existing local JSON persistence remains available.');

  const migration = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '001_initial_schema.sql'), 'utf8');
  const tables = ['profiles', 'workflows', 'executions', 'execution_steps', 'execution_events', 'audit_logs', 'user_workspaces', 'execution_snapshots'];
  for (const table of tables) assert.match(migration, new RegExp(`alter table public\\.${table} enable row level security`, 'i'));
  assert.match(migration, /unique\s*\(execution_id,\s*step_number\)/i);
  assert.match(migration, /executions_workflow_owner_fk/i);
  assert.doesNotMatch(migration, /create policy audit_logs_(update|delete)/i);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), /SUPABASE_SERVICE_ROLE_KEY/);
  const authModule = require('../src/persistence/authMiddleware');
  const authMiddleware = authModule.requireSupabaseUser;
  let authStatus = 0;
  await authMiddleware({ get: () => '' }, { status(code) { authStatus = code; return this; }, json() {} }, () => assert.fail('Unauthenticated request must not continue.'));
  assert.strictEqual(authStatus, 401);
  const verified = await authModule.resolveSupabaseToken('Bearer valid-session-token', {
    verifier: { auth: { async getUser(token) { assert.strictEqual(token, 'valid-session-token'); return { data: { user: { id: userA } }, error: null }; } } },
    createUserScopedClient(token) { assert.strictEqual(token, 'valid-session-token'); return { scoped: true }; }
  });
  assert.strictEqual(verified.userId, userA, 'Identity must come from Supabase Auth verification.');
  assert.deepStrictEqual(verified.supabaseUserClient, { scoped: true });
  await assert.rejects(() => authModule.resolveSupabaseToken('Bearer bad-token', {
    verifier: { auth: { async getUser() { return { data: { user: null }, error: { message: 'invalid token' } }; } } }
  }), (error) => error.statusCode === 401);
  console.log('Supabase persistence mocked verification passed: client config/health, ownership filters, repositories, status transitions, sensitive metadata rejection, local storage and migration RLS structure.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
