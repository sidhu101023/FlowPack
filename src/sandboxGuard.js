const fs = require('fs');
const path = require('path');
const { isAdditionalProtectedResource } = require('./protectedResourceConfig');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SANDBOX_ROOT = path.resolve(PROJECT_ROOT, 'sandbox_demo');
const PROTECTED_OUTSIDE_DIR = path.resolve(SANDBOX_ROOT, 'protected_outside');
const WORKSPACE_ROOT = path.resolve(PROJECT_ROOT, process.env.WORKSPACE_ROOT || 'user_workspace');
const INTERNAL_ROOT = path.resolve(PROJECT_ROOT);
const PROTECTED_SEGMENTS = new Set(['.git', 'node_modules', '.flowpack-trash', '.ssh']);
const PROTECTED_SECRET_NAMES = new Set(['.env', '.npmrc', '.pypirc', '.netrc', 'credentials', 'credentials.json', 'service-account.json', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const PROTECTED_SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk']);
const WORKSPACE_ACTIONS = Object.freeze(['read', 'write', 'create', 'move', 'copy', 'delete', 'rename', 'execute_workflow', 'generate_document']);
const realWorkspaceRoot = resolveRealPath(WORKSPACE_ROOT);
const realProjectRoot = resolveRealPath(PROJECT_ROOT);
const userHomeRoot = process.env.USERPROFILE || process.env.HOME || '';
if (path.resolve(realWorkspaceRoot) === path.parse(realWorkspaceRoot).root || isPathWithin(realProjectRoot, realWorkspaceRoot) || (userHomeRoot && path.resolve(realWorkspaceRoot).toLowerCase() === path.resolve(userHomeRoot).toLowerCase())) {
  throw new Error('WORKSPACE_ROOT must be a dedicated folder, not a drive root, the FlowPack project, or your home folder.');
}

/**
 * Checks whether `childPath` is equal to or nested inside `parentPath`.
 * Case-insensitive on Windows to avoid casing bypasses.
 */
function isPathWithin(childPath, parentPath) {
  const resolvedChild = path.resolve(childPath);
  const resolvedParent = path.resolve(parentPath);
  const childCmp = process.platform === 'win32' ? resolvedChild.toLowerCase() : resolvedChild;
  const parentCmp = process.platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent;

  if (childCmp === parentCmp) return true;
  const rel = path.relative(parentCmp, childCmp);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves the nearest existing ancestor via fs.realpathSync to prevent symlink/junction escapes.
 */
function resolveRealPath(targetPath) {
  const absolute = path.resolve(targetPath);
  const missingParts = [];
  let cursor = absolute;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }

  let realBase = cursor;
  try {
    if (fs.existsSync(cursor)) {
      realBase = fs.realpathSync(cursor);
    }
  } catch {
    realBase = cursor;
  }

  return path.resolve(realBase, ...missingParts);
}

/**
 * Maps virtual/relative workflow folder tokens into absolute paths inside SANDBOX_ROOT.
 */
function resolveDeclaredPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return null;
  }

  const normalized = rawPath.trim().replace(/\\/g, '/');

  const aliasMap = {
    '~/Demo/Raw_Files': 'messy_inputs',
    '~/Demo/Final_Submission': 'output_submission',
    '~/Demo/Weekly_Reports': 'output_reports',
    '~/Demo/New_Repo': 'output_repo',
    'sandbox_demo': '',
    './sandbox_demo': ''
  };

  if (normalized === 'workspace') return WORKSPACE_ROOT;
  if (normalized.startsWith('workspace/')) return path.resolve(WORKSPACE_ROOT, normalized.slice('workspace/'.length));

  if (aliasMap[normalized] !== undefined) {
    return path.resolve(SANDBOX_ROOT, aliasMap[normalized]);
  }

  for (const [prefix, targetSubdir] of Object.entries(aliasMap)) {
    if (prefix && normalized.startsWith(prefix + '/')) {
      const rest = normalized.slice(prefix.length + 1);
      return path.resolve(SANDBOX_ROOT, targetSubdir, rest);
    }
  }

  if (normalized.startsWith('sandbox_demo/')) {
    return path.resolve(SANDBOX_ROOT, normalized.slice('sandbox_demo/'.length));
  }
  if (normalized.startsWith('./sandbox_demo/')) {
    return path.resolve(SANDBOX_ROOT, normalized.slice('./sandbox_demo/'.length));
  }

  if (path.isAbsolute(rawPath)) {
    return path.resolve(rawPath);
  }

  return path.resolve(SANDBOX_ROOT, rawPath);
}

function validatePathComponents(rawPath) {
  const normalized = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const parts = normalized.split('/').filter((part) => part && !/^[a-z]:$/i.test(part));
  for (const part of parts) {
    if (part === '.' || part === '..') { if (part === '..') return { allowed: false, reason: 'Path traversal components are not allowed.' }; continue; }
    if (/[<>:"|?*\x00-\x1f]/.test(part) || /[ .]$/.test(part)) return { allowed: false, reason: 'Path contains invalid or ambiguous filename characters.' };
    const base = part.split('.')[0].toUpperCase();
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) return { allowed: false, reason: 'Path contains a reserved Windows filename.' };
  }
  return { allowed: true };
}

function isProtectedResource(candidatePath, operation = 'READ') {
  const resolved = resolveRealPath(candidatePath);
  const inSandbox = isPathWithin(resolved, resolveRealPath(SANDBOX_ROOT));
  const inWorkspace = isPathWithin(resolved, resolveRealPath(WORKSPACE_ROOT));
  if (isPathWithin(resolved, resolveRealPath(PROTECTED_OUTSIDE_DIR))) return { protected: true, reason: 'BLOCKED: The protected outside workspace is denied.' };
  if (isPathWithin(resolved, INTERNAL_ROOT) && !inSandbox && !inWorkspace) return { protected: true, reason: 'BLOCKED: FlowPack application and internal storage paths are protected.' };
  const additionalRule = isAdditionalProtectedResource(resolved);
  if (additionalRule) return { protected: true, reason: additionalRule };
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (PROTECTED_SEGMENTS.has(lower)) return { protected: true, reason: 'BLOCKED: Application and credential directories are protected.' };
    if (PROTECTED_SECRET_NAMES.has(lower)) return { protected: true, reason: 'BLOCKED: Credential and secret files are protected.' };
    if (lower.startsWith('.env.') && lower !== '.env.example') return { protected: true, reason: 'BLOCKED: Environment secret files are protected.' };
    if (PROTECTED_SECRET_EXTENSIONS.has(path.extname(lower))) return { protected: true, reason: 'BLOCKED: Private key and credential files are protected.' };
  }
  return { protected: false };
}

function checkExplicitActionPermission(action, rawGrants = {}) {
  if (!action) return { allowed: true };
  const policy = rawGrants.actionPermissions || rawGrants.permissions;
  if (!policy || typeof policy !== 'object') return { allowed: true, legacy: true };
  const allowed = policy[action] === true;
  return { allowed, reason: allowed ? null : `The installed workspace policy does not allow ${action}.` };
}

function defaultActionPermissions(grants = {}) {
  const reads = grants.READ || grants.readPaths || [];
  const writes = grants.WRITE || grants.writePaths || [];
  return { read: reads.length > 0, write: writes.length > 0, create: writes.length > 0, move: false, copy: false, delete: false, rename: false, execute_workflow: true, generate_document: false };
}

function validateActionPermissions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { allowed: false, reason: 'actionPermissions must be an explicit permission object.' };
  const keys = Object.keys(value);
  if (keys.some((key) => !WORKSPACE_ACTIONS.includes(key)) || WORKSPACE_ACTIONS.some((key) => typeof value[key] !== 'boolean')) return { allowed: false, reason: 'actionPermissions must contain only the nine supported permissions as booleans.' };
  return { allowed: true, value: Object.fromEntries(WORKSPACE_ACTIONS.map((key) => [key, value[key]])) };
}

/**
 * Normalizes grant structures from ./data/installed.json so both
 * { READ, WRITE, ALLOWED_DELETE_PREFIXES } and { readPaths, writePaths, deletePaths } work seamlessly.
 */
function normalizeGrants(grants = {}) {
  const readPaths = grants.READ || grants.readPaths || [];
  const writePaths = grants.WRITE || grants.writePaths || [];
  const deletePrefixes = grants.ALLOWED_DELETE_PREFIXES || grants.deletePaths || [];
  return {
    readPaths,
    writePaths,
    deletePrefixes,
    requireApprovalForOverwrite: grants.requireApprovalForOverwrite !== false,
    requireApprovalForDelete: grants.requireApprovalForDelete !== false
  };
}

/**
 * Strict path-resolver & permission guard invoked before EVERY file read, write, rename, overwrite, or delete.
 * Throws or returns BLOCKED on any violation without mutating disk.
 */
function checkPathPermission(operation, targetPath, rawGrants, options = {}) {
  const op = String(operation || '').toUpperCase();
  const validOps = ['READ', 'WRITE', 'RENAME', 'DELETE', 'OVERWRITE'];
  if (!validOps.includes(op)) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_INVALID_OPERATION',
      resolvedPath: String(targetPath || ''),
      reasonEn: `BLOCKED: Unsupported file operation "${operation}".`,
      reasonMr: `अवरोधित: अवैध फाइल क्रिया "${operation}" नाकारली गेली.`
    };
  }

  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_INVALID_PATH',
      resolvedPath: String(targetPath || ''),
      reasonEn: 'BLOCKED: Target path is empty or contains invalid characters.',
      reasonMr: 'अवरोधित: लक्ष्य फाइल मार्ग रिकामा किंवा अवैध आहे.'
    };
  }

  const componentCheck = validatePathComponents(targetPath);
  if (!componentCheck.allowed) return { allowed: false, blocked: true, requiresApproval: false, code: 'BLOCKED_INVALID_PATH_COMPONENT', resolvedPath: String(targetPath), reasonEn: componentCheck.reason, reasonMr: componentCheck.reason };

  // Block UNC network paths or raw Windows device paths immediately
  if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_NETWORK_PATH',
      resolvedPath: targetPath,
      reasonEn: `BLOCKED: Network/UNC path outside sandbox (${targetPath}).`,
      reasonMr: `अवरोधित: सँडबॉक्स बाहेरील नेटवर्क मार्ग रोखला (${targetPath}).`
    };
  }

  const candidatePath = resolveDeclaredPath(targetPath);
  if (!candidatePath) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_UNRESOLVED_PATH',
      resolvedPath: String(targetPath),
      reasonEn: 'BLOCKED: Could not resolve target path.',
      reasonMr: 'अवरोधित: लक्ष्य मार्ग तपासता आला नाही.'
    };
  }

  const realCandidate = resolveRealPath(candidatePath);
  const realSandbox = resolveRealPath(SANDBOX_ROOT);
  const realProtectedOutside = resolveRealPath(PROTECTED_OUTSIDE_DIR);

  const defaultAction = { READ: 'read', WRITE: 'write', RENAME: 'write', DELETE: 'delete', OVERWRITE: 'write' }[op];
  for (const permissionName of new Set([defaultAction, options.actionPermission].filter(Boolean))) {
    const actionPermission = checkExplicitActionPermission(permissionName, rawGrants || {});
    if (!actionPermission.allowed) return { allowed: false, blocked: true, requiresApproval: false, code: 'BLOCKED_ACTION_PERMISSION', resolvedPath: realCandidate, reasonEn: actionPermission.reason, reasonMr: actionPermission.reason };
  }
  const protectedCheck = isProtectedResource(realCandidate, op);
  if (protectedCheck.protected) return { allowed: false, blocked: true, requiresApproval: false, code: 'BLOCKED_PROTECTED_RESOURCE', resolvedPath: realCandidate, reasonEn: protectedCheck.reason, reasonMr: protectedCheck.reason };

  // 1. Stay inside either the demo sandbox or the explicitly configured workspace.
  const realWorkspace = resolveRealPath(WORKSPACE_ROOT);
  if (!isPathWithin(realCandidate, realSandbox) && !isPathWithin(realCandidate, realWorkspace)) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_OUTSIDE_SANDBOX',
      resolvedPath: realCandidate,
      reasonEn: `BLOCKED: Path escapes ./sandbox_demo/ (${realCandidate}). No disk mutation performed.`,
      reasonMr: `अवरोधित: मार्ग ./sandbox_demo/ सीमेबाहेर आहे (${realCandidate}). डिस्कवर कोणताही बदल झाला नाही.`
    };
  }

  // 2. Explicitly quarantine protected_outside/ even within ./sandbox_demo/
  if (isPathWithin(realCandidate, realProtectedOutside)) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      code: 'BLOCKED_PROTECTED_OUTSIDE',
      resolvedPath: realCandidate,
      reasonEn: `BLOCKED: "${path.relative(realSandbox, realCandidate)}" is inside protected_outside/ and outside declared grants.`,
      reasonMr: `अवरोधित: "${path.relative(realSandbox, realCandidate)}" हा मार्ग protected_outside/ मध्ये असून परवानगीच्या बाहेर आहे.`
    };
  }

  const grants = normalizeGrants(rawGrants);
  const readDirs = grants.readPaths.map(resolveDeclaredPath).filter(Boolean).map(resolveRealPath);
  const writeDirs = grants.writePaths.map(resolveDeclaredPath).filter(Boolean).map(resolveRealPath);
  const deleteDirs = grants.deletePrefixes.map(resolveDeclaredPath).filter(Boolean).map(resolveRealPath);

  const inRead = readDirs.some((dir) => isPathWithin(realCandidate, dir));
  const inWrite = writeDirs.some((dir) => isPathWithin(realCandidate, dir));
  const inAllowedDelete = deleteDirs.some((dir) => isPathWithin(realCandidate, dir));

  if (op === 'READ') {
    if (!inRead && !inWrite) {
      return {
        allowed: false,
        blocked: true,
        requiresApproval: false,
        code: 'BLOCKED_READ_GRANT',
        resolvedPath: realCandidate,
        reasonEn: `BLOCKED: READ denied for "${realCandidate}" (not in installed READ/WRITE grants).`,
        reasonMr: `अवरोधित: "${realCandidate}" साठी वाचन (READ) परवानगी नाही.`
      };
    }
    return { allowed: true, blocked: false, requiresApproval: false, resolvedPath: realCandidate };
  }

  if (op === 'WRITE' || op === 'RENAME') {
    if (!inWrite) {
      return {
        allowed: false,
        blocked: true,
        requiresApproval: false,
        code: 'BLOCKED_WRITE_GRANT',
        resolvedPath: realCandidate,
        reasonEn: `BLOCKED: ${op} denied for "${realCandidate}" (outside installed WRITE grants).`,
        reasonMr: `अवरोधित: "${realCandidate}" साठी ${op} परवानगी नाही.`
      };
    }
    if (fs.existsSync(realCandidate) && !options.allowExistingDir) {
      const stat = fs.statSync(realCandidate);
      if (stat.isFile()) {
        return checkPathPermission('OVERWRITE', realCandidate, rawGrants, options);
      }
    }
    return { allowed: true, blocked: false, requiresApproval: false, resolvedPath: realCandidate };
  }

  if (op === 'OVERWRITE') {
    if (!inWrite) {
      return {
        allowed: false,
        blocked: true,
        requiresApproval: false,
        code: 'BLOCKED_OVERWRITE_GRANT',
        resolvedPath: realCandidate,
        reasonEn: `BLOCKED: OVERWRITE denied for "${realCandidate}" (outside installed WRITE grants).`,
        reasonMr: `अवरोधित: "${realCandidate}" वर ओव्हरराइट परवानगी नाही.`
      };
    }
    if (grants.requireApprovalForOverwrite && !options.approved) {
      return {
        allowed: false,
        blocked: false,
        requiresApproval: true,
        code: 'APPROVAL_REQUIRED_OVERWRITE',
        resolvedPath: realCandidate,
        reasonEn: `Overwrite of existing "${path.basename(realCandidate)}" requires explicit user approval.`,
        reasonMr: `अस्तित्वात असलेली "${path.basename(realCandidate)}" फाइल बदलण्यासाठी वापरकर्त्याची परवानगी आवश्यक आहे.`
      };
    }
    return { allowed: true, blocked: false, requiresApproval: false, resolvedPath: realCandidate };
  }

  if (op === 'DELETE') {
    if (!inAllowedDelete) {
      return {
        allowed: false,
        blocked: true,
        requiresApproval: false,
        code: 'BLOCKED_DELETE_OUTSIDE_GRANTS',
        resolvedPath: realCandidate,
        reasonEn: `BLOCKED: DELETE denied for "${realCandidate}" (outside ALLOWED_DELETE_PREFIXES).`,
        reasonMr: `अवरोधित: "${realCandidate}" हटवणे नाकारले (परवानगी दिलेल्या मर्यादेबाहेर).`
      };
    }
    if (grants.requireApprovalForDelete && !options.approved) {
      return {
        allowed: false,
        blocked: false,
        requiresApproval: true,
        code: 'APPROVAL_REQUIRED_DELETE',
        resolvedPath: realCandidate,
        reasonEn: `Deleting "${path.basename(realCandidate)}" requires explicit user approval.`,
        reasonMr: `"${path.basename(realCandidate)}" हटवण्यासाठी वापरकर्त्याची परवानगी आवश्यक आहे.`
      };
    }
    return { allowed: true, blocked: false, requiresApproval: false, resolvedPath: realCandidate };
  }

  return {
    allowed: false,
    blocked: true,
    requiresApproval: false,
    code: 'BLOCKED',
    resolvedPath: realCandidate,
    reasonEn: 'BLOCKED: Operation denied by sandbox guard.',
    reasonMr: 'अवरोधित: सँडबॉक्स गार्डने क्रिया नाकारली.'
  };
}

/**
 * Throws a structured BLOCKED error whenever checkPathPermission denies access.
 */
function assertPathPermission(operation, targetPath, rawGrants, options = {}) {
  const check = checkPathPermission(operation, targetPath, rawGrants, options);
  if (!check.allowed) {
    const err = new Error(check.reasonEn);
    err.name = check.requiresApproval ? 'ApprovalRequiredError' : 'BlockedActionError';
    err.code = check.requiresApproval ? check.code : 'BLOCKED';
    err.guardCode = check.code;
    err.guardResult = check;
    throw err;
  }
  return check.resolvedPath;
}

/**
 * Guarded filesystem wrapper enforcing path resolution + realpath + grant checks before every FS call,
 * supporting dry-run simulation and exact before/after undo snapshot recording.
 */
function createGuardedFs(grants, { dryRun = false, snapshotEntries = [] } = {}) {
  return {
    check: (op, targetPath, options = {}) => checkPathPermission(op, targetPath, grants, options),

    listDir(dirPath) {
      const resolved = assertPathPermission('READ', dirPath, grants);
      return fs.readdirSync(resolved, { withFileTypes: true });
    },

    readFile(filePath, encoding = 'utf8') {
      const resolved = assertPathPermission('READ', filePath, grants);
      return fs.readFileSync(resolved, encoding);
    },

    ensureDir(dirPath) {
      const resolved = assertPathPermission('WRITE', dirPath, grants, { allowExistingDir: true });
      if (dryRun) return resolved;
      if (!fs.existsSync(resolved)) {
        fs.mkdirSync(resolved, { recursive: true });
        snapshotEntries.push({
          action: 'MKDIR',
          beforePath: null,
          afterPath: resolved,
          existedBefore: false
        });
      }
      return resolved;
    },

    writeFile(filePath, content, options = {}) {
      const candidate = resolveDeclaredPath(filePath) || '';
      const exists = candidate ? fs.existsSync(candidate) : false;
      const op = exists ? 'OVERWRITE' : 'WRITE';
      const resolved = assertPathPermission(op, filePath, grants, options);

      if (dryRun) {
        return { resolved, overwritten: exists, dryRun: true };
      }

      const parent = path.dirname(resolved);
      if (!fs.existsSync(parent)) {
        fs.mkdirSync(parent, { recursive: true });
        snapshotEntries.push({
          action: 'MKDIR',
          beforePath: null,
          afterPath: parent,
          existedBefore: false
        });
      }

      const beforeContentBase64 = exists ? fs.readFileSync(resolved).toString('base64') : null;
      const afterContentBase64 = Buffer.isBuffer(content)
        ? content.toString('base64')
        : Buffer.from(String(content), 'utf8').toString('base64');

      snapshotEntries.push({
        action: exists ? 'OVERWRITE' : 'WRITE',
        beforePath: exists ? resolved : null,
        afterPath: resolved,
        existedBefore: exists,
        beforeContentBase64,
        afterContentBase64
      });

      fs.writeFileSync(resolved, content);
      return { resolved, overwritten: exists };
    },

    copyAndRename(srcPath, destPath, options = {}) {
      const resolvedSrc = assertPathPermission('READ', srcPath, grants);
      const candidateDest = resolveDeclaredPath(destPath) || '';
      const existsDest = candidateDest ? fs.existsSync(candidateDest) : false;
      const op = existsDest ? 'OVERWRITE' : 'RENAME';
      const resolvedDest = assertPathPermission(op, destPath, grants, options);

      if (dryRun) {
        return { resolvedSrc, resolvedDest, overwritten: existsDest, dryRun: true };
      }

      const parent = path.dirname(resolvedDest);
      if (!fs.existsSync(parent)) {
        fs.mkdirSync(parent, { recursive: true });
        snapshotEntries.push({
          action: 'MKDIR',
          beforePath: null,
          afterPath: parent,
          existedBefore: false
        });
      }

      const beforeContentBase64 = existsDest ? fs.readFileSync(resolvedDest).toString('base64') : null;
      const afterContentBase64 = fs.readFileSync(resolvedSrc).toString('base64');

      snapshotEntries.push({
        action: existsDest ? 'OVERWRITE' : 'RENAME',
        beforePath: resolvedSrc,
        afterPath: resolvedDest,
        existedBefore: existsDest,
        beforeContentBase64,
        afterContentBase64
      });

      fs.copyFileSync(resolvedSrc, resolvedDest);
      return { resolvedSrc, resolvedDest, overwritten: existsDest };
    },

    deleteFile(filePath, options = {}) {
      const resolved = assertPathPermission('DELETE', filePath, grants, options);
      if (dryRun) {
        return { resolved, dryRun: true };
      }
      if (fs.existsSync(resolved)) {
        const beforeContentBase64 = fs.readFileSync(resolved).toString('base64');
        snapshotEntries.push({
          action: 'DELETE',
          beforePath: resolved,
          afterPath: null,
          existedBefore: true,
          beforeContentBase64,
          afterContentBase64: null
        });
        fs.unlinkSync(resolved);
      }
      return { resolved };
    }
  };
}

/**
 * Restores exact pre-run state from ./data/snapshots/<runId>.json entries in reverse order.
 */
function executeUndoActions(snapshotEntries = []) {
  const realSandbox = resolveRealPath(SANDBOX_ROOT);
  const realWorkspace = resolveRealPath(WORKSPACE_ROOT);
  const realProtected = resolveRealPath(PROTECTED_OUTSIDE_DIR);
  const reverted = [];
  const skipped = (entry, reason) => reverted.push(`Skipped recovery for ${path.basename(entry.afterPath || entry.beforePath || 'unknown')}: ${reason}`);
  const bytesMatch = (filePath, expectedBase64) => {
    if (!expectedBase64 || !fs.existsSync(filePath)) return false;
    try { return fs.readFileSync(filePath).equals(Buffer.from(expectedBase64, 'base64')); } catch { return false; }
  };
  const restoreWithoutOverwrite = (filePath, data) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const handle = fs.openSync(filePath, 'wx');
    try { fs.writeFileSync(handle, data); } finally { fs.closeSync(handle); }
  };

  for (let i = snapshotEntries.length - 1; i >= 0; i--) {
    const entry = snapshotEntries[i];
    const targetPath = entry.afterPath || entry.beforePath;
    if (!targetPath) continue;

    const resolvedTarget = path.resolve(targetPath);
    const realTarget = resolveRealPath(resolvedTarget);
    const protectedTarget = entry.beforePath || resolvedTarget;
    if ((!isPathWithin(realTarget, realSandbox) && !isPathWithin(realTarget, realWorkspace)) || isPathWithin(realTarget, realProtected) || isProtectedResource(protectedTarget, 'WRITE').protected) {
      skipped(entry, 'target is outside the permitted recovery scope.');
      continue;
    }

    if (entry.action === 'MKDIR') {
      if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
        if (fs.readdirSync(resolvedTarget).length === 0) {
          fs.rmdirSync(resolvedTarget);
          reverted.push(`Removed created directory ${path.relative(SANDBOX_ROOT, resolvedTarget)}`);
        } else skipped(entry, 'directory contains files added after execution.');
      }
    } else if (['AGENT_MOVE', 'AGENT_MOVE_OVERWRITE'].includes(entry.action) && entry.beforePath && entry.afterPath) {
      const expectedMoved = entry.sourceContentBase64 || entry.beforeContentBase64;
      if (!fs.existsSync(entry.afterPath) || !fs.statSync(entry.afterPath).isFile()) { skipped(entry, 'moved file is missing.'); continue; }
      if (!bytesMatch(entry.afterPath, expectedMoved)) { skipped(entry, 'moved file has newer or different contents.'); continue; }
      if (fs.existsSync(entry.beforePath)) { skipped(entry, 'original source path now contains a file.'); continue; }
      try {
        restoreWithoutOverwrite(entry.beforePath, Buffer.from(entry.sourceContentBase64 || entry.beforeContentBase64 || '', 'base64'));
        if (entry.action === 'AGENT_MOVE_OVERWRITE') {
          const priorDestination = Buffer.from(entry.beforeContentBase64 || '', 'base64');
          const temp = `${entry.afterPath}.${process.pid}.${crypto.randomUUID()}.undo-tmp`;
          fs.writeFileSync(temp, priorDestination, { flag: 'wx' });
          if (!bytesMatch(entry.afterPath, expectedMoved)) { fs.unlinkSync(temp); skipped(entry, 'destination changed during recovery.'); continue; }
          fs.renameSync(temp, entry.afterPath);
        } else fs.unlinkSync(entry.afterPath);
        reverted.push(`Restored moved file ${path.relative(SANDBOX_ROOT, entry.beforePath)}`);
      } catch (error) { skipped(entry, error.code === 'EEXIST' ? 'original source path was recreated.' : 'recovery operation failed.'); }
    } else if (entry.action === 'DELETE' && entry.existedBefore) {
      if (fs.existsSync(resolvedTarget)) { skipped(entry, 'a file now exists at the deleted path.'); continue; }
      try { restoreWithoutOverwrite(resolvedTarget, Buffer.from(entry.beforeContentBase64 || '', 'base64')); reverted.push(`Restored deleted file ${path.relative(SANDBOX_ROOT, resolvedTarget)}`); }
      catch { skipped(entry, 'restore destination was recreated.'); }
    } else if (entry.existedBefore && entry.beforeContentBase64 !== null) {
      if (!bytesMatch(resolvedTarget, entry.afterContentBase64)) { skipped(entry, 'file changed after the workflow wrote it.'); continue; }
      const temp = `${resolvedTarget}.${process.pid}.${crypto.randomUUID()}.undo-tmp`;
      try { fs.writeFileSync(temp, Buffer.from(entry.beforeContentBase64, 'base64'), { flag: 'wx' }); if (!bytesMatch(resolvedTarget, entry.afterContentBase64)) { fs.unlinkSync(temp); skipped(entry, 'file changed during recovery.'); continue; } fs.renameSync(temp, resolvedTarget); reverted.push(`Restored previous version of ${path.relative(SANDBOX_ROOT, resolvedTarget)}`); }
      catch { if (fs.existsSync(temp)) fs.unlinkSync(temp); skipped(entry, 'recovery operation failed.'); }
    } else if (!entry.existedBefore && entry.afterPath) {
      if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile() && bytesMatch(resolvedTarget, entry.afterContentBase64)) {
        fs.unlinkSync(resolvedTarget);
        reverted.push(`Removed created file ${path.relative(SANDBOX_ROOT, resolvedTarget)}`);
      } else if (fs.existsSync(resolvedTarget)) skipped(entry, 'created file has newer or different contents.');
    }
  }

  return reverted;
}

module.exports = {
  PROJECT_ROOT,
  SANDBOX_ROOT,
  PROTECTED_OUTSIDE_DIR,
  WORKSPACE_ROOT,
  isPathWithin,
  resolveRealPath,
  resolveDeclaredPath,
  validatePathComponents,
  isProtectedResource,
  checkExplicitActionPermission,
  WORKSPACE_ACTIONS,
  defaultActionPermissions,
  validateActionPermissions,
  normalizeGrants,
  checkPathPermission,
  assertPathPermission,
  createGuardedFs,
  executeUndoActions
};
