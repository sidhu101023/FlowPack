const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { SANDBOX_ROOT, WORKSPACE_ROOT, checkPathPermission, validatePathComponents, validateActionPermissions, defaultActionPermissions } = require('../src/sandboxGuard');
const { classifyOperation, LIMITS } = require('../src/riskPolicy');
const { withPathLocks, activeLockCount } = require('../src/pathLocks');
const { normalizeConfig: normalizeProtectedConfig, getProtectedResourceConfig, replaceProtectedResourceConfigForTest } = require('../src/protectedResourceConfig');
const auditStorage = require('../src/storage');
const { createAgentTools } = require('../src/agentTools');

async function main() {
  const root = path.join(SANDBOX_ROOT, 'security_verify');
  const input = path.join(root, 'input');
  const output = path.join(root, 'output');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(input, { recursive: true }); fs.mkdirSync(output, { recursive: true });
  const inputRel = 'security_verify/input', outputRel = 'security_verify/output';
  const grants = {
    READ: [inputRel], WRITE: [outputRel], ALLOWED_DELETE_PREFIXES: [],
    actionPermissions: { read: true, write: true, create: true, move: false, copy: false, delete: false, rename: false, execute_workflow: true, generate_document: true }
  };
  try {
    fs.writeFileSync(path.join(input, 'normal.txt'), 'ordinary user content');
    fs.writeFileSync(path.join(input, '.env'), 'never log this fixture');
    fs.writeFileSync(path.join(input, 'private.pem'), 'not a real key');
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/normal.txt`, grants).allowed, true);
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/.env`, grants).code, 'BLOCKED_PROTECTED_RESOURCE');
    assert.strictEqual(checkPathPermission('WRITE', `${outputRel}/.env.local`, grants).code, 'BLOCKED_PROTECTED_RESOURCE');
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/private.pem`, grants).code, 'BLOCKED_PROTECTED_RESOURCE');
    assert.strictEqual(checkPathPermission('READ', '../outside.txt', grants).allowed, false);
    assert.strictEqual(checkPathPermission('READ', 'C:\\Windows\\win.ini', grants).allowed, false);
    assert.strictEqual(checkPathPermission('READ', '\\\\server\\share\\secret.txt', grants).allowed, false);
    assert.strictEqual(validatePathComponents(`${outputRel}/CON.txt`).allowed, false);
    assert.strictEqual(checkPathPermission('WRITE', `${outputRel}/x`, { ...grants, actionPermissions: { ...grants.actionPermissions, create: false } }, { actionPermission: 'create' }).code, 'BLOCKED_ACTION_PERMISSION');
    assert.strictEqual(checkPathPermission('RENAME', `${outputRel}/x`, grants, { actionPermission: 'move' }).code, 'BLOCKED_ACTION_PERMISSION');
    assert.strictEqual(checkPathPermission('DELETE', `${inputRel}/normal.txt`, grants, { actionPermission: 'delete' }).code, 'BLOCKED_ACTION_PERMISSION');
    assert.strictEqual(defaultActionPermissions({ READ: [inputRel], WRITE: [outputRel] }).move, false);
    assert.strictEqual(validateActionPermissions({ read: true }).allowed, false);
    assert.deepStrictEqual(normalizeProtectedConfig({ directories: ['input/private'], extensions: ['.vault'] }).directories, ['input/private']);
    assert.throws(() => normalizeProtectedConfig({ directories: ['../outside'] }), /invalid|safe relative/i);
    assert.throws(() => normalizeProtectedConfig({ filenamePatterns: ['.*(secret)+'] }), /invalid|patterns/i);
    assert.throws(() => normalizeProtectedConfig({ files: ['one.txt', 'ONE.txt'] }), /duplicate/i);
    const previousConfig = getProtectedResourceConfig();
    replaceProtectedResourceConfigForTest({ directories: [`${inputRel}/private`], files: [], extensions: ['.vault'], filenamePatterns: [], sensitivePatterns: [] });
    fs.mkdirSync(path.join(input, 'private'), { recursive: true });
    fs.writeFileSync(path.join(input, 'private', 'notes.txt'), 'private');
    fs.writeFileSync(path.join(input, 'data.vault'), 'private');
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/private/notes.txt`, grants).code, 'BLOCKED_PROTECTED_RESOURCE');
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/data.vault`, grants).code, 'BLOCKED_PROTECTED_RESOURCE');
    replaceProtectedResourceConfigForTest({});
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/normal.txt`, grants).allowed, true);
    assert.strictEqual(checkPathPermission('READ', `${inputRel}/.env`, grants).code, 'BLOCKED_PROTECTED_RESOURCE', 'Mandatory secret protection must survive an empty user configuration.');
    replaceProtectedResourceConfigForTest(previousConfig);
    assert.strictEqual(classifyOperation('read_text_file', { path: `${inputRel}/normal.txt` }).risk, 'low');
    assert.strictEqual(classifyOperation('create_folder', { path: `${outputRel}/new` }).risk, 'medium');
    assert.strictEqual(classifyOperation('delete_file', { path: `${inputRel}/normal.txt` }).risk, 'high');
    const tooMany = classifyOperation('organize_files', { operations: Array.from({ length: LIMITS.maxBatchOperations + 1 }, () => ({ source: 'a', destination: 'b' })) });
    assert.strictEqual(tooMany.allowed, false);
    const counterPath = path.join(output, 'counter.txt'); fs.writeFileSync(counterPath, '');
    await Promise.all(Array.from({ length: 12 }, (_, index) => withPathLocks([counterPath, output], async () => {
      const current = await fs.promises.readFile(counterPath, 'utf8');
      await new Promise((resolve) => setTimeout(resolve, index % 3));
      await fs.promises.writeFile(counterPath, `${current}x`);
    })));
    assert.strictEqual(fs.readFileSync(counterPath, 'utf8').length, 12, 'Concurrent same-directory file updates must not lose writes.');
    const unrelatedA = path.join(root, 'unrelated-a'), unrelatedB = path.join(root, 'unrelated-b');
    let simultaneous = 0, maximumSimultaneous = 0;
    await Promise.all([unrelatedA, unrelatedB].map((target) => withPathLocks([target], async () => { simultaneous += 1; maximumSimultaneous = Math.max(maximumSimultaneous, simultaneous); await new Promise((resolve) => setTimeout(resolve, 15)); simultaneous -= 1; })));
    assert.strictEqual(maximumSimultaneous, 2, 'Unrelated paths should remain concurrent.');
    await assert.rejects(() => withPathLocks([counterPath], async () => { throw new Error('intentional lock test'); }), /intentional/);
    await withPathLocks([counterPath], async () => fs.promises.appendFile(counterPath, 'y'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(activeLockCount(), 0, 'Locks must release after failures and successful work.');
    const mutationGrants = { READ: [inputRel, outputRel], WRITE: [inputRel, outputRel], ALLOWED_DELETE_PREFIXES: [inputRel], requireApprovalForOverwrite: false, requireApprovalForDelete: false, actionPermissions: { read: true, write: true, create: true, move: true, copy: true, delete: true, rename: true, execute_workflow: true, generate_document: true } };
    const mutationTask = { id: 'security-concurrency-test', grants: mutationGrants, snapshotEntries: [] };
    const mutationTools = createAgentTools(mutationTask);
    const changingSource = path.join(input, 'changing.txt'); fs.writeFileSync(changingSource, 'initial');
    const originalReadFile = fs.promises.readFile;
    let sourceReads = 0;
    fs.promises.readFile = async function (file, ...args) {
      if (path.resolve(String(file)) === path.resolve(changingSource) && ++sourceReads === 2) await fs.promises.writeFile(changingSource, 'newer user data');
      return originalReadFile.call(fs.promises, file, ...args);
    };
    try { await assert.rejects(() => mutationTools.move_file({ source: `${inputRel}/changing.txt`, destination: `${outputRel}/changing.txt` }, { approved: true }), /changed/i); }
    finally { fs.promises.readFile = originalReadFile; }
    assert.strictEqual(fs.readFileSync(changingSource, 'utf8'), 'newer user data');
    assert.strictEqual(fs.existsSync(path.join(output, 'changing.txt')), false, 'A changed source must not be moved.');

    const copySource = path.join(input, 'copy-race.txt'), copyDestination = path.join(output, 'copy-race.txt');
    fs.writeFileSync(copySource, 'copy source');
    const originalWriteFile = fs.promises.writeFile;
    fs.promises.writeFile = async function (file, data, ...args) {
      const result = await originalWriteFile.call(fs.promises, file, data, ...args);
      if (String(file).endsWith('.flowpack-tmp')) await originalWriteFile.call(fs.promises, copyDestination, 'unexpected replacement', 'utf8');
      return result;
    };
    try { await assert.rejects(() => mutationTools.copy_file({ source: `${inputRel}/copy-race.txt`, destination: `${outputRel}/copy-race.txt` }, { approved: true }), /changed/i); }
    finally { fs.promises.writeFile = originalWriteFile; }
    assert.strictEqual(fs.readFileSync(copySource, 'utf8'), 'copy source');
    assert.strictEqual(fs.readFileSync(copyDestination, 'utf8'), 'unexpected replacement', 'Unexpected destination content must be preserved.');
    assert.strictEqual(fs.readdirSync(output).some((name) => name.endsWith('.flowpack-tmp')), false, 'Failed copies must clean their staged temporary files.');

    const renameDeleteSource = path.join(input, 'rename-delete.txt'); fs.writeFileSync(renameDeleteSource, 'one safe copy');
    const outcomes = await Promise.allSettled([
      mutationTools.move_file({ source: `${inputRel}/rename-delete.txt`, destination: `${outputRel}/rename-delete.txt` }, { approved: true }),
      mutationTools.delete_file({ path: `${inputRel}/rename-delete.txt` }, { approved: true })
    ]);
    assert.ok(outcomes.some((result) => result.status === 'fulfilled' && result.value.verified));
    assert.strictEqual(fs.existsSync(renameDeleteSource), false);
    const trashDirectory = path.join(WORKSPACE_ROOT, '.flowpack-trash', mutationTask.id);
    const movedToOutput = fs.existsSync(path.join(output, 'rename-delete.txt')) && fs.readFileSync(path.join(output, 'rename-delete.txt'), 'utf8') === 'one safe copy';
    const movedToTrash = fs.existsSync(trashDirectory) && fs.readdirSync(trashDirectory).some((name) => fs.readFileSync(path.join(trashDirectory, name), 'utf8') === 'one safe copy');
    assert.ok(movedToOutput || movedToTrash, 'Concurrent rename and delete must preserve exactly one recoverable copy.');
    fs.rmSync(trashDirectory, { recursive: true, force: true });
    const auditTask = { id: 'security-audit-failure-test', grants, snapshotEntries: [] };
    const auditTools = createAgentTools(auditTask);
    const auditFolderPath = `${outputRel}/audit-intent-failure`;
    const originalOpenSync = fs.openSync;
    fs.openSync = function (file, ...args) { if (path.resolve(String(file)) === path.resolve(auditStorage.FILES.auditLedger)) { const error = new Error('simulated durable audit failure'); error.code = 'EIO'; throw error; } return originalOpenSync.call(fs, file, ...args); };
    try { await assert.rejects(() => auditTools.create_folder({ path: auditFolderPath }), (error) => error.code === 'AUDIT_INTENT_FAILED'); }
    finally { fs.openSync = originalOpenSync; }
    assert.strictEqual(fs.existsSync(path.join(output, 'audit-intent-failure')), false, 'A failed audit intent must block the mutation.');

    const uncertainPath = `${outputRel}/audit-completion-failure`;
    let auditWrites = 0;
    fs.openSync = function (file, ...args) { if (path.resolve(String(file)) === path.resolve(auditStorage.FILES.auditLedger) && ++auditWrites === 2) { const error = new Error('simulated completion failure'); error.code = 'EIO'; throw error; } return originalOpenSync.call(fs, file, ...args); };
    let uncertainResult;
    try { uncertainResult = await auditTools.create_folder({ path: uncertainPath }); }
    finally { fs.openSync = originalOpenSync; }
    assert.strictEqual(uncertainResult.verified, true);
    assert.strictEqual(fs.existsSync(path.join(output, 'audit-completion-failure')), true, 'Completion logging failure must not misreport that the mutation did not occur.');
    assert.strictEqual(auditTask.auditUncertain.length, 1, 'The task must expose an uncertain completion record.');
    const firstReconciliation = auditStorage.reconcileAuditIntents();
    assert.ok(firstReconciliation.reconciled.some((item) => item.operationId === auditTask.auditUncertain[0].operationId && item.outcome === 'unresolved'));
    assert.strictEqual(auditStorage.reconcileAuditIntents().reconciled.length, 0, 'Audit reconciliation must be idempotent.');
    await Promise.all(Array.from({ length: 8 }, (_, index) => Promise.resolve().then(() => auditStorage.appendAuditLedger({ event: 'SECURITY_CONCURRENT_AUDIT_TEST', operationId: `security-audit-${index}`, operationStatus: 'completed' }))));
    assert.strictEqual(auditStorage.readAuditLedger().valid, true, 'Concurrent append-only audit writes must preserve the integrity chain.');
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside, { recursive: true }); fs.writeFileSync(path.join(outside, 'escape.txt'), 'outside');
    const junction = path.join(input, 'junction');
    try {
      fs.symlinkSync(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
      assert.strictEqual(checkPathPermission('READ', `${inputRel}/junction/escape.txt`, grants).allowed, false);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
      console.log('Symlink/junction creation unavailable in this environment; escape test skipped.');
    }
    console.log('Security verification passed: real filesystem paths, protected resources, explicit permissions, risk thresholds and symlink/junction escape handling.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
