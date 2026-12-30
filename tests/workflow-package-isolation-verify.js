const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { createPackage, parsePackage } = require('../src/workflowPackage');
const { defaultActionPermissions } = require('../src/sandboxGuard');

const root = path.resolve(__dirname, '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flowpack-agents-'));
const agents = [];

async function freePort() {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); return port;
}

async function startAgent(name) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(port), PLANNER_MODE: 'offline', FLOWPACK_DATA_DIR: path.join(tempRoot, name) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const agent = { child, port, base: `http://127.0.0.1:${port}`, stderr }; agents.push(agent);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Agent failed to start: ${stderr}`);
    try { const response = await fetch(`${agent.base}/api/health`); if (response.ok) return agent; } catch { /* wait for listener */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Agent did not start: ${stderr}`);
}

async function json(agent, route, method = 'GET', body) {
  const response = await fetch(`${agent.base}${route}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) return { response, data: await response.json() };
  return { response, bytes: Buffer.from(await response.arrayBuffer()) };
}

async function main() {
  const laptopA = await startAgent('laptop-a');
  const laptopB = await startAgent('laptop-b');
  const baseWorkflow = JSON.parse(fs.readFileSync(path.join(root, 'workflows', 'weekly_progress_report.flow.json'), 'utf8'));
  const workflow = { ...baseWorkflow, id: 'isolation-package-check', name: 'Isolation Package Check', version: '1.2.0' };
  const original = await createPackage(workflow);
  const previewA = await json(laptopA, '/api/workflows/import/preview', 'POST', { fileName: 'isolation-package-check.flowpack', packageBase64: original.bytes.toString('base64') });
  assert.equal(previewA.response.status, 200);
  const grants = { READ: workflow.permissions.READ, WRITE: workflow.permissions.WRITE, ALLOWED_DELETE_PREFIXES: workflow.permissions.ALLOWED_DELETE_PREFIXES, actionPermissions: defaultActionPermissions(workflow.permissions) };
  const installedA = await json(laptopA, '/api/workflows/import/confirm', 'POST', { previewId: previewA.data.previewId, approvedGrants: grants });
  assert.equal(installedA.response.status, 201);
  const absentBeforeImport = await json(laptopB, '/api/workflows');
  assert.equal(absentBeforeImport.data.workflows.some((item) => item.id === workflow.id), false, 'Laptop B must not inherit Laptop A library records.');
  assert.equal(absentBeforeImport.data.installedWorkflows.some((item) => item.id === workflow.id), false, 'Laptop B must not inherit Laptop A installations.');

  const exported = await json(laptopA, `/api/workflows/${workflow.id}/export`);
  assert.equal(exported.response.status, 200);
  assert.equal(exported.response.headers.get('content-disposition').includes('.flowpack'), true);
  const verified = await parsePackage(exported.bytes, `${workflow.id}.flowpack`);
  assert.equal(verified.workflow.id, workflow.id);
  const secretPackage = await createPackage({ ...workflow, apiKey: 'supersecret', privateSettings: { password: 'do-not-export' } });
  const secretParsed = await parsePackage(secretPackage.bytes, 'secret-test.flowpack');
  assert.equal(Object.hasOwn(secretParsed.workflow, 'apiKey'), false);
  assert.equal(Object.hasOwn(secretParsed.workflow, 'privateSettings'), false);
  const previewB = await json(laptopB, '/api/workflows/import/preview', 'POST', { fileName: `${workflow.id}.flowpack`, packageBase64: exported.bytes.toString('base64') });
  assert.equal(previewB.response.status, 200);
  const installedB = await json(laptopB, '/api/workflows/import/confirm', 'POST', { previewId: previewB.data.previewId, approvedGrants: grants });
  assert.equal(installedB.response.status, 201);
  assert.notEqual(installedA.data.installed.installationId, installedB.data.installed.installationId);
  const afterB = await json(laptopB, '/api/workflows');
  assert.equal(afterB.data.installedWorkflows.some((item) => item.id === workflow.id), true);
  const runA = await json(laptopA, '/api/runs/start', 'POST', { workflowId: workflow.id, dryRun: true });
  const runB = await json(laptopB, '/api/runs/start', 'POST', { workflowId: workflow.id, dryRun: true });
  assert.equal(runA.response.status, 201, JSON.stringify(runA.data));
  assert.equal(runB.response.status, 201, JSON.stringify(runB.data));
  assert.notEqual(runA.data.run.id, runB.data.run.id);
  const recordsA = JSON.parse(fs.readFileSync(path.join(tempRoot, 'laptop-a', 'runs.json'), 'utf8'));
  const recordsB = JSON.parse(fs.readFileSync(path.join(tempRoot, 'laptop-b', 'runs.json'), 'utf8'));
  assert.equal(recordsA.some((run) => run.id === runB.data.run.id), false);
  assert.equal(recordsB.some((run) => run.id === runA.data.run.id), false);

  const corrupt = Buffer.from(exported.bytes); corrupt[corrupt.length - 8] ^= 0xff;
  await assert.rejects(() => parsePackage(corrupt, `${workflow.id}.flowpack`), /invalid|corrupted|checksum/i);
  const duplicate = await json(laptopB, '/api/workflows/import/preview', 'POST', { fileName: `${workflow.id}.flowpack`, packageBase64: exported.bytes.toString('base64') });
  assert.equal(duplicate.response.status, 200);
  const conflict = await json(laptopB, '/api/workflows/import/confirm', 'POST', { previewId: duplicate.data.previewId, approvedGrants: grants });
  assert.equal(conflict.response.status, 409, 'Duplicate installed IDs require explicit replacement approval.');
  const badGrantWorkflow = { ...workflow, id: 'isolation-permission-check' };
  const badGrantPackage = await createPackage(badGrantWorkflow);
  const badPreview = await json(laptopA, '/api/workflows/import/preview', 'POST', { fileName: 'isolation-permission-check.flowpack', packageBase64: badGrantPackage.bytes.toString('base64') });
  const blockedGrant = await json(laptopA, '/api/workflows/import/confirm', 'POST', { previewId: badPreview.data.previewId, approvedGrants: { ...grants, READ: ['./sandbox_demo/protected_outside'] } });
  assert.equal(blockedGrant.response.status, 403, 'Import confirmation must enforce protected path restrictions.');
  const JSZip = require('jszip');
  const unsafeZip = new JSZip(); unsafeZip.file('../payload', 'unsafe'); unsafeZip.file('manifest.json', '{}'); unsafeZip.file('workflow.json', '{}');
  await assert.rejects(async () => parsePackage(await unsafeZip.generateAsync({ type: 'nodebuffer' }), 'unsafe.flowpack'), /unsafe paths/i);
  const auditA = fs.readFileSync(path.join(tempRoot, 'laptop-a', 'audit_ledger.jsonl'), 'utf8');
  const auditB = fs.readFileSync(path.join(tempRoot, 'laptop-b', 'audit_ledger.jsonl'), 'utf8');
  assert.match(auditA, /WORKFLOW_EXPORTED/);
  assert.match(auditB, /WORKFLOW_PACKAGE_INSTALLED/);
  assert.equal(auditA.includes('Laptop B'), false);
  console.log('PASS: separate Local Agent directories, actual A export/B import, independent dry-run executions and histories, audit separation, secret exclusion, corrupt/malicious package rejection, protected-path enforcement, and duplicate conflict handling.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const agent of agents) agent.child.kill();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
