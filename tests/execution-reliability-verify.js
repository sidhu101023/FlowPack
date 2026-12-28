'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storage = require('../src/storage');
const { createAgentTools } = require('../src/agentTools');
const { executeUndoActions, SANDBOX_ROOT } = require('../src/sandboxGuard');
const { recoverIncompleteExecutions } = require('../src/executionRecovery');
const { withPathLocks, activeLockCount } = require('../src/pathLocks');

const root = path.join(SANDBOX_ROOT, `milestone3-${process.pid}-${crypto.randomUUID()}`);
const rel = path.relative(SANDBOX_ROOT, root).replace(/\\/g, '/');
const grants = { READ: [rel], WRITE: [rel], ALLOWED_DELETE_PREFIXES: [rel], requireApprovalForOverwrite: false, requireApprovalForDelete: false, actionPermissions: { read: true, write: true, create: true, move: true, copy: true, rename: true, delete: true, generate_document: true } };
const taskId = `m3-${process.pid}-${crypto.randomUUID()}`;
const snapshotPath = storage.getRunSnapshotPath(taskId);

async function main() {
  fs.mkdirSync(root, { recursive: true });
  const task = { id: taskId, grants, snapshotEntries: [], snapshotPersistedCount: 0, currentActionId: 'action-create' };
  const tools = createAgentTools(task);

  const folder = `${rel}/created`; const created = await tools.create_folder({ path: folder });
  assert.strictEqual(created.verified, true);
  assert.ok(fs.existsSync(snapshotPath), 'snapshot must exist before/with the protected mutation');
  const persisted = storage.getRunSnapshot(taskId);
  assert.ok(persisted.entries.some((entry) => entry.action === 'MKDIR' && entry.actionId === 'action-create'));

  const report = `${rel}/report.pdf`; task.currentActionId = 'action-report';
  const generated = await tools.generate_report({ path: report, content: 'original content' });
  assert.strictEqual(generated.verified, true);
  assert.ok(fs.existsSync(path.join(root, 'report.pdf')));
  const unrelated = path.join(root, 'unrelated.txt'); fs.writeFileSync(unrelated, 'do not touch');
  const undoResult = executeUndoActions(storage.getRunSnapshot(taskId).entries);
  assert.ok(undoResult.some((line) => /Removed created directory|Removed created file/.test(line)));
  assert.strictEqual(fs.existsSync(report), false, 'undo removes only created output');
  assert.strictEqual(fs.readFileSync(unrelated, 'utf8'), 'do not touch', 'undo preserves unrelated files');

  const newer = path.join(root, 'newer.txt'); fs.writeFileSync(newer, 'newer');
  const safeUndo = executeUndoActions([{ action: 'WRITE', afterPath: newer, existedBefore: false, afterContentBase64: Buffer.from('old').toString('base64') }]);
  assert.ok(safeUndo[0].startsWith('Skipped recovery'), 'undo must not overwrite newer content');
  assert.strictEqual(fs.readFileSync(newer, 'utf8'), 'newer');

  const failingId = `m3-fail-${process.pid}-${crypto.randomUUID()}`; const failingPath = storage.getRunSnapshotPath(failingId); const originalWrite = fs.writeFileSync;
  fs.writeFileSync = function (file, ...args) { if (path.resolve(String(file)).startsWith(path.resolve(failingPath))) throw Object.assign(new Error('simulated snapshot failure'), { code: 'EIO' }); return originalWrite.call(fs, file, ...args); };
  try { await assert.rejects(() => createAgentTools({ id: failingId, grants, snapshotEntries: [], snapshotPersistedCount: 0 }).generate_report({ path: `${rel}/blocked.txt`, content: 'must not write' }), /simulated snapshot failure/); }
  finally { fs.writeFileSync = originalWrite; }
  assert.strictEqual(fs.existsSync(path.join(root, 'blocked.txt')), false, 'snapshot failure must prevent mutation');

  const beforeTasks = storage.getAgentTasks(); storage.saveAgentTasks([...beforeTasks, { id: `recovery-${process.pid}`, status: 'running', timeline: [] }]);
  const recovery = recoverIncompleteExecutions(); assert.ok(recovery.recoveryRequired >= 1);
  const recovered = storage.getAgentTasks().find((item) => item.id === `recovery-${process.pid}`);
  assert.strictEqual(recovered.recoveryStatus, 'requires_review'); assert.strictEqual(recovered.recoveryRequired, true);
  assert.ok(recovered.timeline.some((event) => event.type === 'recovery_required'));
  storage.saveAgentTasks(beforeTasks);

  const lockPath = path.join(root, 'lock.txt'); let failed = false;
  await assert.rejects(() => withPathLocks([lockPath], async () => { failed = true; throw new Error('intentional'); }), /intentional/);
  assert.strictEqual(failed, true); assert.strictEqual(activeLockCount(), 0, 'locks must release after failure');
  await Promise.all([1, 2, 3].map((n) => withPathLocks([lockPath], async () => { await new Promise((resolve) => setTimeout(resolve, 2)); fs.writeFileSync(path.join(root, `concurrent-${n}.txt`), String(n)); })));
  assert.strictEqual(activeLockCount(), 0); assert.strictEqual(fs.readFileSync(path.join(root, 'concurrent-1.txt'), 'utf8'), '1');
  console.log('Execution Reliability verification passed.');
}

main().finally(() => { try { if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true }); if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath); } catch {} }).catch((error) => { console.error(`Execution Reliability verification failed: ${error.stack || error.message}`); process.exitCode = 1; });
