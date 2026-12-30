'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowpack-local-agents-'));
const script = "const s=require('./src/storage'); s.saveInstalled([{workflowId:'shared-workflow',installationId:process.env.TEST_INSTALLATION_ID}]); s.saveAgentTasks([{id:process.env.TEST_TASK_ID,status:'completed'}]); s.appendRunSnapshotEntries(process.env.TEST_RUN_ID,[{action:'test'}]); s.appendAuditLedger({event:'LOCAL_AGENT_TEST',agentTaskId:process.env.TEST_TASK_ID}); console.log(JSON.stringify({dataDir:s.DATA_DIR,installed:s.getInstalled(),tasks:s.getAgentTasks(),snapshot:s.getRunSnapshot(process.env.TEST_RUN_ID),audit:s.readAuditLedger()}));";
function run(dataDir, suffix) { return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, FLOWPACK_DATA_DIR: dataDir, TEST_INSTALLATION_ID: `install-${suffix}`, TEST_TASK_ID: `task-${suffix}`, TEST_RUN_ID: `run-${suffix}` }, encoding: 'utf8' })); }
try {
  const a = run(path.join(root, 'agent-a'), 'a'); const b = run(path.join(root, 'agent-b'), 'b');
  assert.notStrictEqual(a.dataDir, b.dataDir);
  assert.strictEqual(a.installed[0].installationId, 'install-a'); assert.strictEqual(b.installed[0].installationId, 'install-b');
  assert.strictEqual(a.tasks[0].id, 'task-a'); assert.strictEqual(b.tasks[0].id, 'task-b');
  assert.strictEqual(a.audit.entries[0].agentTaskId, 'task-a'); assert.strictEqual(b.audit.entries[0].agentTaskId, 'task-b');
  assert.ok(fs.existsSync(path.join(root, 'agent-a', 'snapshots', 'run-a.json'))); assert.ok(fs.existsSync(path.join(root, 'agent-b', 'snapshots', 'run-b.json')));
  console.log('Local Agent isolation verification passed.');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
