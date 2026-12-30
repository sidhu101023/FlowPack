const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const mammoth = require('mammoth');
const PDFDocument = require('pdfkit');
const { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, WidthType } = require('docx');
const { PDFParse } = require('pdf-parse');
const { z } = require('zod');
const { resolveDeclaredPath, resolveRealPath, SANDBOX_ROOT, WORKSPACE_ROOT, PROTECTED_OUTSIDE_DIR, isPathWithin, checkPathPermission, assertPathPermission } = require('./sandboxGuard');
const { appendAuditLedger, appendRunSnapshotEntries } = require('./storage');
const { withPathLocks } = require('./pathLocks');
const { GoogleDriveService } = require('./integrations/google/googleDriveService');
const { UUID } = require('./persistence/common');

const MAX_READ_BYTES = 256 * 1024;
const MAX_DOCUMENT_BYTES = Number(process.env.AGENT_MAX_DOCUMENT_BYTES || 5 * 1024 * 1024);
const MAX_RESULTS = Number(process.env.AGENT_MAX_SEARCH_RESULTS || 200);
const BINARY_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.zip', '.doc', '.docx', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.exe', '.dll']);
const relativePath = z.string().trim().min(1).max(1024).refine((value) => !path.isAbsolute(value) && !/^[a-z]:/i.test(value) && !value.startsWith('\\') && !/(^|[\\/])\.\.([\\/]|$)/.test(value) && !value.includes('\0'), 'must be a sandbox relative authorized path without traversal');
const commonPath = z.object({ path: relativePath }).strict();
const operation = z.object({ source: relativePath, destination: relativePath }).strict();
const cellValue = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]);
const spreadsheetRow = z.union([
  z.record(z.string().max(120), cellValue).refine((row) => Object.keys(row).length <= 100, 'may contain at most 100 cells'),
  z.object({ values: z.array(cellValue).max(100) }).strict()
]);
const spreadsheetSheet = z.object({ name: z.string().min(1).max(31), columns: z.array(z.object({ header: z.string().min(1).max(120), key: z.string().min(1).max(120), width: z.number().int().min(5).max(80).optional() }).strict()).min(1).max(100), rows: z.array(spreadsheetRow).max(2000) }).strict();
const driveFileIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,256}$/, 'must be a valid Google Drive file ID');
const driveExportFormatSchema = z.enum(['pdf', 'docx', 'txt', 'xlsx', 'csv', 'pptx']);
const driveOrderBySchema = z.enum(['modifiedTime desc', 'modifiedTime', 'name', 'name desc', 'createdTime desc', 'createdTime']);
const TOOL_INPUT_SCHEMAS = {
  list_files: z.object({ path: relativePath, recursive: z.boolean().optional(), extensions: z.array(z.string().max(20)).max(30).optional(), max_depth: z.number().int().min(0).max(20).optional(), limit: z.number().int().min(1).max(MAX_RESULTS).optional() }).strict(),
  get_file_metadata: commonPath, read_text_file: commonPath, read_file: commonPath,
  search_files: z.object({ path: relativePath, query: z.string().min(1).max(1000), search_content: z.boolean().optional(), extensions: z.array(z.string().max(20)).max(30).optional(), max_depth: z.number().int().min(0).max(20).optional(), limit: z.number().int().min(1).max(MAX_RESULTS).optional() }).strict(),
  create_folder: commonPath, rename_file: operation.extend({ allow_extension_change: z.boolean().optional() }), move_file: operation, copy_file: operation,
  delete_file: commonPath,
  read_document: z.object({ path: relativePath, max_chars: z.number().int().min(100).max(50000).optional() }).strict(),
  generate_report: z.object({ path: relativePath, content: z.string().max(MAX_READ_BYTES) }).strict(),
  create_spreadsheet: z.object({ path: relativePath.refine((p) => path.extname(p).toLowerCase() === '.xlsx', 'must end in .xlsx'), sheets: z.array(spreadsheetSheet).min(1).max(20) }).strict().refine((input) => input.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0) <= 5000, 'may contain at most 5000 rows total'),
  organize_files: z.object({ operations: z.array(operation).max(100) }).strict(),
  drive_list_files: z.object({ pageSize: z.number().int().min(1).max(100).optional(), pageToken: z.string().min(1).max(1024).optional(), folderId: driveFileIdSchema.optional(), includeTrashed: z.boolean().optional(), orderBy: driveOrderBySchema.optional() }).strict(),
  drive_search_files: z.object({ q: z.string().trim().min(1).max(500).optional(), name: z.string().trim().min(1).max(200).optional(), mimeType: z.string().trim().regex(/^[a-z0-9.+-]+\/[a-z0-9.+_-]+$/i, 'must be a valid MIME type').optional(), pageSize: z.number().int().min(1).max(100).optional(), pageToken: z.string().min(1).max(1024).optional(), includeTrashed: z.boolean().optional(), orderBy: driveOrderBySchema.optional() }).strict(),
  drive_download_file: z.object({ fileId: driveFileIdSchema, destination: relativePath, format: driveExportFormatSchema.optional() }).strict()
};
function validateInput(name, args) {
  const schema = TOOL_INPUT_SCHEMAS[name];
  if (!schema) throw new Error(`Unknown agent tool: ${name}`);
  const result = schema.safeParse(args);
  if (!result.success) throw new Error(`Invalid ${name} arguments: ${result.error.issues.map((item) => item.path.join('.') + ' ' + item.message).join('; ')}`);
  return result.data;
}
function validateRelative(value, label) {
  if (typeof value !== 'string' || !value.trim() || path.isAbsolute(value) || /^[a-z]:/i.test(value) || value.startsWith('\\') || value.includes('..')) throw new Error(`${label} must be a sandbox relative path without traversal.`);
}
function safePath(relative) {
  const absolute = resolveDeclaredPath(relative);
  if (!absolute) throw new Error('Could not resolve sandbox path.');
  const real = resolveRealPath(absolute);
  if ((!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isPathWithin(real, resolveRealPath(PROTECTED_OUTSIDE_DIR))) throw new Error('Path is outside the permitted workspace.');
  return absolute;
}
function rel(file) {
  const absolute = path.resolve(file);
  return isPathWithin(absolute, WORKSPACE_ROOT)
    ? `workspace/${path.relative(WORKSPACE_ROOT, absolute).replace(/\\/g, '/')}`
    : path.relative(SANDBOX_ROOT, absolute).replace(/\\/g, '/');
}
function audit(task, tool, status, detail) {
  const detailText = String(detail || '').slice(0, 500);
  task.openAuditOperations ||= {};
  task.auditUncertain ||= [];
  const key = `${tool}\0${detailText}`;
  let operationId = status === 'intent' ? crypto.randomUUID() : task.openAuditOperations[key] || crypto.randomUUID();
  const arrow = detailText.split(' -> ');
  const event = { agentTaskId: task.id, principalId: 'local-user', workflowId: task.workflowId || null, operationId, operationStatus: status, operationType: tool, event: `AGENT_TOOL_${status}`, tool, detail: detailText, sourcePath: arrow.length === 2 ? arrow[0] : (tool === 'delete_file' ? detailText : null), destinationPath: arrow.length === 2 ? arrow[1] : null, targetPath: arrow.length === 1 && tool !== 'delete_file' ? detailText : null };
  try { appendAuditLedger(event); }
  catch (cause) {
    if (status === 'intent') { const error = new Error('The operation was not started because its audit intent could not be durably recorded.'); error.code = 'AUDIT_INTENT_FAILED'; error.cause = cause; throw error; }
    task.auditUncertain.push({ operationId, tool, detail: detailText, status: 'uncertain' });
    return false;
  }
  if (status === 'intent') task.openAuditOperations[key] = operationId;
  else if (status === 'completed' || status === 'failed') delete task.openAuditOperations[key];
  return true;
}
function recordPendingAuditFailures(task, tool, error) {
  task.openAuditOperations ||= {};
  for (const [key, operationId] of Object.entries(task.openAuditOperations)) {
    if (!key.startsWith(`${tool}\0`)) continue;
    const detail = key.slice(tool.length + 1);
    try { appendAuditLedger({ agentTaskId: task.id, principalId: 'local-user', workflowId: task.workflowId || null, operationId, operationStatus: 'failed', operationType: tool, event: 'AGENT_TOOL_failed', tool, detail, failureCode: error?.code || 'TOOL_FAILED', failureReason: String(error?.message || 'Operation failed.').slice(0, 300) }); delete task.openAuditOperations[key]; }
    catch { task.auditUncertain ||= []; task.auditUncertain.push({ operationId, tool, detail, status: 'uncertain' }); }
  }
}
function preflightWrite(task, target, options = {}) {
  const resolved = safePath(target);
  const exists = fs.existsSync(resolved) && fs.statSync(resolved).isFile();
  const result = checkPathPermission(exists ? 'OVERWRITE' : 'WRITE', target, task.grants, options);
  if (result.requiresApproval) return { approval: { operation: 'overwrite', path: rel(resolved), reason: result.reasonEn } };
  if (!result.allowed) throw new Error(result.reasonEn);
  return { resolved };
}
function snapshot(task, entry) {
  task.snapshotEntries.push({ ...entry, actionId: task.currentActionId || null, recordedAt: new Date().toISOString() });
  // Persist the pre-mutation state immediately. If the process dies during the
  // subsequent write, recovery still has the original bytes and paths.
  const from = Number(task.snapshotPersistedCount || 0);
  const pending = task.snapshotEntries.slice(from);
  if (pending.length && task.id) {
    appendRunSnapshotEntries(task.id, pending);
    task.snapshotPersistedCount = task.snapshotEntries.length;
  }
}
function decodeUtf8(bytes) {
  if (bytes.includes(0)) throw new Error('Binary content is not supported.');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('File does not contain valid UTF-8 text.'); }
}
function reportBlocks(content) {
  const lines = content.split(/\r?\n/), blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const cells = (value) => value.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (line.includes('|') && lines[index + 1]?.includes('|') && /^\s*\|?[\s:|\-]+\|?\s*$/.test(lines[index + 1])) {
      const rows = [cells(line)]; index += 2;
      while (index < lines.length && lines[index].includes('|')) rows.push(cells(lines[index++]));
      index -= 1; blocks.push({ type: 'table', rows });
    } else if (line.trim()) blocks.push({ type: 'text', text: line });
  }
  return blocks;
}
function safeChild(dir, name) { const candidate = path.resolve(dir, name); if (!isPathWithin(candidate, dir)) throw new Error('Operation escaped the authorized workspace.'); return candidate; }
function assertFileRead(task, virtualPath, actualPath) {
  assertPathPermission('READ', virtualPath, task.grants);
  const real = resolveRealPath(actualPath);
  if (!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) throw new Error('File is outside the permitted workspace.');
  if (isPathWithin(real, resolveRealPath(PROTECTED_OUTSIDE_DIR))) throw new Error('Protected application paths cannot be read.');
  return real;
}
function assertWritableTarget(task, target, options = {}) {
  const candidate = safePath(target);
  const parentReal = resolveRealPath(path.dirname(candidate));
  if (!isPathWithin(parentReal, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(parentReal, resolveRealPath(WORKSPACE_ROOT))) throw new Error('Output directory is outside the permitted workspace.');
  const exists = fs.existsSync(candidate);
  const check = checkPathPermission(exists && fs.statSync(candidate).isFile() ? 'OVERWRITE' : 'WRITE', target, task.grants, { ...options, actionPermission: options.actionPermission || 'generate_document' });
  if (check.requiresApproval) return { approval: { operation: 'overwrite', path: rel(candidate), reason: check.reasonEn } };
  if (!check.allowed) throw new Error(check.reasonEn);
  assertPathPermission('WRITE', path.relative(isPathWithin(candidate, WORKSPACE_ROOT) ? WORKSPACE_ROOT : SANDBOX_ROOT, path.dirname(candidate)).replace(/\\/g, '/'), task.grants, { allowExistingDir: true });
  return { resolved: candidate, exists };
}
function recordFileWrite(task, filePath, bytes, previous = null) {
  snapshot(task, { action: previous === null ? 'WRITE' : 'OVERWRITE', beforePath: previous === null ? null : filePath, afterPath: filePath, existedBefore: previous !== null, beforeContentBase64: previous === null ? null : previous.toString('base64'), afterContentBase64: bytes.toString('base64') });
}

function createAgentTools(task, toolOptions = {}) {
  async function move(source, destination, kind = 'move', options = {}) {
    const initialSource = safePath(source), initialDestination = safePath(destination);
    return withPathLocks([initialSource, path.dirname(initialSource), initialDestination, path.dirname(initialDestination)], async () => {
    const sourceAbs = safePath(source), destAbs = safePath(destination);
    const sourceResolved = assertPathPermission('READ', source, task.grants);
    const sourceParentReal = resolveRealPath(path.dirname(sourceResolved));
    let sourceStat; try { sourceStat = await fs.promises.stat(sourceResolved); } catch { throw new Error('Source file does not exist.'); }
    if (!sourceStat.isFile()) throw new Error('Source file does not exist.');
    const exists = fs.existsSync(destAbs) && fs.statSync(destAbs).isFile();
    const destinationStat = exists ? await fs.promises.stat(destAbs) : null;
    const destinationParentReal = resolveRealPath(path.dirname(destAbs));
    const check = checkPathPermission(exists ? 'OVERWRITE' : 'RENAME', destination, task.grants, { ...options, actionPermission: kind });
    if (check.requiresApproval) return { approval: { operation: kind, source: rel(sourceAbs), destination: rel(destAbs), reason: check.reasonEn } };
    if (!check.allowed) throw new Error(check.reasonEn);
    assertPathPermission('WRITE', path.dirname(destination), task.grants, { allowExistingDir: true });
    await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
    const beforeContent = exists ? await fs.promises.readFile(destAbs) : null;
    const sourceContent = await fs.promises.readFile(sourceResolved);
    const sourceUnchanged = async () => {
      try { const current = await fs.promises.stat(sourceResolved); return current.dev === sourceStat.dev && current.ino === sourceStat.ino && current.size === sourceStat.size && current.mtimeMs === sourceStat.mtimeMs && (await fs.promises.readFile(sourceResolved)).equals(sourceContent); } catch { return false; }
    };
    const destinationUnchanged = async () => {
      if (!exists) return !fs.existsSync(destAbs);
      try { const current = await fs.promises.stat(destAbs); return current.dev === destinationStat.dev && current.ino === destinationStat.ino && current.size === destinationStat.size && current.mtimeMs === destinationStat.mtimeMs && (await fs.promises.readFile(destAbs)).equals(beforeContent); } catch { return false; }
    };
    if (kind === 'copy') {
      const currentSource = assertPathPermission('READ', source, task.grants);
      if (resolveRealPath(currentSource) !== resolveRealPath(sourceResolved) || fs.existsSync(destAbs) !== exists) throw new Error('Source or destination changed before the copy; no copy was written.');
      const currentPermission = checkPathPermission(exists ? 'OVERWRITE' : 'RENAME', destination, task.grants, { ...options, actionPermission: kind });
      if (currentPermission.requiresApproval) return { approval: { operation: kind, source: rel(sourceResolved), destination: rel(destAbs), reason: currentPermission.reasonEn } };
      if (!currentPermission.allowed) throw new Error(currentPermission.reasonEn);
      if (!(await fs.promises.readFile(sourceResolved)).equals(sourceContent)) throw new Error('Source changed while preparing the copy; no copy was written.');
      audit(task, 'copy_file', 'intent', `${rel(sourceResolved)} -> ${rel(destAbs)}`);
      snapshot(task, { action: exists ? 'OVERWRITE' : 'WRITE', beforePath: exists ? destAbs : null, afterPath: destAbs, existedBefore: exists, beforeContentBase64: beforeContent?.toString('base64') || null, afterContentBase64: sourceContent.toString('base64') });
      const copyTemp = `${destAbs}.${process.pid}.${crypto.randomUUID()}.flowpack-tmp`;
      await fs.promises.writeFile(copyTemp, sourceContent, { flag: 'wx' });
      try {
        const currentSourcePath = assertPathPermission('READ', source, task.grants);
        if (resolveRealPath(currentSourcePath) !== resolveRealPath(sourceResolved) || resolveRealPath(path.dirname(destAbs)) !== destinationParentReal || !(await destinationUnchanged()) || !(await sourceUnchanged())) throw new Error('Source or destination changed before the copy could be committed.');
        await fs.promises.rename(copyTemp, destAbs);
        if (!(await fs.promises.readFile(destAbs)).equals(sourceContent)) throw new Error('Copied file failed disk verification.');
      } catch (error) { if (fs.existsSync(copyTemp)) await fs.promises.unlink(copyTemp); throw error; }
    } else {
      snapshot(task, { action: exists ? 'AGENT_MOVE_OVERWRITE' : 'AGENT_MOVE', beforePath: sourceResolved, afterPath: destAbs, existedBefore: exists, beforeContentBase64: beforeContent?.toString('base64') || sourceContent.toString('base64'), sourceContentBase64: sourceContent.toString('base64') });
      audit(task, `${kind}_file`, 'intent', `${rel(sourceResolved)} -> ${rel(destAbs)}`);
      const tempPath = `${destAbs}.${process.pid}.${crypto.randomUUID()}.flowpack-tmp`;
      try {
      await fs.promises.copyFile(sourceResolved, tempPath, fs.constants.COPYFILE_EXCL);
      if (!(await fs.promises.readFile(tempPath)).equals(sourceContent)) { await fs.promises.unlink(tempPath); throw new Error('Moved file copy verification failed; source was preserved.'); }
      if (!exists && fs.existsSync(destAbs)) { await fs.promises.unlink(tempPath); throw new Error('Destination appeared before the move; source was preserved.'); }
      const currentSource = assertPathPermission('READ', source, task.grants);
      const currentPermission = checkPathPermission(exists ? 'OVERWRITE' : 'RENAME', destination, task.grants, { ...options, actionPermission: kind });
      if (resolveRealPath(currentSource) !== resolveRealPath(sourceResolved) || resolveRealPath(path.dirname(sourceResolved)) !== sourceParentReal || resolveRealPath(path.dirname(destAbs)) !== destinationParentReal || !(await destinationUnchanged())) { await fs.promises.unlink(tempPath); throw new Error('Source or destination changed before the move; source was preserved.'); }
      if (currentPermission.requiresApproval) { await fs.promises.unlink(tempPath); return { approval: { operation: kind, source: rel(sourceResolved), destination: rel(destAbs), reason: currentPermission.reasonEn } }; }
      if (!currentPermission.allowed) { await fs.promises.unlink(tempPath); throw new Error(currentPermission.reasonEn); }
      if (!(await sourceUnchanged())) { await fs.promises.unlink(tempPath); throw new Error('Source contents changed during the move; source was preserved.'); }
      if (resolveRealPath(path.dirname(sourceResolved)) !== sourceParentReal || resolveRealPath(path.dirname(destAbs)) !== destinationParentReal || !(await sourceUnchanged()) || !(await destinationUnchanged())) throw new Error('Source or destination changed immediately before the move; no replacement was made.');
      if (exists) await fs.promises.rename(tempPath, destAbs);
      else await fs.promises.rename(tempPath, destAbs);
      if (!(await fs.promises.readFile(destAbs)).equals(sourceContent)) throw new Error('Moved file verification failed; source was preserved.');
      const finalSourcePermission = assertPathPermission('READ', source, task.grants);
      const finalDestinationPermission = checkPathPermission('OVERWRITE', destination, task.grants, { ...options, approved: true, actionPermission: kind });
      if (resolveRealPath(finalSourcePermission) !== resolveRealPath(sourceResolved) || !finalDestinationPermission.allowed || !(await fs.promises.readFile(sourceResolved)).equals(sourceContent)) {
        if (fs.existsSync(destAbs) && (await fs.promises.readFile(destAbs)).equals(sourceContent)) {
          if (exists) {
            const restoreTemp = `${destAbs}.${process.pid}.${crypto.randomUUID()}.flowpack-restore`;
            await fs.promises.writeFile(restoreTemp, beforeContent, { flag: 'wx' });
            await fs.promises.rename(restoreTemp, destAbs);
          } else await fs.promises.unlink(destAbs);
        }
        throw new Error('Source or destination changed before source removal; the original source was preserved.');
      }
      await fs.promises.unlink(sourceResolved);
      } finally { if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath).catch(() => {}); }
    }
    return { source: rel(sourceResolved), destination: rel(destAbs), operation: kind, verified: fs.existsSync(destAbs) && (!['move', 'rename'].includes(kind) || !fs.existsSync(sourceResolved)) };
    });
  }

  return {
    async list_files(args) {
      validateInput('list_files', args);
      const root = safePath(args.path); assertPathPermission('READ', args.path, task.grants);
      let rootStat; try { rootStat = await fs.promises.stat(root); } catch { throw new Error('Directory does not exist.'); }
      if (!rootStat.isDirectory()) throw new Error('Directory does not exist.');
      const files = [];
      const extensions = new Set((args.extensions || []).map((item) => item.toLowerCase().startsWith('.') ? item.toLowerCase() : `.${item.toLowerCase()}`));
      const limit = args.limit || MAX_RESULTS;
      async function scan(dir, depth) {
        if (files.length >= limit) return;
        let entries; try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const item of entries) {
          if (files.length >= limit || item.name.startsWith('.') || ['node_modules', '.git', '.flowpack-trash'].includes(item.name.toLowerCase())) continue;
          const full = path.join(dir, item.name), relative = rel(full);
          try {
            if (item.isSymbolicLink()) continue;
            if (item.isDirectory()) { assertPathPermission('READ', relative, task.grants); files.push({ name: item.name, extension: '', type: 'directory', path: relative, size: null }); if (args.recursive && depth < (args.max_depth ?? 8)) await scan(full, depth + 1); }
            else if (item.isFile()) { assertPathPermission('READ', relative, task.grants); const extension = path.extname(item.name).toLowerCase(); if (extensions.size && !extensions.has(extension)) continue; const stat = await fs.promises.stat(full); files.push({ name: item.name, extension, type: 'file', path: relative, size: stat.size }); }
          } catch (error) { if (error.code === 'BLOCKED') continue; }
        }
      }
      await scan(root, 0);
      return { count: files.length, truncated: files.length >= limit, files };
    },
    async get_file_metadata(args) {
      validateInput('get_file_metadata', args); const file = safePath(args.path), absolute = assertPathPermission('READ', args.path, task.grants);
      const stat = await fs.promises.stat(absolute); if (!stat.isFile()) throw new Error('Path is not a file.');
      return { path: rel(file), name: path.basename(file), extension: path.extname(file).toLowerCase(), size: stat.size, modifiedAt: stat.mtime.toISOString(), createdAt: stat.birthtime.toISOString() };
    },
    async read_text_file(args) {
      validateInput('read_text_file', args); const absolute = assertPathPermission('READ', args.path, task.grants), ext = path.extname(absolute).toLowerCase();
      const stat = await fs.promises.stat(absolute); if (!stat.isFile()) throw new Error('Path is not a file.');
      if (stat.size > MAX_READ_BYTES) throw new Error(`Text file exceeds ${MAX_READ_BYTES} byte limit.`);
      if (BINARY_EXTENSIONS.has(ext)) throw new Error(`Unsupported binary file type: ${ext || 'unknown'}.`);
      const bytes = await fs.promises.readFile(absolute);
      return { path: rel(absolute), size: stat.size, text: decodeUtf8(bytes) };
    },
    async read_file(args) {
      validateInput('read_file', args); const absolute = assertPathPermission('READ', args.path, task.grants), ext = path.extname(absolute).toLowerCase();
      const stat = await fs.promises.stat(absolute); if (!stat.isFile()) throw new Error('Path is not a file.');
      if (stat.size > MAX_READ_BYTES) throw new Error(`Text file exceeds ${MAX_READ_BYTES} byte limit.`);
      if (BINARY_EXTENSIONS.has(ext)) throw new Error(`Unsupported binary file type: ${ext || 'unknown'}.`);
      const bytes = await fs.promises.readFile(absolute);
      return { path: rel(absolute), size: stat.size, text: decodeUtf8(bytes) };
    },
    async search_files(args) {
      validateInput('search_files', args);
      const root = safePath(args.path); assertPathPermission('READ', args.path, task.grants);
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('Search directory does not exist.');
      const query = args.query.toLocaleLowerCase(), extensions = new Set((args.extensions || []).map((item) => item.startsWith('.') ? item.toLowerCase() : `.${item.toLowerCase()}`));
      const results = [], limit = args.limit || 100;
      async function scan(dir, depth) {
        if (results.length >= limit) return;
        let entries; try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (results.length >= limit || entry.name.startsWith('.') || ['node_modules', '.git', '.flowpack-trash'].includes(entry.name.toLowerCase())) continue;
          const full = path.join(dir, entry.name), virtual = rel(full);
          try {
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) { if (depth < (args.max_depth ?? 8)) { assertPathPermission('READ', virtual, task.grants); await scan(full, depth + 1); } continue; }
            if (!entry.isFile()) continue;
            assertPathPermission('READ', virtual, task.grants);
            const ext = path.extname(entry.name).toLowerCase(); if (extensions.size && !extensions.has(ext)) continue;
            const match = entry.name.toLocaleLowerCase().includes(query);
            let contentMatch = false;
            const stat = await fs.promises.stat(full);
            if (!match && args.search_content && !BINARY_EXTENSIONS.has(ext) && stat.size <= MAX_READ_BYTES) { try { const text = decodeUtf8(await fs.promises.readFile(full)); contentMatch = text.toLocaleLowerCase().includes(query); } catch { continue; } }
            if (match || contentMatch) results.push({ path: virtual, name: entry.name, size: stat.size, match: match ? 'filename' : 'content' });
          } catch (error) { if (error.code === 'BLOCKED') continue; }
        }
      }
      await scan(root, 0); return { count: results.length, truncated: results.length >= limit, results };
    },
    async delete_file(args, options = {}) {
      validateInput('delete_file', args);
      const initialSource = safePath(args.path);
      return withPathLocks([initialSource, path.dirname(initialSource)], async () => {
      const source = safePath(args.path), checkedSource = checkPathPermission('DELETE', args.path, task.grants, { ...options, actionPermission: 'delete' });
      if (checkedSource.requiresApproval) return { approval: { operation: 'delete', path: rel(source), reason: checkedSource.reasonEn } };
      if (!checkedSource.allowed) throw new Error(checkedSource.reasonEn);
      let sourceStat; try { sourceStat = await fs.promises.stat(source); } catch { throw new Error('Only an existing file can be moved to recoverable trash.'); }
      if (!sourceStat.isFile()) throw new Error('Only an existing file can be moved to recoverable trash.');
      const trashRoot = path.join(WORKSPACE_ROOT, '.flowpack-trash', task.id.replace(/[^a-zA-Z0-9_-]/g, '_'));
      const trashPath = path.join(trashRoot, `${Date.now()}-${crypto.randomUUID()}-${path.basename(source)}`);
      if (!isPathWithin(resolveRealPath(trashRoot), resolveRealPath(WORKSPACE_ROOT))) throw new Error('Trash location escaped the authorized workspace.');
      const contents = await fs.promises.readFile(source);
      const finalCheck = checkPathPermission('DELETE', args.path, task.grants, { ...options, actionPermission: 'delete' });
      if (!finalCheck.allowed) throw new Error(finalCheck.reasonEn || 'Delete permission changed before the file operation.');
      if (resolveRealPath(safePath(args.path)) !== resolveRealPath(source)) throw new Error('Source path changed before the file operation.');
      audit(task, 'delete_file', 'intent', rel(source));
      await fs.promises.mkdir(trashRoot, { recursive: true });
      try { await fs.promises.rename(source, trashPath); }
      catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await fs.promises.copyFile(source, trashPath, fs.constants.COPYFILE_EXCL);
        if (!(await fs.promises.readFile(trashPath)).equals(contents)) { await fs.promises.unlink(trashPath); throw new Error('Trash copy verification failed; source was preserved.'); }
        await fs.promises.unlink(source);
      }
      snapshot(task, { action: 'AGENT_MOVE', beforePath: source, afterPath: trashPath, existedBefore: false, sourceContentBase64: contents.toString('base64') });
      audit(task, 'delete_file', 'completed', rel(source));
      return { path: rel(source), movedToRecoverableTrash: true, trashId: path.basename(trashPath), verified: !fs.existsSync(source) && fs.existsSync(trashPath) };
      });
    },
    async read_document(args) {
      validateInput('read_document', args);
      const absolute = assertFileRead(task, args.path, safePath(args.path));
      const stat = await fs.promises.stat(absolute);
      if (!stat.isFile()) throw new Error('Document path is not a file.');
      if (stat.size > MAX_DOCUMENT_BYTES) throw new Error(`Document exceeds ${MAX_DOCUMENT_BYTES} byte processing limit.`);
      const ext = path.extname(absolute).toLowerCase(), maxChars = args.max_chars || 12000;
      const supportedDocExts = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.xlsm', '.txt', '.md', '.csv', '.json', '.log', '.py', '.c', '.h']);
      if (!supportedDocExts.has(ext)) throw new Error(`Unsupported document type: ${ext || 'unknown'}.`);
      if (stat.size === 0) {
        return { path: rel(absolute), type: ext, size: 0, empty: true, status: 'empty', content: '', truncated: false, structure: { empty: true }, warnings: ['Zero-byte file; parser skipped.'] };
      }
      let text = '', structure = {};
      if (ext === '.pdf') {
        const parser = new PDFParse({ data: await fs.promises.readFile(absolute) });
        try { const result = await parser.getText(); text = result.text || ''; structure = { pages: result.total || result.pages?.length || null }; } finally { await parser.destroy(); }
      } else if (ext === '.docx') {
        const result = await mammoth.extractRawText({ buffer: await fs.promises.readFile(absolute) }); text = result.value || ''; structure = { messages: result.messages.length };
      } else if (ext === '.pptx') {
        const zip = await JSZip.loadAsync(await fs.promises.readFile(absolute));
        const slideNames = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).sort((a, b) => Number(a.match(/slide(\d+)/i)[1]) - Number(b.match(/slide(\d+)/i)[1]));
        const noteNames = Object.keys(zip.files).filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name)).sort((a, b) => Number(a.match(/notesSlide(\d+)/i)[1]) - Number(b.match(/notesSlide(\d+)/i)[1]));
        if (!zip.files['ppt/presentation.xml'] && slideNames.length === 0) throw new Error('Corrupted or invalid PPTX archive.');
        const decodeXml = (value) => value
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
          .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
        const extractRuns = (xml) => [...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1]).trim()).filter(Boolean);
        const slides = [];
        for (const name of slideNames) {
          const xml = await zip.files[name].async('string');
          slides.push({ slide: Number(name.match(/slide(\d+)/i)[1]), text: extractRuns(xml).join(' ') });
        }
        const notes = [];
        for (const name of noteNames) {
          const xml = await zip.files[name].async('string');
          const runs = extractRuns(xml);
          if (runs.length) notes.push(`Notes ${name.match(/notesSlide(\d+)/i)[1]}: ${runs.join(' ')}`);
        }
        text = [...slides.map((slide) => `Slide ${slide.slide}: ${slide.text}`), ...notes].join('\n');
        structure = { slideCount: slides.length, notesCount: notes.length };
      } else if (ext === '.xlsx' || ext === '.xlsm') {
        const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(await fs.promises.readFile(absolute));
        const sheets = [];
        workbook.eachSheet((sheet) => {
          const rows = []; let headers = [];
          sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
            const values = row.values.slice(1).map((value) => value?.text ?? value?.result ?? value ?? null);
            if (rowNumber === 1) headers = values.map((value, index) => String(value ?? `Column ${index + 1}`));
            rows.push(values);
          });
          const sampleRows = rows.slice(0, 5).map((row) => row.slice(0, 20).map((value) => value === null ? null : String(value).slice(0, 200)));
          sheets.push({ name: sheet.name, headers: headers.slice(0, 50).map((value) => String(value).slice(0, 120)), rowCount: rows.length, sampleRows });
        });
        text = sheets.map((sheet) => `Sheet: ${sheet.name}\nHeaders: ${sheet.headers.join(' | ')}\nRows: ${sheet.rowCount}\n${sheet.sampleRows.map((row) => row.map((v) => String(v ?? '')).join(' | ')).join('\n')}`).join('\n\n');
        structure = { sheets, macroEnabled: ext === '.xlsm' };
      } else {
        const bytes = await fs.promises.readFile(absolute); text = decodeUtf8(bytes);
        const lineCount = text ? text.split(/\r?\n/).length : 0;
        structure = ext === '.py' ? { lineCount, language: 'python' } : (ext === '.c' || ext === '.h') ? { lineCount, language: 'c' } : { lineCount };
      }
      return { path: rel(absolute), type: ext, size: stat.size, empty: false, content: text.slice(0, maxChars), truncated: text.length > maxChars, structure };
    },
    async create_folder(args) {
      validateInput('create_folder', args); const target = safePath(args.path);
      return withPathLocks([target, path.dirname(target)], async () => {
      const currentTarget = safePath(args.path); assertPathPermission('WRITE', args.path, task.grants, { allowExistingDir: true, actionPermission: 'create' });
      const created = !fs.existsSync(currentTarget);
      if (created) { audit(task, 'create_folder', 'intent', rel(currentTarget)); await fs.promises.mkdir(currentTarget, { recursive: true }); snapshot(task, { action: 'MKDIR', beforePath: null, afterPath: currentTarget, existedBefore: false }); }
      audit(task, 'create_folder', 'completed', rel(currentTarget)); return { path: rel(currentTarget), created, verified: (await fs.promises.stat(currentTarget)).isDirectory() };
      });
    },
    async rename_file(args, options) { validateInput('rename_file', args); const sourceExt = path.extname(args.source).toLowerCase(), destinationExt = path.extname(args.destination).toLowerCase(); if (!args.allow_extension_change && sourceExt !== destinationExt) throw new Error('Rename must preserve the file extension unless the user explicitly requested an extension change.'); const result = await move(args.source, args.destination, 'rename', options); if (!result.approval) audit(task, 'rename_file', 'completed', `${result.source} -> ${result.destination}`); return result; },
    async move_file(args, options) { validateInput('move_file', args); const result = await move(args.source, args.destination, 'move', options); if (!result.approval) audit(task, 'move_file', 'completed', `${result.source} -> ${result.destination}`); return result; },
    async copy_file(args, options) { validateInput('copy_file', args); const result = await move(args.source, args.destination, 'copy', options); if (!result.approval) audit(task, 'copy_file', 'completed', `${result.source} -> ${result.destination}`); return result; },
    async organize_files(args, options) {
      validateInput('organize_files', args);
      // Preflight the entire batch first so an approval pause never replays partial mutations.
      for (const operation of args.operations) {
        validateRelative(operation.source, 'source'); validateRelative(operation.destination, 'destination');
        assertPathPermission('READ', operation.source, task.grants);
        const dest = safePath(operation.destination), exists = fs.existsSync(dest) && fs.statSync(dest).isFile();
        const check = checkPathPermission(exists ? 'OVERWRITE' : 'RENAME', operation.destination, task.grants, { ...options, actionPermission: 'move' });
        if (check.requiresApproval) return { approval: { operation: 'organize_files', destination: rel(dest), reason: check.reasonEn } };
        if (!check.allowed) throw new Error(check.reasonEn);
      }
      const results = [];
      for (const operation of args.operations) { validateRelative(operation.source, 'source'); validateRelative(operation.destination, 'destination'); const result = await move(operation.source, operation.destination, 'move', options); if (result.approval) return { approval: result.approval, completed: results }; results.push(result); }
      audit(task, 'organize_files', 'completed', `${results.length} moves`); return { count: results.length, operations: results };
    },
    async generate_report(args, options = {}) {
      validateInput('generate_report', args); if (typeof args.content !== 'string' || args.content.length > MAX_READ_BYTES) throw new Error('Report content exceeds the size limit.');
      const ext = path.extname(args.path).toLowerCase();
      if (!['.md', '.txt', '.pdf', '.docx'].includes(ext)) throw new Error('Report output must use .txt, .md, .pdf or .docx.');
      const initialTarget = safePath(args.path);
      return withPathLocks([initialTarget, path.dirname(initialTarget)], async () => {
      const check = assertWritableTarget(task, args.path, options); if (check.approval) return check;
      audit(task, 'generate_report', 'intent', rel(check.resolved));
      if (!fs.existsSync(path.dirname(check.resolved))) {
        const parentCheck = checkPathPermission('WRITE', path.dirname(args.path).replace(/\\/g, '/'), task.grants, { allowExistingDir: true, actionPermission: 'create' });
        if (!parentCheck.allowed) throw new Error(parentCheck.reasonEn || 'Creating the output folder is not allowed.');
      }
      await fs.promises.mkdir(path.dirname(check.resolved), { recursive: true });
      let bytes;
      if (ext === '.md' || ext === '.txt') bytes = Buffer.from(args.content, 'utf8');
      else if (ext === '.docx') {
        const children = reportBlocks(args.content).map((block) => block.type === 'text'
          ? new Paragraph({ text: block.text.replace(/^#+\s*/, ''), heading: /^#{1,3}\s/.test(block.text) ? HeadingLevel.HEADING_1 : undefined })
          : new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: block.rows.map((row) => new TableRow({ children: row.map((cell) => new TableCell({ children: [new Paragraph(String(cell).slice(0, 1000))] })) })) }));
        bytes = await Packer.toBuffer(new Document({ sections: [{ children }] }));
      } else {
        bytes = await new Promise((resolve, reject) => {
          const chunks = [], pdf = new PDFDocument({ margin: 54, size: 'LETTER' }); pdf.on('data', (chunk) => chunks.push(chunk)); pdf.on('error', reject); pdf.on('end', () => resolve(Buffer.concat(chunks)));
          for (const block of reportBlocks(args.content)) {
            if (block.type === 'table') { for (const row of block.rows) pdf.font('Courier').fontSize(9).text(row.map((cell) => String(cell).slice(0, 80)).join('  |  '), { paragraphGap: 2 }); pdf.moveDown(0.6); }
            else if (/^#{1,3}\s/.test(block.text)) pdf.font('Helvetica-Bold').fontSize(18).text(block.text.replace(/^#+\s*/, ''), { paragraphGap: 8 });
            else pdf.font('Helvetica').fontSize(11).text(block.text, { paragraphGap: 4 });
          } pdf.end();
        });
      }
      const previous = check.exists ? await fs.promises.readFile(check.resolved) : null;
      const previousStat = check.exists ? await fs.promises.stat(check.resolved) : null;
      const tmp = `${check.resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
      await fs.promises.writeFile(tmp, bytes, { flag: 'wx' });
      const finalCheck = assertWritableTarget(task, args.path, options);
      if (finalCheck.approval) return finalCheck;
      if (finalCheck.exists !== check.exists || resolveRealPath(finalCheck.resolved) !== resolveRealPath(check.resolved) || resolveRealPath(path.dirname(finalCheck.resolved)) !== resolveRealPath(path.dirname(check.resolved))) throw new Error('Output permissions or destination changed during report generation.');
      if (check.exists) {
        const currentStat = await fs.promises.stat(check.resolved);
        if (currentStat.dev !== previousStat.dev || currentStat.ino !== previousStat.ino || currentStat.size !== previousStat.size || currentStat.mtimeMs !== previousStat.mtimeMs || !(await fs.promises.readFile(check.resolved)).equals(previous)) throw new Error('Destination changed after approval preflight; no output was written.');
      } else if (fs.existsSync(check.resolved)) throw new Error('Destination appeared after approval preflight; no output was written.');
      // Persist the pre-mutation snapshot after the final preflight and before
      // publishing the output to its protected destination.
      recordFileWrite(task, check.resolved, bytes, previous);
      if (check.exists) await fs.promises.rename(tmp, check.resolved);
      else {
        try { await fs.promises.link(tmp, check.resolved); }
        catch (linkErr) {
          if (linkErr.code !== 'EPERM' && linkErr.code !== 'EXDEV') throw linkErr;
          await fs.promises.copyFile(tmp, check.resolved, fs.constants.COPYFILE_EXCL);
        }
        await fs.promises.unlink(tmp);
      }
      const verified = (await fs.promises.readFile(check.resolved)).equals(bytes);
      if (!verified) throw new Error('Generated report failed disk verification.');
      audit(task, 'generate_report', 'completed', rel(check.resolved));
      return { path: rel(check.resolved), format: ext.slice(1), bytes: bytes.length, verified };
      } finally { if (fs.existsSync(tmp)) await fs.promises.unlink(tmp).catch(() => {}); }
      });
    },
    async create_spreadsheet(args, options = {}) {
      validateInput('create_spreadsheet', args);
      const initialTarget = safePath(args.path);
      return withPathLocks([initialTarget, path.dirname(initialTarget)], async () => {
      const check = assertWritableTarget(task, args.path, options); if (check.approval) return check;
      audit(task, 'create_spreadsheet', 'intent', rel(check.resolved));
      if (!fs.existsSync(path.dirname(check.resolved))) {
        const parentCheck = checkPathPermission('WRITE', path.dirname(args.path).replace(/\\/g, '/'), task.grants, { allowExistingDir: true, actionPermission: 'create' });
        if (!parentCheck.allowed) throw new Error(parentCheck.reasonEn || 'Creating the output folder is not allowed.');
      }
      const workbook = new ExcelJS.Workbook(); workbook.creator = 'FlowPack'; workbook.created = new Date();
      for (const definition of args.sheets) {
        if (workbook.getWorksheet(definition.name)) throw new Error(`Worksheet name is duplicated: ${definition.name}`);
        const sheet = workbook.addWorksheet(definition.name);
        sheet.columns = definition.columns.map((column) => ({ header: column.header, key: column.key, width: column.width || Math.min(40, Math.max(12, column.header.length + 2)) }));
        sheet.getRow(1).font = { bold: true }; sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9F0FF' } };
        for (const suppliedRow of definition.rows) {
          const row = Array.isArray(suppliedRow?.values) ? Object.fromEntries(definition.columns.map((column, index) => [column.key, suppliedRow.values[index]])) : suppliedRow;
          const values = {};
          for (const column of definition.columns) if (row[column.key] !== undefined) {
            const value = row[column.key];
            if (typeof value === 'string' && value.startsWith('=')) {
              if (!/^=(?:SUM|AVERAGE|COUNT|MIN|MAX)\([A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?\)$/i.test(value)) throw new Error('Only basic bounded SUM, AVERAGE, COUNT, MIN or MAX formulas over cell ranges are allowed.');
              values[column.key] = { formula: value.slice(1) };
            } else if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) values[column.key] = value;
            else throw new Error('Spreadsheet cell values must be strings, numbers, booleans or null.');
          }
          sheet.addRow(values);
        }
      }
      const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
      if (bytes.length > 10 * 1024 * 1024) throw new Error('Generated spreadsheet exceeds the 10 MB output limit.');
      await fs.promises.mkdir(path.dirname(check.resolved), { recursive: true });
      const previous = check.exists ? await fs.promises.readFile(check.resolved) : null;
      const previousStat = check.exists ? await fs.promises.stat(check.resolved) : null;
      const tmp = `${check.resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
      await fs.promises.writeFile(tmp, bytes, { flag: 'wx' });
      const finalCheck = assertWritableTarget(task, args.path, options);
      if (finalCheck.approval) return finalCheck;
      if (finalCheck.exists !== check.exists || resolveRealPath(finalCheck.resolved) !== resolveRealPath(check.resolved) || resolveRealPath(path.dirname(finalCheck.resolved)) !== resolveRealPath(path.dirname(check.resolved))) throw new Error('Output permissions or destination changed during spreadsheet generation.');
      if (check.exists) {
        const currentStat = await fs.promises.stat(check.resolved);
        if (currentStat.dev !== previousStat.dev || currentStat.ino !== previousStat.ino || currentStat.size !== previousStat.size || currentStat.mtimeMs !== previousStat.mtimeMs || !(await fs.promises.readFile(check.resolved)).equals(previous)) throw new Error('Destination changed while generating the spreadsheet; no output was written.');
      } else if (fs.existsSync(check.resolved)) throw new Error('Destination appeared while generating the spreadsheet; no output was written.');
      recordFileWrite(task, check.resolved, bytes, previous);
      if (check.exists) await fs.promises.rename(tmp, check.resolved);
      else {
        try { await fs.promises.link(tmp, check.resolved); }
        catch (linkErr) {
          if (linkErr.code !== 'EPERM' && linkErr.code !== 'EXDEV') throw linkErr;
          await fs.promises.copyFile(tmp, check.resolved, fs.constants.COPYFILE_EXCL);
        }
        await fs.promises.unlink(tmp);
      }
      const verifyWorkbook = new ExcelJS.Workbook(); await verifyWorkbook.xlsx.load(await fs.promises.readFile(check.resolved));
      if (verifyWorkbook.worksheets.length !== args.sheets.length) throw new Error('Generated workbook failed worksheet verification.');
      audit(task, 'create_spreadsheet', 'completed', rel(check.resolved));
      return { path: rel(check.resolved), bytes: bytes.length, worksheets: verifyWorkbook.worksheets.map((sheet) => sheet.name), verified: true };
      } finally { if (fs.existsSync(tmp)) await fs.promises.unlink(tmp).catch(() => {}); }
      });
    },
    async drive_list_files(args) {
      const parsed = validateInput('drive_list_files', args);
      const userIdCheck = UUID.safeParse(task.authUserId);
      if (!userIdCheck.success) throw Object.assign(new Error('Authenticated user context is required for Google Drive tools.'), { code: 'AUTH_REQUIRED' });
      const driveServiceFactory = toolOptions.driveServiceFactory || task.driveServiceFactory;
      const driveService = typeof driveServiceFactory === 'function'
        ? driveServiceFactory(userIdCheck.data)
        : new GoogleDriveService({ userId: userIdCheck.data });
      return driveService.listFiles(parsed);
    },
    async drive_search_files(args) {
      const parsed = validateInput('drive_search_files', args);
      const userIdCheck = UUID.safeParse(task.authUserId);
      if (!userIdCheck.success) throw Object.assign(new Error('Authenticated user context is required for Google Drive tools.'), { code: 'AUTH_REQUIRED' });
      const driveServiceFactory = toolOptions.driveServiceFactory || task.driveServiceFactory;
      const driveService = typeof driveServiceFactory === 'function'
        ? driveServiceFactory(userIdCheck.data)
        : new GoogleDriveService({ userId: userIdCheck.data });
      return driveService.searchFiles(parsed);
    },
    async drive_download_file(args, options = {}) {
      const parsed = validateInput('drive_download_file', args);
      const userIdCheck = UUID.safeParse(task.authUserId);
      if (!userIdCheck.success) throw Object.assign(new Error('Authenticated user context is required for Google Drive tools.'), { code: 'AUTH_REQUIRED' });
      const initialTarget = safePath(parsed.destination);
      return withPathLocks([initialTarget, path.dirname(initialTarget)], async () => {
        const check = assertWritableTarget(task, parsed.destination, { ...options, actionPermission: 'write' });
        if (check.approval) return check;
        audit(task, 'drive_download_file', 'intent', rel(check.resolved));
        if (!fs.existsSync(path.dirname(check.resolved))) {
          const parentCheck = checkPathPermission('WRITE', path.dirname(parsed.destination).replace(/\\/g, '/'), task.grants, { allowExistingDir: true, actionPermission: 'create' });
          if (!parentCheck.allowed) throw new Error(parentCheck.reasonEn || 'Creating the destination folder is not allowed.');
        }
        const driveServiceFactory = toolOptions.driveServiceFactory || task.driveServiceFactory;
        const driveService = typeof driveServiceFactory === 'function'
          ? driveServiceFactory(userIdCheck.data)
          : new GoogleDriveService({ userId: userIdCheck.data });
        const download = await driveService.downloadFile(parsed.fileId, { format: parsed.format });
        const bytes = download.buffer;
        await fs.promises.mkdir(path.dirname(check.resolved), { recursive: true });
        const previous = check.exists ? await fs.promises.readFile(check.resolved) : null;
        const previousStat = check.exists ? await fs.promises.stat(check.resolved) : null;
        const tmp = `${check.resolved}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
          await fs.promises.writeFile(tmp, bytes, { flag: 'wx' });
          const finalCheck = assertWritableTarget(task, parsed.destination, { ...options, actionPermission: 'write' });
          if (finalCheck.approval) return finalCheck;
          if (finalCheck.exists !== check.exists || resolveRealPath(finalCheck.resolved) !== resolveRealPath(check.resolved) || resolveRealPath(path.dirname(finalCheck.resolved)) !== resolveRealPath(path.dirname(check.resolved))) {
            throw new Error('Output permissions or destination changed during Google Drive download.');
          }
          if (check.exists) {
            const currentStat = await fs.promises.stat(check.resolved);
            if (currentStat.dev !== previousStat.dev || currentStat.ino !== previousStat.ino || currentStat.size !== previousStat.size || currentStat.mtimeMs !== previousStat.mtimeMs || !(await fs.promises.readFile(check.resolved)).equals(previous)) {
              throw new Error('Destination changed after approval preflight; no file was written.');
            }
          } else if (fs.existsSync(check.resolved)) {
            throw new Error('Destination appeared after approval preflight; no file was written.');
          }
          recordFileWrite(task, check.resolved, bytes, previous);
          if (check.exists) await fs.promises.rename(tmp, check.resolved);
          else {
            try { await fs.promises.link(tmp, check.resolved); }
            catch (linkErr) {
              if (linkErr.code !== 'EPERM' && linkErr.code !== 'EXDEV') throw linkErr;
              await fs.promises.copyFile(tmp, check.resolved, fs.constants.COPYFILE_EXCL);
            }
            await fs.promises.unlink(tmp);
          }
          const verified = (await fs.promises.readFile(check.resolved)).equals(bytes);
          if (!verified) throw new Error('Downloaded Google Drive file failed disk verification.');
          audit(task, 'drive_download_file', 'completed', rel(check.resolved));
          return {
            path: rel(check.resolved),
            fileId: download.metadata.id,
            driveName: download.metadata.name,
            mimeType: download.contentType,
            bytes: download.size,
            exportedFormat: download.exportedFormat,
            verified
          };
        } finally { if (fs.existsSync(tmp)) await fs.promises.unlink(tmp).catch(() => {}); }
      });
    }
  };
}

module.exports = { createAgentTools, validateInput, TOOL_INPUT_SCHEMAS, MAX_READ_BYTES, MAX_DOCUMENT_BYTES, MAX_RESULTS, recordPendingAuditFailures };
