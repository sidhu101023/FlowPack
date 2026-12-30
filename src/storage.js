const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// A Local Agent owns one independent durable state directory. Deployments may
// point separate agents at separate directories without changing the project.
const DATA_DIR = path.resolve(process.env.FLOWPACK_DATA_DIR || path.join(__dirname, '..', 'data'));
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'snapshots');
const FILES = {
  workflows: path.join(DATA_DIR, 'workflows.json'),
  installed: path.join(DATA_DIR, 'installed.json'),
  runs: path.join(DATA_DIR, 'runs.json'),
  auditLedger: path.join(DATA_DIR, 'audit_ledger.jsonl'),
  agentTasks: path.join(DATA_DIR, 'agent_tasks.json')
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(SNAPSHOTS_DIR)) {
    fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  }
}

function readJson(filePath, fallback) {
  ensureDataDir();
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* short backoff for transient Windows/OneDrive file locks */ }
}

function writeJsonAtomic(filePath, data) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 5 && ['UNKNOWN', 'EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.writeFileSync(filePath, payload, 'utf8');
  } finally {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    }
  }
  if (lastError && !fs.existsSync(filePath)) throw lastError;
}

function getWorkflows() {
  return readJson(FILES.workflows, []);
}

function saveWorkflows(workflows) {
  writeJsonAtomic(FILES.workflows, workflows);
}

function getInstalled() {
  return readJson(FILES.installed, []);
}

function saveInstalled(installed) {
  writeJsonAtomic(FILES.installed, installed);
}

function getRuns() {
  return readJson(FILES.runs, []);
}

function saveRuns(runs) {
  writeJsonAtomic(FILES.runs, runs);
}

function getAgentTasks() { return readJson(FILES.agentTasks, []); }
function saveAgentTasks(tasks) { writeJsonAtomic(FILES.agentTasks, tasks); }

function getRunSnapshotPath(runId) {
  ensureDataDir();
  const safeId = String(runId).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(SNAPSHOTS_DIR, `${safeId}.json`);
}

function getRunSnapshot(runId) {
  const snapPath = getRunSnapshotPath(runId);
  return readJson(snapPath, { runId, entries: [] });
}

function appendRunSnapshotEntries(runId, newEntries) {
  const snapPath = getRunSnapshotPath(runId);
  const existing = getRunSnapshot(runId);
  const updated = {
    runId,
    updatedAt: new Date().toISOString(),
    entries: [...(existing.entries || []), ...newEntries]
  };
  writeJsonAtomic(snapPath, updated);
  return updated;
}

function withAuditLock(fn) {
  const lockPath = `${FILES.auditLedger}.lock`;
  let fd = null;
  const deadline = Date.now() + 10000;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 10000) fs.unlinkSync(lockPath);
        } catch { /* ignore race during stale cleanup */ }
        if (Date.now() > deadline) throw Object.assign(new Error('Timed out acquiring audit ledger lock.'), { code: 'AUDIT_LOCK_TIMEOUT' });
        sleepSync(15);
        continue;
      }
      throw error;
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

function appendAuditLedger(event) {
  ensureDataDir();
  return withAuditLock(() => {
    const previousRows = readAuditLedger();
    const previousIntegrityHash = previousRows.entries.at(-1)?.integrityHash || null;
    const hashPayload = { ...event, previousIntegrityHash };
    const entry = {
      ...hashPayload,
      recordedAt: new Date().toISOString(),
      integrityHash: crypto.createHash('sha256').update(JSON.stringify(hashPayload)).digest('hex')
    };
    const descriptor = fs.openSync(FILES.auditLedger, 'a');
    try { fs.writeFileSync(descriptor, JSON.stringify(entry) + '\n', 'utf8'); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
    return entry;
  });
}

function readAuditLedger() {
  ensureDataDir();
  if (!fs.existsSync(FILES.auditLedger)) return { entries: [], valid: true, invalidLines: [] };
  const entries = [], invalidLines = [];
  let previousIntegrityHash = null;
  const lines = fs.readFileSync(FILES.auditLedger, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const entry = JSON.parse(line);
      const { integrityHash, recordedAt, ...hashPayload } = entry;
      if (entry.previousIntegrityHash !== undefined) {
        const expected = crypto.createHash('sha256').update(JSON.stringify(hashPayload)).digest('hex');
        if (entry.previousIntegrityHash !== previousIntegrityHash || integrityHash !== expected) invalidLines.push(index + 1);
      }
      previousIntegrityHash = integrityHash || previousIntegrityHash;
      entries.push(entry);
    } catch { invalidLines.push(index + 1); }
  });
  return { entries, valid: invalidLines.length === 0, invalidLines };
}

function reconcileAuditIntents() {
  const ledger = readAuditLedger();
  const outcomes = new Set(ledger.entries.filter((entry) => entry.operationId && ['completed', 'failed', 'recovered-success', 'recovered-failure', 'unresolved'].includes(entry.operationStatus)).map((entry) => entry.operationId));
  const intents = ledger.entries.filter((entry) => entry.operationId && entry.operationStatus === 'intent' && !outcomes.has(entry.operationId));
  const reconciled = [];
  for (const intent of intents) {
    appendAuditLedger({ event: 'AGENT_TOOL_RECONCILIATION', operationId: intent.operationId, operationStatus: 'unresolved', principalId: intent.principalId || 'local-user', agentTaskId: intent.agentTaskId || null, workflowId: intent.workflowId || null, tool: intent.tool || null, operationType: intent.operationType || intent.tool || null, sourcePath: intent.sourcePath || null, destinationPath: intent.destinationPath || null, reason: 'An intent has no durable completion record; available metadata cannot establish the filesystem outcome safely.' });
    reconciled.push({ operationId: intent.operationId, outcome: 'unresolved' });
  }
  return { ledgerValid: ledger.valid, invalidLines: ledger.invalidLines, reconciled };
}

module.exports = {
  DATA_DIR,
  SNAPSHOTS_DIR,
  FILES,
  ensureDataDir,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  getRuns,
  saveRuns,
  getAgentTasks,
  saveAgentTasks,
  getRunSnapshotPath,
  getRunSnapshot,
  appendRunSnapshotEntries,
  appendAuditLedger,
  readAuditLedger,
  reconcileAuditIntents
};
