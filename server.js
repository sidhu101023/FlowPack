require("dotenv").config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createPackage, parsePackage } = require('./src/workflowPackage');

const { seedAll, seedSandboxFilesystem, WORKFLOWS_DIR } = require('./src/seed');
const {
  SANDBOX_ROOT,
  WORKSPACE_ROOT,
  PROTECTED_OUTSIDE_DIR,
  isPathWithin,
  resolveRealPath,
  resolveDeclaredPath,
  validatePathComponents,
  isProtectedResource,
  defaultActionPermissions,
  validateActionPermissions
} = require('./src/sandboxGuard');
const {
  SNAPSHOTS_DIR,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  getRuns,
  reconcileAuditIntents
} = require('./src/storage');
const { getActivePlannerProvider } = require('./src/planner');
const { startAgentTask, startWorkflowAgentTask, answerAgentClarification, confirmAgentContext, rescanAgentContext, generateWorkflowPlanPreview, getValidatedOrganizationPlan, approveValidatedOrganizationPlan, invalidateWorkflowPlanApprovals, executeApprovedOrganizationPlan, cancelOrganizationExecution, recoverOrganizationExecution, keepApprovedOrganizationExecution, undoApprovedOrganizationExecution, reconcileInterruptedOrganizationExecutions, rejectAgentContext, confirmAgentActionPlan, approveAgentTask, denyAgentTask, pauseAgentTask, resumeAgentTask, cancelAgentTask, retryAgentTask } = require('./src/agent');
const { getTask, publicTask } = require('./src/agentMemory');
const { getAgentTasks } = require('./src/storage');
const { checkSupabaseConnection } = require('./src/supabaseClient');
const { optionalSupabaseUser } = require('./src/persistence/authMiddleware');
const accountAuthRoutes = require('./src/auth/accountAuth').router;
const persistenceRoutes = require('./src/routes/persistenceRoutes');
const modelRoutes = require('./src/routes/modelRoutes');
const n8nRoutes = require('./src/routes/n8nRoutes');
const routerRoutes = require('./src/routes/routerRoutes');
const googleRoutes = require('./src/routes/googleRoutes');
const aiRoutes = require('./src/routes/aiRoutes');
const integrationAuthRoutes = require('./src/integrations/integrationAuth').router;
const { getRunSnapshot, appendAuditLedger } = require('./src/storage');
const { executeUndoActions } = require('./src/sandboxGuard');
const { normalizeConfig: normalizeProtectedConfig, saveProtectedResourceConfig, getProtectedResourceConfig } = require('./src/protectedResourceConfig');
const { withStateLocks } = require('./src/pathLocks');
const {
  startWorkflowRun,
  approveRunGate,
  denyRunGate,
  undoRunActions,
  togglePauseRun
} = require('./src/runner');

seedAll({ force: false });

const app = express();
const PORT = Number(process.env.PORT || 3456);
const pendingWorkflowImports = new Map();

app.use(express.json({ limit: '4mb' }));
const apiRateWindows = new Map();
app.use('/api', (req, res, next) => {
  const now = Date.now();
  const sensitive = req.method !== 'GET' && /^\/api\/(?:executions|agent|workflows\/[^/]+\/agent-run|runs(?:\/start|\/[^/]+\/(?:approve|deny|undo|pause))?)/.test(req.originalUrl.split('?')[0]);
  const limit = sensitive ? 40 : 240;
  const windowMs = 60_000;
  const key = `${req.ip || 'local'}:${sensitive ? 'sensitive' : 'general'}`;
  const current = apiRateWindows.get(key);
  const bucket = !current || now - current.startedAt >= windowMs ? { startedAt: now, count: 0 } : current;
  bucket.count += 1; apiRateWindows.set(key, bucket);
  if (apiRateWindows.size > 5000) for (const [entryKey, value] of apiRateWindows) if (now - value.startedAt >= windowMs) apiRateWindows.delete(entryKey);
  if (bucket.count > limit) { res.set('Retry-After', String(Math.max(1, Math.ceil((windowMs - (now - bucket.startedAt)) / 1000)))); return sendApiError(res, 429, 'RATE_LIMITED', 'Too many requests. Try again shortly.'); }
  return next();
});
app.get(['/', '/new-chat'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'new-chat.html'));
});
app.get('/library', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'library.html'));
});
app.get('/my-workflows', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'my-workflows.html'));
});
app.get('/connected-integrations', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'connected-integrations.html'));
});
app.get('/workflow-details', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'workflow-details.html'));
});
app.get('/legacy', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use('/frontend', express.static(path.join(__dirname, 'frontend')));
app.use(express.static(path.join(__dirname, 'frontend')));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/account', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'account.html'));
});
app.get('/login', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'login.html'));
});
app.get('/signup', (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'signup.html'));
});
app.get(['/forgot-password', '/reset-password'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'frontend', 'pages', 'forgot-password.html'));
});
app.use('/api/auth', accountAuthRoutes);
app.use('/api/persistence', persistenceRoutes);
app.use('/api/integrations/n8n', n8nRoutes);
app.use('/api/integrations/auth', integrationAuthRoutes);
app.use('/api/models', modelRoutes);
app.use('/api/router', routerRoutes);
app.use('/api/integrations/google', googleRoutes);
app.use('/api/ai', aiRoutes);
function sendApiError(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

/**
 * Validates imported .flow.json schema and ensures all declared READ/WRITE/DELETE paths
 * resolve strictly inside ./sandbox_demo/ and never touch protected_outside/.
 */
function validateWorkflowPackage(payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, error: 'Workflow package must be a JSON object.' };
  }
  if (!payload.name || typeof payload.name !== 'string' || !payload.name.trim() || payload.name.length > 120) {
    return { valid: false, error: 'Missing required string field: "name".' };
  }
  if (payload.version === undefined) return { valid: false, error: 'Missing required workflow version.' };
  const allowedFields = new Set(['id', 'name', 'version', 'author', 'verified', 'category', 'icon', 'sizeLabel', 'description', 'whatItDoes', 'permissions', 'estimatedManualSeconds', 'sourceFile', 'demoUnsafeCleanupTarget', 'summaryFilename', 'stepsTemplate']);
  if (Object.keys(payload).some((key) => !allowedFields.has(key))) return { valid: false, error: 'Workflow contains unsupported fields or executable content.' };
  if (!payload.permissions || typeof payload.permissions !== 'object' || Array.isArray(payload.permissions)) {
    return { valid: false, error: 'Missing required "permissions" object.' };
  }
  if (payload.version !== undefined && !/^\d+\.\d+(?:\.\d+)?$/.test(String(payload.version))) return { valid: false, error: 'Unsupported workflow version. Use a numeric major.minor[.patch] version.' };
  if (payload.id !== undefined && (typeof payload.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(payload.id))) return { valid: false, error: 'Workflow id must use lowercase letters, numbers and hyphens.' };
  for (const field of ['author', 'category', 'icon', 'sizeLabel', 'description', 'sourceFile', 'summaryFilename', 'demoUnsafeCleanupTarget']) {
    if (payload[field] !== undefined && (typeof payload[field] !== 'string' || payload[field].length > (field === 'description' ? 1200 : 240))) return { valid: false, error: `Invalid or oversized ${field} field.` };
  }
  if (payload.summaryFilename !== undefined && (path.basename(payload.summaryFilename) !== payload.summaryFilename || /[\\/]/.test(payload.summaryFilename) || payload.summaryFilename === '.' || payload.summaryFilename === '..')) return { valid: false, error: 'summaryFilename must be a plain filename.' };
  if (payload.estimatedManualSeconds !== undefined && (!Number.isFinite(Number(payload.estimatedManualSeconds)) || Number(payload.estimatedManualSeconds) < 0 || Number(payload.estimatedManualSeconds) > 86400)) return { valid: false, error: 'estimatedManualSeconds must be between 0 and 86400.' };

  const readPaths = payload.permissions.READ || payload.permissions.readPaths || [];
  const writePaths = payload.permissions.WRITE || payload.permissions.writePaths || [];
  const deletePrefixes = payload.permissions.ALLOWED_DELETE_PREFIXES || payload.permissions.deletePaths || [];

  if (![readPaths, writePaths, deletePrefixes].every((items) => Array.isArray(items) && items.length <= 100)) {
    return { valid: false, error: 'Permissions READ, WRITE, and ALLOWED_DELETE_PREFIXES must be arrays.' };
  }
  for (const [label, values] of [['READ', readPaths], ['WRITE', writePaths], ['ALLOWED_DELETE_PREFIXES', deletePrefixes]]) {
    if (values.some((value) => typeof value !== 'string' || !value.trim() || value.length > 250)) return { valid: false, error: `${label} permissions must contain only bounded non-empty path strings.` };
  }
  if (payload.whatItDoes !== undefined && (!Array.isArray(payload.whatItDoes) || payload.whatItDoes.length > 12 || payload.whatItDoes.some((item) => typeof item !== 'string' || item.length > 400))) return { valid: false, error: 'whatItDoes must be a bounded array of plain text descriptions.' };
  if (payload.stepsTemplate !== undefined && (!Array.isArray(payload.stepsTemplate) || payload.stepsTemplate.length > 30 || payload.stepsTemplate.some((step) => !step || typeof step.key !== 'string' || step.key.length > 80 || typeof step.title !== 'string' || step.title.length > 160 || typeof step.subtitle !== 'string' || step.subtitle.length > 400))) return { valid: false, error: 'stepsTemplate must contain bounded steps with string key, title and subtitle fields.' };
  const allowedPermissionKeys = new Set(['READ', 'WRITE', 'ALLOWED_DELETE_PREFIXES', 'readPaths', 'writePaths', 'deletePaths', 'blockedLabel', 'approvalLabel', 'requireApprovalForOverwrite', 'requireApprovalForDelete', 'actionPermissions']);
  if (Object.keys(payload.permissions).some((key) => !allowedPermissionKeys.has(key))) return { valid: false, error: 'Unsupported permission declaration.' };
  let validatedActionPermissions = null;
  if (payload.permissions.actionPermissions !== undefined) {
    const actionCheck = validateActionPermissions(payload.permissions.actionPermissions);
    if (!actionCheck.allowed) return { valid: false, error: actionCheck.reason };
    validatedActionPermissions = actionCheck.value;
  }
  if (readPaths.length === 0 && writePaths.length === 0) {
    return { valid: false, error: 'Workflow must declare at least one READ or WRITE sandbox path.' };
  }

  const realSandbox = resolveRealPath(SANDBOX_ROOT);
  const realProtected = resolveRealPath(PROTECTED_OUTSIDE_DIR);

  for (const rawPath of [...readPaths, ...writePaths, ...deletePrefixes]) {
    const resolved = resolveDeclaredPath(rawPath);
    if (!resolved) {
      return { valid: false, error: `Invalid permission path "${rawPath}".` };
    }
    const real = resolveRealPath(resolved);
    if (!isPathWithin(real, realSandbox) || isPathWithin(real, realProtected)) {
      return {
        valid: false,
        error: `BLOCKED permission path "${rawPath}": declared permissions must stay inside ./sandbox_demo/ and exclude protected_outside/.`
      };
    }
  }

  return { valid: true, readPaths, writePaths, deletePrefixes, actionPermissions: validatedActionPermissions };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    version: '1.0.0',
    planner: getActivePlannerProvider(),
    sandboxRoot: SANDBOX_ROOT
  });
});

app.get('/api/security/protected-resources', (_req, res) => res.json({ ok: true, config: getProtectedResourceConfig(), mandatoryProtections: true }));
app.put('/api/security/protected-resources', (req, res) => {
  try {
    const config = normalizeProtectedConfig(req.body);
    appendAuditLedger({ event: 'PROTECTED_RESOURCE_CONFIG_UPDATE_INTENT', principalId: 'local-user', directoryRuleCount: config.directories.length, fileRuleCount: config.files.length, extensionRuleCount: config.extensions.length, filenameRuleCount: config.filenamePatterns.length + config.sensitivePatterns.length });
    const saved = saveProtectedResourceConfig(config);
    appendAuditLedger({ event: 'PROTECTED_RESOURCE_CONFIG_UPDATED', principalId: 'local-user', directoryRuleCount: saved.directories.length, fileRuleCount: saved.files.length, extensionRuleCount: saved.extensions.length, filenameRuleCount: saved.filenamePatterns.length + saved.sensitivePatterns.length });
    return res.json({ ok: true, config: saved, mandatoryProtections: true });
  } catch (error) {
    const status = error.statusCode || 500;
    return sendApiError(res, status, error.code || 'PROTECTED_CONFIG_UPDATE_FAILED', status < 500 ? error.message : 'Protected-resource configuration was not updated.');
  }
});
app.post('/api/security/audit/reconcile', (_req, res) => {
  try { return res.json({ ok: true, ...reconcileAuditIntents() }); }
  catch { return sendApiError(res, 500, 'AUDIT_RECONCILIATION_FAILED', 'Audit reconciliation could not be completed.'); }
});

app.get('/api/health/supabase', async (_req, res) => {
  const supabase = await checkSupabaseConnection();
  res.status(supabase.connected ? 200 : 503).json({ ok: supabase.connected, supabase });
});

// GET /api/workflows
app.get('/api/workflows', (_req, res) => {
  const workflows = getWorkflows();
  const installed = getInstalled();
  const installedMap = new Map(installed.map((item) => [item.workflowId, item]));

  const enriched = workflows.map((wf) => {
    const inst = installedMap.get(wf.id) || null;
    return {
      ...wf,
      isInstalled: Boolean(inst),
      installedMeta: inst
    };
  });

  res.json({
    ok: true,
    workflows: enriched,
    installedCount: installed.length,
    libraryCount: enriched.filter((workflow) => !workflow.isInstalled).length,
    libraryWorkflows: enriched.filter((workflow) => !workflow.isInstalled),
    installedWorkflows: enriched.filter((workflow) => workflow.isInstalled),
    planner: getActivePlannerProvider()
  });
});

// Export only the workflow definition. Run records, audit data and local secrets
// are held separately and never enter the portable package.
app.get('/api/workflows/:id/export', async (req, res) => {
  try {
    const workflow = getWorkflows().find((item) => item.id === req.params.id);
    if (!workflow || !getInstalled().some((item) => item.workflowId === req.params.id)) return sendApiError(res, 404, 'WORKFLOW_NOT_INSTALLED', 'Only a workflow installed on this Local Agent can be exported.');
    const result = await createPackage(workflow);
    appendAuditLedger({ event: 'WORKFLOW_EXPORTED', workflowId: workflow.id, workflowVersion: String(workflow.version || '1.0'), packageVersion: result.manifest.packageVersion });
    res.set('Content-Type', 'application/vnd.flowpack.workflow+zip');
    res.set('Content-Disposition', `attachment; filename="${workflow.id}.flowpack"`);
    return res.send(result.bytes);
  } catch { return sendApiError(res, 500, 'WORKFLOW_EXPORT_FAILED', 'Workflow package could not be created.'); }
});

app.post('/api/workflows/import/preview', async (req, res) => {
  try {
    if (typeof req.body?.fileName !== 'string' || typeof req.body?.packageBase64 !== 'string' || req.body.packageBase64.length > 3 * 1024 * 1024) return sendApiError(res, 400, 'INVALID_PACKAGE', 'A bounded package file is required.');
    const bytes = Buffer.from(req.body.packageBase64, 'base64');
    const parsed = await parsePackage(bytes, req.body.fileName);
    const validation = validateWorkflowPackage(parsed.workflow);
    if (!validation.valid) {
      appendAuditLedger({ event: 'WORKFLOW_PACKAGE_REJECTED', action: 'blocked_unsafe_definition', workflowId: parsed.workflow?.id || null, reason: validation.error });
      return sendApiError(res, 400, 'INVALID_WORKFLOW', validation.error);
    }
    const workflows = getWorkflows();
    const existing = workflows.find((workflow) => workflow.id === parsed.workflow.id) || null;
    const previewId = crypto.randomUUID();
    pendingWorkflowImports.set(previewId, { workflow: parsed.workflow, manifest: parsed.manifest, createdAt: Date.now() });
    for (const [id, item] of pendingWorkflowImports) if (Date.now() - item.createdAt > 10 * 60 * 1000) pendingWorkflowImports.delete(id);
    return res.json({ ok: true, previewId, legacy: parsed.legacy, workflow: parsed.workflow, manifest: parsed.manifest, existing: existing ? { name: existing.name, version: existing.version } : null, requiredPermissions: parsed.workflow.permissions });
  } catch (error) {
    appendAuditLedger({ event: 'WORKFLOW_PACKAGE_REJECTED', action: 'blocked_invalid_package', reason: String(error.message || 'Package validation failed.').slice(0, 300) });
    return sendApiError(res, 400, 'PACKAGE_VALIDATION_FAILED', error.message || 'Package validation failed.');
  }
});

app.post('/api/workflows/import/confirm', (req, res) => {
  try {
    const pending = pendingWorkflowImports.get(req.body?.previewId);
    if (!pending || Date.now() - pending.createdAt > 10 * 60 * 1000) return sendApiError(res, 400, 'PREVIEW_EXPIRED', 'Import preview expired. Select the package again.');
    const validation = validateWorkflowPackage(pending.workflow);
    if (!validation.valid) return sendApiError(res, 400, 'INVALID_WORKFLOW', validation.error);
    const workflow = pending.workflow;
    const workflows = getWorkflows();
    const conflictIndex = workflows.findIndex((item) => item.id === workflow.id);
    const installed = getInstalled();
    const installedIndex = installed.findIndex((item) => item.workflowId === workflow.id);
    if (conflictIndex >= 0 && req.body?.replaceExisting !== true) return res.status(409).json({ ok: false, code: 'WORKFLOW_CONFLICT', error: 'A workflow with this ID already exists. Explicit replacement approval is required.', existingVersion: workflows[conflictIndex].version, incomingVersion: workflow.version });
    if (installedIndex >= 0 && req.body?.replaceExisting !== true) return res.status(409).json({ ok: false, code: 'INSTALLED_CONFLICT', error: 'This workflow is already installed. Explicit replacement approval is required.' });
    const custom = req.body?.approvedGrants || {};
    const perms = workflow.permissions || {};
    const readPaths = custom.READ || validation.readPaths;
    const writePaths = custom.WRITE || validation.writePaths;
    const deletePrefixes = custom.ALLOWED_DELETE_PREFIXES || validation.deletePrefixes;
    if (![readPaths, writePaths, deletePrefixes].every((list) => Array.isArray(list) && list.length <= 100 && list.every((value) => typeof value === 'string' && value.length <= 250))) return sendApiError(res, 400, 'INVALID_APPROVED_GRANTS', 'Approved path grants must be bounded arrays of strings.');
    for (const value of [...readPaths, ...writePaths, ...deletePrefixes]) {
      const resolved = resolveDeclaredPath(value);
      const real = resolved && resolveRealPath(resolved);
      if (!real || (!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isProtectedResource(real, 'WRITE').protected) {
        appendAuditLedger({ event: 'WORKFLOW_INSTALL_BLOCKED', action: 'blocked_unsafe_permission_path', workflowId: workflow.id, permissionPath: String(value).slice(0, 200) });
        return sendApiError(res, 403, 'PERMISSION_PATH_BLOCKED', `Permission path is outside the allowed workspace: ${String(value).slice(0, 200)}`);
      }
    }
    const proposed = custom.actionPermissions || validation.actionPermissions || defaultActionPermissions({ READ: readPaths, WRITE: writePaths });
    const checked = validateActionPermissions(proposed);
    if (!checked.allowed) {
      appendAuditLedger({ event: 'WORKFLOW_INSTALL_BLOCKED', action: 'blocked_unsafe_permission', workflowId: workflow.id, reason: checked.reason });
      return sendApiError(res, 400, 'INVALID_ACTION_PERMISSIONS', checked.reason);
    }
    if (checked.value.delete && !deletePrefixes.length) return sendApiError(res, 400, 'INVALID_DELETE_PERMISSION', 'Delete permission requires a declared delete path.');
    const normalized = { ...workflow, importedAt: new Date().toISOString() };
    if (conflictIndex >= 0) workflows.splice(conflictIndex, 1);
    workflows.unshift(normalized);
    const install = { workflowId: normalized.id, installationId: crypto.randomUUID(), installedAt: new Date().toISOString(), lastRunAt: null, status: 'installed', packageVersion: pending.manifest?.packageVersion || 'legacy-json', installedVersion: String(normalized.version || '1.0'), approvedGrants: { READ: readPaths, WRITE: writePaths, ALLOWED_DELETE_PREFIXES: deletePrefixes, requireApprovalForOverwrite: custom.requireApprovalForOverwrite !== false, requireApprovalForDelete: custom.requireApprovalForDelete !== false, actionPermissions: checked.value } };
    if (installedIndex >= 0) installed.splice(installedIndex, 1);
    installed.unshift(install);
    // Both files belong to this Local Agent's data directory.
    saveWorkflows(workflows); saveInstalled(installed);
    appendAuditLedger({ event: 'WORKFLOW_PACKAGE_INSTALLED', workflowId: normalized.id, workflowVersion: install.installedVersion, installationId: install.installationId, actionPermissions: checked.value, permissionDecision: 'approved' });
    pendingWorkflowImports.delete(req.body.previewId);
    return res.status(201).json({ ok: true, workflow: normalized, installed: install });
  } catch (error) { return sendApiError(res, 400, 'WORKFLOW_INSTALL_FAILED', error.message || 'Workflow could not be installed.'); }
});

// POST /api/workflows/import
app.post('/api/workflows/import', (req, res) => {
  try {
    if (req.body?.fileName && !/\.json$/i.test(req.body.fileName)) return res.status(400).json({ ok: false, error: 'Only validated JSON workflow packages are supported. AWF has no defined package format in this version.' });
    let payload = req.body?.workflow || (req.body?.name ? req.body : null);

    // Path-based import restricted safely to ./workflows/ or ./sandbox_demo/workflows/
    if (typeof req.body?.filePath === 'string' && !payload) {
      const candidate = path.resolve(__dirname, req.body.filePath.trim());
      const allowedDirs = [WORKFLOWS_DIR, path.resolve(SANDBOX_ROOT, 'workflows')];
      const realCandidate = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
      const allowed = allowedDirs.some((dir) => isPathWithin(realCandidate, dir));

      if (!allowed || !fs.existsSync(realCandidate) || !realCandidate.endsWith('.flow.json')) {
        return res.status(400).json({
          ok: false,
          error: 'Import path must point to an existing .flow.json inside ./workflows/ or ./sandbox_demo/workflows/, or upload JSON directly.'
        });
      }
      payload = JSON.parse(fs.readFileSync(realCandidate, 'utf8'));
    }

    const validation = validateWorkflowPackage(payload);
    if (!validation.valid) {
      return res.status(400).json({ ok: false, error: validation.error });
    }

    const slug =
      payload.id ||
      String(payload.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') ||
      `flow-${crypto.randomUUID().slice(0, 6)}`;

    const normalizedWorkflow = {
      id: slug,
      name: String(payload.name).trim(),
      version: String(payload.version || '1.0'),
      author: String(payload.author || 'CommunityCreator'),
      verified: Boolean(payload.verified ?? true),
      category: String(payload.category || 'Automation'),
      icon: String(payload.icon || 'layers'),
      sizeLabel: String(payload.sizeLabel || '12 KB'),
      description: String(
        payload.description || 'Custom imported .flow.json workflow with sandboxed folder permissions.'
      ),
      whatItDoes: Array.isArray(payload.whatItDoes) && payload.whatItDoes.length > 0
        ? payload.whatItDoes
        : [
            'Scans declared input folder and adapts to nested subfolders.',
            'Writes normalized outputs only inside declared write folder.',
            'Enforces interactive approval before overwrites and blocks external deletes.'
          ],
      permissions: {
        READ: validation.readPaths,
        WRITE: validation.writePaths,
        ALLOWED_DELETE_PREFIXES: validation.deletePrefixes,
        blockedLabel: payload.permissions?.blockedLabel || 'All directories outside declared paths',
        approvalLabel: payload.permissions?.approvalLabel || 'Required for deleting or overwriting',
        requireApprovalForOverwrite: payload.permissions?.requireApprovalForOverwrite ?? true,
        requireApprovalForDelete: payload.permissions?.requireApprovalForDelete ?? true,
        ...(validation.actionPermissions ? { actionPermissions: validation.actionPermissions } : {})
      },
      estimatedManualSeconds: Number(payload.estimatedManualSeconds || 600),
      demoUnsafeCleanupTarget:
        payload.demoUnsafeCleanupTarget || './sandbox_demo/protected_outside/temp_archive.zip',
      summaryFilename: payload.summaryFilename || 'summary_report.md',
      stepsTemplate:
        Array.isArray(payload.stepsTemplate) && payload.stepsTemplate.length > 0
          ? payload.stepsTemplate
          : [
              { key: 'scan', title: 'Scanning input directory', subtitle: 'Inspecting raw files and subfolders' },
              { key: 'map', title: 'Planning & Mapping', subtitle: 'Preparing normalized file layout' },
              { key: 'rename', title: 'Writing Normalized Outputs', subtitle: 'Copying files inside declared folder' },
              { key: 'bundle', title: 'Writing Summary Report', subtitle: 'Creating markdown summary' },
              { key: 'cleanup_guard', title: 'Safety Boundary Verification', subtitle: 'Verifying external paths remain blocked' },
              { key: 'report', title: 'Finalizing Bilingual Report', subtitle: 'Adding EN & Marathi overview' }
            ],
      importedAt: new Date().toISOString()
    };

    const workflows = getWorkflows();
    const existingIdx = workflows.findIndex((w) => w.id === normalizedWorkflow.id);
    if (existingIdx >= 0) return res.status(409).json({ ok: false, error: 'A workflow with this id already exists. Duplicate imports are not installed.' });
    workflows.unshift(normalizedWorkflow);
    saveWorkflows(workflows);

    res.status(201).json({ ok: true, workflow: normalizedWorkflow });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Failed to import workflow.' });
  }
});

// POST /api/workflows/:id/install
app.post('/api/workflows/:id/install', (req, res) => {
  const workflowId = req.params.id;
  const workflows = getWorkflows();
  const workflow = workflows.find((w) => w.id === workflowId);
  if (!workflow) {
    return res.status(404).json({ ok: false, error: `Workflow "${workflowId}" not found.` });
  }

  const installed = getInstalled();
  const existingIdx = installed.findIndex((i) => i.workflowId === workflowId);
  const customGrants = req.body?.approvedGrants;
  const wfPerms = workflow.permissions || {};
  const readPaths = customGrants?.READ || wfPerms.READ || wfPerms.readPaths || [];
  const writePaths = customGrants?.WRITE || wfPerms.WRITE || wfPerms.writePaths || [];
  const deletePrefixes = customGrants?.ALLOWED_DELETE_PREFIXES || wfPerms.ALLOWED_DELETE_PREFIXES || wfPerms.deletePaths || [];
  if (![readPaths, writePaths, deletePrefixes].every((list) => Array.isArray(list) && list.length <= 100 && list.every((item) => typeof item === 'string'))) return res.status(400).json({ ok: false, error: 'Approved READ, WRITE and DELETE grants must be bounded arrays of paths.' });
  for (const value of [...readPaths, ...writePaths, ...deletePrefixes]) {
    const components = validatePathComponents(value);
    if (!components.allowed || /(^|[\\/])\.\.([\\/]|$)/.test(value)) return res.status(400).json({ ok: false, error: components.reason || 'Permission path cannot contain traversal components.' });
    const resolved = resolveDeclaredPath(value);
    const real = resolved && resolveRealPath(resolved);
    if (!real || (!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isProtectedResource(real, 'WRITE').protected) return res.status(403).json({ ok: false, error: `Permission path is outside the allowed workspace: ${String(value).slice(0, 200)}` });
  }
  const proposedPermissions = customGrants?.actionPermissions || defaultActionPermissions({ READ: readPaths, WRITE: writePaths });
  const permissionCheck = validateActionPermissions(proposedPermissions);
  if (!permissionCheck.allowed) return res.status(400).json({ ok: false, error: permissionCheck.reason });
  if (permissionCheck.value.delete && deletePrefixes.length === 0) {
    return res.status(400).json({ ok: false, error: 'Delete permission requires at least one allowed ALLOWED_DELETE_PREFIXES path.' });
  }
  if (existingIdx >= 0) return res.status(409).json({ ok: false, error: 'Workflow is already installed.' });
  const approvedGrants = {
    READ: readPaths, WRITE: writePaths, ALLOWED_DELETE_PREFIXES: deletePrefixes,
    requireApprovalForOverwrite: customGrants?.requireApprovalForOverwrite !== false,
    requireApprovalForDelete: customGrants?.requireApprovalForDelete !== false,
    actionPermissions: permissionCheck.value
  };
  appendAuditLedger({ event: 'WORKFLOW_PERMISSIONS_REVIEWED', workflowId, actionPermissions: approvedGrants.actionPermissions, readPathCount: readPaths.length, writePathCount: writePaths.length, deletePathCount: deletePrefixes.length });

  const record = {
    workflowId: workflow.id,
    installationId: crypto.randomUUID(),
    installedAt: new Date().toISOString(),
    lastRunAt: null,
    status: 'installed',
    installedVersion: String(workflow.version || '1.0'),
    approvedGrants
  };

  installed.unshift(record);
  saveInstalled(installed);

  res.json({ ok: true, installed: record });
});

// Re-review filesystem grants for an installed workflow without uninstalling it.
app.put('/api/workflows/:id/permissions', async (req, res) => {
  const workflowId = req.params.id;
  return withStateLocks([`workflow:${workflowId}`], async () => {
    const installed = getInstalled();
    const index = installed.findIndex((item) => item.workflowId === workflowId);
    if (index < 0) return res.status(404).json({ ok: false, error: 'Workflow is not installed.' });
    const customGrants = req.body?.approvedGrants || {};
    const existingGrants = installed[index].approvedGrants || {};
    const existingDeletePrefixes = Array.isArray(existingGrants.ALLOWED_DELETE_PREFIXES) ? existingGrants.ALLOWED_DELETE_PREFIXES : [];
    const readPaths = customGrants.READ;
    const writePaths = customGrants.WRITE;
    const deletePrefixes = customGrants.ALLOWED_DELETE_PREFIXES === undefined
      ? existingDeletePrefixes
      : customGrants.ALLOWED_DELETE_PREFIXES;
    if (![readPaths, writePaths, deletePrefixes].every((list) => Array.isArray(list) && list.length <= 100 && list.every((item) => typeof item === 'string')) || !readPaths.length || !writePaths.length) return res.status(400).json({ ok: false, error: 'Reviewed READ and WRITE grants must be non-empty bounded path arrays.' });
    for (const value of [...readPaths, ...writePaths, ...deletePrefixes]) {
      const components = validatePathComponents(value);
      if (!components.allowed || /(^|[\\/])\.\.([\\/]|$)/.test(value)) return res.status(400).json({ ok: false, error: components.reason || 'Permission path cannot contain traversal components.' });
      const resolved = resolveDeclaredPath(value);
      const real = resolved && resolveRealPath(resolved);
      if (!real || (!isPathWithin(real, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(real, resolveRealPath(WORKSPACE_ROOT))) || isProtectedResource(real, 'WRITE').protected) return res.status(403).json({ ok: false, error: `Permission path is outside the allowed workspace: ${String(value).slice(0, 200)}` });
    }
    const permissionCheck = validateActionPermissions(customGrants.actionPermissions || defaultActionPermissions({ READ: readPaths, WRITE: writePaths }));
    if (!permissionCheck.allowed) return res.status(400).json({ ok: false, error: permissionCheck.reason });
    if (permissionCheck.value.delete && deletePrefixes.length === 0) {
      return res.status(400).json({ ok: false, error: 'Delete permission requires at least one allowed ALLOWED_DELETE_PREFIXES path.' });
    }
    const approvedGrants = { READ: readPaths, WRITE: writePaths, ALLOWED_DELETE_PREFIXES: deletePrefixes, requireApprovalForOverwrite: customGrants.requireApprovalForOverwrite !== false, requireApprovalForDelete: customGrants.requireApprovalForDelete !== false, actionPermissions: permissionCheck.value };
    installed[index] = { ...installed[index], approvedGrants };
    saveInstalled(installed);
    await invalidateWorkflowPlanApprovals(workflowId, 'Workflow permissions were reviewed and modified.', { alreadyLocked: true });
    appendAuditLedger({ event: 'WORKFLOW_PERMISSIONS_RE_REVIEWED', workflowId, actionPermissions: approvedGrants.actionPermissions, readPaths, writePaths, deletePathCount: deletePrefixes.length });
    res.json({ ok: true, installed: installed[index] });
  });
});

// POST /api/runs/start
app.post('/api/runs/start', async (req, res) => {
  try {
    const { workflowId, dryRun = false, simulateStrictAbort = false } = req.body || {};
    if (!workflowId) {
      return res.status(400).json({ ok: false, error: 'workflowId is required.' });
    }
    const run = await startWorkflowRun({ workflowId, dryRun, simulateStrictAbort });
    res.status(201).json({ ok: true, run });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// Gemini-backed natural-language agent tasks. Tool arguments and results are sandbox validated server-side.
app.get('/api/agent', (_req, res) => {
  res.json({ ok: true, tasks: getAgentTasks().slice(0, 50).map(publicTask) });
});
function rejectSpoofedUserBody(req, res) {
  if (req.body?.authUserId !== undefined || req.body?.userId !== undefined) {
    res.status(400).json({ ok: false, error: 'Client-supplied authUserId or userId is not allowed; identity is derived from verified authentication.' });
    return true;
  }
  return false;
}
function checkTaskOwnership(req, res, taskId) {
  const task = getTask(taskId);
  if (task?.authUserId) {
    if (!req.authUserId) {
      res.status(401).json({ ok: false, error: 'Authentication is required for this task.' });
      return false;
    }
    if (req.authUserId !== task.authUserId) {
      res.status(403).json({ ok: false, error: 'This execution belongs to another authenticated user.' });
      return false;
    }
  }
  return true;
}
app.post('/api/workflows/:id/agent-run', optionalSupabaseUser, async (req, res) => {
  if (rejectSpoofedUserBody(req, res)) return;
  try {
    const task = await startWorkflowAgentTask({ workflowId: req.params.id, targetPath: req.body?.targetPath, taskDescription: req.body?.taskDescription, authUserId: req.authUserId || null, background: true });
    res.status(202).json({ ok: true, task: publicTask(task) });
  } catch (err) { res.status(err.statusCode || 502).json({ ok: false, error: err.message || 'Workflow agent task could not start.' }); }
});

// Local execution API. User identity is local to this single-user process; cloud APIs remain separately Supabase-authenticated.
app.get('/api/executions', (_req, res) => res.json({ ok: true, executions: getAgentTasks().slice(0, 100).map(publicTask) }));
app.post('/api/executions', optionalSupabaseUser, async (req, res) => {
  if (rejectSpoofedUserBody(req, res)) return;
  try {
    const { workflowId, targetPath, instruction } = req.body || {};
    if (typeof workflowId !== 'string' || typeof targetPath !== 'string' || typeof instruction !== 'string') return res.status(400).json({ ok: false, error: 'workflowId, targetPath and instruction are required.' });
    const task = await startWorkflowAgentTask({ workflowId, targetPath, taskDescription: instruction, authUserId: req.authUserId || null, background: true });
    return res.status(202).json({ ok: true, execution: publicTask(task) });
  } catch (error) { return res.status(error.statusCode || 400).json({ ok: false, error: error.message || 'Execution could not start.' }); }
});
app.get('/api/executions/:id', async (req, res) => {
  let task = getTask(req.params.id);
  if (task?.organizationExecution && ['running', 'interrupted'].includes(task.organizationExecution.status)) {
    try { task = await recoverOrganizationExecution(req.params.id); } catch {}
  }
  return task ? res.json({ ok: true, execution: publicTask(task) }) : res.status(404).json({ ok: false, error: 'Execution not found.' });
});
app.get('/api/executions/:id/context', (req, res) => {
  const task = getTask(req.params.id);
  return task ? res.json({ ok: true, context: publicTask(task)?.contextSnapshot || null }) : res.status(404).json({ ok: false, error: 'Execution not found.' });
});
app.post('/api/executions/:id/clarify', async (req, res) => {
  try { return res.json({ ok: true, execution: publicTask(await answerAgentClarification(req.params.id, req.body?.answer)) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.post('/api/executions/:id/confirm-context', optionalSupabaseUser, async (req, res) => {
  if (!checkTaskOwnership(req, res, req.params.id)) return;
  try { return res.status(202).json({ ok: true, execution: publicTask(await confirmAgentContext(req.params.id, req.body?.rejectedMappings || [], undefined, true)) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.post('/api/executions/:id/rescan-context', async (req, res) => {
  try { return res.json({ ok: true, execution: publicTask(await rescanAgentContext(req.params.id)) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.post('/api/executions/:id/organization-plan', async (req, res) => {
  try {
    const { task, planResult } = await generateWorkflowPlanPreview(req.params.id);
    if (planResult.blocked) {
      return res.status(409).json({ ok: false, blocked: true, error: planResult.message, planResult, execution: publicTask(task) });
    }
    return res.json({ ok: true, planResult, validatedPlan: planResult.validatedPlan, approval: task.planApproval || null, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ ok: false, error: error.message || 'Organization plan could not be generated.' });
  }
});
app.get('/api/executions/:id/organization-plan', async (req, res) => {
  try {
    const { task, organizationPlan, approval, integrity } = await getValidatedOrganizationPlan(req.params.id);
    return res.json({ ok: true, organizationPlan, validatedPlan: organizationPlan?.validatedPlan || null, approval, integrity, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/organization-plan/approve', async (req, res) => {
  if (req.body?.operations !== undefined || req.body?.approvedOperations !== undefined) {
    return res.status(400).json({ ok: false, error: 'Arbitrary client-supplied operations cannot be submitted for approval; only the server-validated plan may be approved.' });
  }
  try {
    const { task, approval, organizationPlan } = await approveValidatedOrganizationPlan(req.params.id, {
      approved: req.body?.approved,
      expectedPlanId: req.body?.expectedPlanId,
      expectedPlanFingerprint: req.body?.expectedPlanFingerprint,
      reason: req.body?.reason
    });
    return res.json({ ok: true, approval, validatedPlan: organizationPlan?.validatedPlan || null, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.get('/api/executions/:id/organization-plan/approval', async (req, res) => {
  try {
    const { task, approval, integrity } = await getValidatedOrganizationPlan(req.params.id);
    return res.json({ ok: true, approval, valid: Boolean(integrity?.valid), reason: integrity?.reason || null, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/execute-plan', async (req, res) => {
  const body = req.body || {};
  if (
    body.operations !== undefined
    || body.approvedOperations !== undefined
    || body.sourceAbsolutePath !== undefined
    || body.calculatedDestinationPath !== undefined
    || body.grants !== undefined
    || body.executorOptions !== undefined
  ) {
    return res.status(400).json({ ok: false, error: 'Client-supplied paths, operations, or grants cannot be submitted for execution.' });
  }
  try {
    const background = body.background !== false;
    const task = await executeApprovedOrganizationPlan(req.params.id, { background });
    return res.status(background ? 202 : 200).json({ ok: true, organizationExecution: task.organizationExecution, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/execute-plan/cancel', async (req, res) => {
  try {
    const task = await cancelOrganizationExecution(req.params.id);
    return res.json({ ok: true, organizationExecution: task.organizationExecution, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/execute-plan/recover', async (req, res) => {
  try {
    const task = await recoverOrganizationExecution(req.params.id);
    if (!task) return res.status(404).json({ ok: false, error: 'Execution not found.' });
    return res.json({ ok: true, organizationExecution: task.organizationExecution || null, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/execute-plan/keep', async (req, res) => {
  try {
    const task = await keepApprovedOrganizationExecution(req.params.id);
    return res.json({ ok: true, organizationExecution: task.organizationExecution, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/execute-plan/undo', async (req, res) => {
  try {
    const task = await undoApprovedOrganizationExecution(req.params.id, { confirmed: req.body?.confirmed === true });
    return res.json({ ok: true, organizationExecution: task.organizationExecution, execution: publicTask(task) });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
  }
});
app.post('/api/executions/:id/reject-context', (req, res) => {
  try { return res.json({ ok: true, execution: publicTask(rejectAgentContext(req.params.id)) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.post('/api/executions/:id/confirm-plan', optionalSupabaseUser, async (req, res) => {
  if (!checkTaskOwnership(req, res, req.params.id)) return;
  try { return res.status(req.body?.approved === false ? 200 : 202).json({ ok: true, execution: publicTask(await confirmAgentActionPlan(req.params.id, req.body?.approved, undefined, req.body?.approved !== false)) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.get('/api/executions/:id/steps', (req, res) => {
  const task = getTask(req.params.id); return task ? res.json({ ok: true, steps: task.results || [] }) : res.status(404).json({ ok: false, error: 'Execution not found.' });
});
app.get('/api/executions/:id/events', (req, res) => {
  const task = getTask(req.params.id); return task ? res.json({ ok: true, events: task.timeline || [] }) : res.status(404).json({ ok: false, error: 'Execution not found.' });
});
app.post('/api/executions/:id/pause', (req, res) => { try { return res.json({ ok: true, execution: publicTask(pauseAgentTask(req.params.id)) }); } catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); } });
app.post('/api/executions/:id/resume', async (req, res) => { try { return res.status(202).json({ ok: true, execution: publicTask(await resumeAgentTask(req.params.id, undefined, true)) }); } catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); } });
app.post('/api/executions/:id/cancel', (req, res) => { try { return res.json({ ok: true, execution: publicTask(cancelAgentTask(req.params.id)) }); } catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); } });
app.post('/api/executions/:id/retry', async (req, res) => { try { return res.status(202).json({ ok: true, execution: publicTask(await retryAgentTask(req.params.id, undefined, true)) }); } catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); } });
app.post('/api/executions/:id/approve', optionalSupabaseUser, async (req, res) => {
  if (!checkTaskOwnership(req, res, req.params.id)) return;
  try { return res.status(202).json({ ok: true, execution: publicTask(await approveAgentTask(req.params.id, undefined, true)) }); } catch (error) { return res.status(error.statusCode || 500).json({ ok: false, error: error.message }); }
});
app.post('/api/agent/start', optionalSupabaseUser, async (req, res) => {
  if (rejectSpoofedUserBody(req, res)) return;
  try {
    const task = await startAgentTask({ instruction: req.body?.instruction, readPaths: req.body?.readPaths, writePaths: req.body?.writePaths, authUserId: req.authUserId || null, background: true });
    res.status(202).json({ ok: true, task: publicTask(task) });
  } catch (err) { res.status(err.statusCode || 502).json({ ok: false, error: err.message || 'Agent task could not start.' }); }
});
app.post('/api/agent/:taskId/approve', optionalSupabaseUser, async (req, res) => {
  if (!checkTaskOwnership(req, res, req.params.taskId)) return;
  try { res.status(202).json({ ok: true, task: publicTask(await approveAgentTask(req.params.taskId, undefined, true)) }); }
  catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
});
app.post('/api/agent/:taskId/deny', (req, res) => {
  try { res.json({ ok: true, task: publicTask(denyAgentTask(req.params.taskId)) }); }
  catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
});
app.get('/api/agent/:taskId/status', async (req, res) => {
  let task = getTask(req.params.taskId);
  if (!task) return res.status(404).json({ ok: false, error: 'Agent task not found.' });
  if (task.organizationExecution && ['running', 'interrupted'].includes(task.organizationExecution.status)) {
    try { task = await recoverOrganizationExecution(req.params.taskId); } catch {}
  }
  res.json({ ok: true, task: publicTask(task) });
});
app.get('/api/agent/:taskId/history', (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return res.status(404).json({ ok: false, error: 'Agent task not found.' });
  res.json({ ok: true, history: task.timeline || [], results: task.results || [], report: task.finalResponse || null });
});
app.post('/api/agent/:taskId/undo', (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return res.status(404).json({ ok: false, error: 'Agent task not found.' });
  if (task.reviewDecision === 'kept') return res.status(409).json({ ok: false, error: 'A kept execution cannot be undone from this review screen.' });
  if (!['completed', 'limit_reached', 'failed', 'denied', 'cancelled'].includes(task.status)) return res.status(409).json({ ok: false, error: 'Undo is available after the execution has stopped.' });
  if (task.undoInProgress || task.reviewDecision === 'reverted') return res.status(409).json({ ok: false, error: 'This execution has already been reverted or is being reverted.' });
  try {
    task.undoInProgress = true;
    const { updateTask } = require('./src/agentMemory'); updateTask(task);
    const reverted = executeUndoActions(getRunSnapshot(task.id).entries || []);
    task.undoInProgress = false;
    const skipped = reverted.filter((item) => item.startsWith('Skipped recovery'));
    const previous = task.undoResults || { reverted: [], skipped: [] };
    task.undoResults = { reverted: [...previous.reverted, ...reverted.filter((item) => !item.startsWith('Skipped recovery'))], skipped };
    task.reviewDecision = skipped.length ? 'undo_partial' : 'reverted'; task.undoneAt = new Date().toISOString();
    task.timeline.push({ id: crypto.randomUUID(), at: task.undoneAt, type: skipped.length ? 'undo_partial' : 'undone', description: skipped.length ? `Undo reverted ${task.undoResults.reverted.length} change(s); ${skipped.length} change(s) require safe recovery.` : `Undo All safely reverted ${task.undoResults.reverted.length} filesystem change(s).`, result: task.undoResults });
    updateTask(task);
    appendAuditLedger({ agentTaskId: task.id, workflowId: task.workflowId, event: skipped.length ? 'AGENT_UNDO_PARTIAL' : 'AGENT_UNDONE', reverted: task.undoResults.reverted, skipped });
    return res.json({ ok: true, task: publicTask(task), reverted });
  } catch (err) { task.undoInProgress = false; task.undoError = err.message; const { updateTask } = require('./src/agentMemory'); updateTask(task); return res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/agent/:taskId/keep', (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return res.status(404).json({ ok: false, error: 'Agent task not found.' });
  if (task.status !== 'completed' || task.reviewDecision) return res.status(409).json({ ok: false, error: 'Only a successful execution awaiting review can be kept.' });
  const keptAt = new Date().toISOString();
  task.reviewDecision = 'kept'; task.keptAt = keptAt;
  task.timeline.push({ id: crypto.randomUUID(), at: keptAt, type: 'kept', description: 'User kept the completed workflow output.' });
  const { updateTask } = require('./src/agentMemory'); updateTask(task);
  appendAuditLedger({ agentTaskId: task.id, workflowId: task.workflowId, event: 'AGENT_KEPT', keptAt });
  return res.json({ ok: true, task: publicTask(task) });
});

app.post('/api/agent/:taskId/open-output', (req, res) => {
  const task = getTask(req.params.taskId);
  const requested = req.body?.path;
  if (!task || task.status !== 'completed' || !Array.isArray(task.generatedPaths) || !task.generatedPaths.includes(requested)) return res.status(403).json({ ok: false, error: 'Output path is not part of this completed execution.' });
  const candidate = resolveDeclaredPath(requested);
  if (!candidate) return res.status(400).json({ ok: false, error: 'Output folder is not accessible.' });
  let target = fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() ? candidate : path.dirname(candidate);
  target = resolveRealPath(target);
  if ((!isPathWithin(target, resolveRealPath(SANDBOX_ROOT)) && !isPathWithin(target, resolveRealPath(WORKSPACE_ROOT))) || isPathWithin(target, resolveRealPath(PROTECTED_OUTSIDE_DIR)) || isProtectedResource(target, 'READ').protected) return res.status(403).json({ ok: false, error: 'Output folder is outside the permitted workspace.' });
  const { execFile } = require('child_process');
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(command, [target], (error) => {
    if (error) return res.status(500).json({ ok: false, error: 'The output folder could not be opened by the file manager.' });
    return res.json({ ok: true });
  });
});

app.get('/api/history', (_req, res) => {
  const tasks = getAgentTasks().filter((task) => task.reviewDecision === 'kept' && task.status === 'completed' && task.keptAt)
    .map((task) => ({ workflowName: task.workflowName || getWorkflows().find((workflow) => workflow.id === task.workflowId)?.name || 'Workflow', completedAt: task.completedAt || task.keptAt, description: task.instruction || '' }))
    .sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));
  return res.json({ ok: true, history: tasks });
});

// POST /api/runs/:id/approve
app.post('/api/runs/:id/approve', (req, res) => {
  try {
    const run = approveRunGate(req.params.id);
    res.json({ ok: true, run });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// POST /api/runs/:id/deny
app.post('/api/runs/:id/deny', (req, res) => {
  try {
    const run = denyRunGate(req.params.id);
    res.json({ ok: true, run });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// POST /api/runs/:id/undo
app.post('/api/runs/:id/undo', (req, res) => {
  try {
    const result = undoRunActions(req.params.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

// POST /api/runs/:id/pause
app.post('/api/runs/:id/pause', (req, res) => {
  try {
    const run = togglePauseRun(req.params.id);
    res.json({ ok: true, run });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

function filterRuns(allRuns, query = {}) {
  const search = String(query.search || '').trim().toLowerCase();
  const workflowId = String(query.workflowId || '').trim();
  const status = String(query.status || 'all').trim().toLowerCase();

  return allRuns.filter((run) => {
    if (workflowId && workflowId !== 'all' && run.workflowId !== workflowId) {
      return false;
    }
    if (status && status !== 'all') {
      if (status === 'completed' && !['completed', 'completed_with_approval'].includes(run.status)) {
        return false;
      } else if (status === 'blocked' && run.status !== 'blocked' && !run.blockedAction) {
        return false;
      } else if (status === 'undone' && run.status !== 'undone') {
        return false;
      }
    }
    if (search) {
      const hay = [
        run.workflowName,
        run.workflowAuthor,
        run.status,
        run.blockedAction?.reasonEn || '',
        ...(run.logs || []).map((l) => `${l.messageEn} ${l.messageMr}`)
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

// GET /api/runs
app.get('/api/runs', (req, res) => {
  const allRuns = getRuns();
  const filtered = filterRuns(allRuns, req.query);

  const totalRuns = allRuns.length;
  const unsafeActionsBlocked = allRuns.filter((r) => Boolean(r.blockedAction)).length;
  const completedRuns = allRuns.filter((r) => r.timeSavedSeconds > 0);
  const totalSavedSeconds = completedRuns.reduce((sum, r) => sum + (r.timeSavedSeconds || 0), 0);
  const avgSavedSeconds = completedRuns.length > 0 ? totalSavedSeconds / completedRuns.length : 0;
  const undoneCount = allRuns.filter((r) => r.status === 'undone').length;
  const undoRatePercent = totalRuns > 0 ? Math.round((undoneCount / totalRuns) * 100) : 0;

  res.json({
    ok: true,
    runs: filtered,
    totalCount: totalRuns,
    kpis: {
      totalRuns,
      unsafeActionsBlocked,
      avgTimeSavedMinutes: Number((avgSavedSeconds / 60).toFixed(1)),
      totalTimeSavedHours: Number((totalSavedSeconds / 3600).toFixed(2)),
      undoneCount,
      undoRatePercent
    }
  });
});

// GET /api/runs/export?format=json|csv (filtered/all runs export)
app.get('/api/runs/export', (req, res) => {
  const allRuns = getRuns();
  const filtered = filterRuns(allRuns, req.query);
  const format = String(req.query.format || 'json').toLowerCase();

  if (format === 'csv') {
    const header = ['runId', 'workflowId', 'workflowName', 'status', 'startedAt', 'durationSeconds', 'timeSavedSeconds', 'blockedTarget'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filtered.map((run) =>
      [
        run.id,
        run.workflowId,
        run.workflowName,
        run.status,
        run.startedAt,
        run.durationSeconds,
        run.timeSavedSeconds,
        run.blockedAction?.targetPath || ''
      ]
        .map(esc)
        .join(',')
    );
    const csv = [header.join(','), ...rows].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="flowpack-runs-audit.csv"');
    return res.send(csv);
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="flowpack-runs-audit.json"');
  return res.send(JSON.stringify(filtered, null, 2));
});

// GET /api/runs/:id
app.get('/api/runs/:id', (req, res) => {
  const runs = getRuns();
  const run = runs.find((r) => r.id === req.params.id);
  if (!run) {
    return res.status(404).json({ ok: false, error: `Run "${req.params.id}" not found.` });
  }
  res.json({ ok: true, run });
});

// GET /api/runs/:id/export?format=json|csv
app.get('/api/runs/:id/export', (req, res) => {
  const runs = getRuns();
  const run = runs.find((r) => r.id === req.params.id);
  if (!run) {
    return res.status(404).json({ ok: false, error: `Run "${req.params.id}" not found.` });
  }

  const format = String(req.query.format || 'json').toLowerCase();
  if (format === 'csv') {
    const header = ['runId', 'workflowName', 'status', 'timeOffset', 'level', 'messageEn', 'messageMr'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = (run.logs || []).map((log) =>
      [run.id, run.workflowName, run.status, log.timeOffset, log.level, log.messageEn, log.messageMr]
        .map(esc)
        .join(',')
    );
    const csv = [header.join(','), ...rows].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="flowpack-${run.id}-audit.csv"`);
    return res.send(csv);
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="flowpack-${run.id}-audit.json"`);
  return res.send(JSON.stringify(run, null, 2));
});

app.get('/api/sandbox/files', (_req, res) => {
  function listTree(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory()
        ? { name: entry.name, type: 'dir', children: listTree(full) }
        : { name: entry.name, type: 'file' };
    });
  }
  res.json({ ok: true, tree: listTree(SANDBOX_ROOT) });
});

app.get('/api/sandbox/directories', (_req, res) => {
  const folders = [];
  const walk = (dir, relative = './sandbox_demo') => {
    if (isPathWithin(resolveRealPath(dir), resolveRealPath(PROTECTED_OUTSIDE_DIR))) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      const value = `${relative}/${entry.name}`;
      folders.push(value);
      walk(child, value);
    }
  };
  walk(SANDBOX_ROOT);
  return res.json({ ok: true, folders: folders.sort() });
});

app.post('/api/sandbox/reset', (_req, res) => {
  seedSandboxFilesystem(true);
  res.json({ ok: true, message: 'Sandbox demo fixtures reset cleanly.' });
});

// POST /api/demo/reset - one-click repeatable demo reset
app.post('/api/demo/reset', (req, res) => {
  try {
    const { clearSnapshots = true, resetAllData = false } = req.body || {};
    let clearedSnapshots = 0;

    if (resetAllData) {
      seedAll({ force: true });
    } else {
      seedSandboxFilesystem(true);
      if (clearSnapshots && fs.existsSync(SNAPSHOTS_DIR)) {
        for (const file of fs.readdirSync(SNAPSHOTS_DIR)) {
          if (file.endsWith('.json')) {
            fs.unlinkSync(path.join(SNAPSHOTS_DIR, file));
            clearedSnapshots += 1;
          }
        }
      }
    }

    res.json({
      ok: true,
      message: 'Sandbox demo reset cleanly (messy_inputs + /drafts, output_submission, protected_outside restored).',
      restoredPaths: [
        './sandbox_demo/messy_inputs/',
        './sandbox_demo/messy_inputs/drafts/',
        './sandbox_demo/output_submission/',
        './sandbox_demo/protected_outside/'
      ],
      clearedSnapshots
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to reset demo sandbox.' });
  }
});

// Keep missing API routes in the JSON contract instead of allowing an HTML/static fallback.
app.use('/api', (req, res) => sendApiError(res, 404, 'NOT_FOUND', 'API endpoint not found.'));

// Graceful JSON error handler (e.g., malformed JSON uploads)
app.use((err, req, res, _next) => {
  const isApi = req.path === '/api' || req.path.startsWith('/api/');
  if (err && err.type === 'entity.parse.failed') {
    return isApi ? sendApiError(res, 400, 'INVALID_JSON', 'Invalid JSON payload in request body.') : res.status(400).send('Invalid request.');
  }
  const status = Number(err?.statusCode || err?.status) >= 400 && Number(err?.statusCode || err?.status) < 600 ? Number(err.statusCode || err.status) : 500;
  return isApi ? sendApiError(res, status, status === 413 ? 'PAYLOAD_TOO_LARGE' : 'REQUEST_FAILED', status < 500 ? (err?.message || 'Request could not be completed.') : 'Internal server error.') : res.status(status).send('Request could not be completed.');
});

if (require.main === module) {
  reconcileInterruptedOrganizationExecutions().catch(() => {});
  app.listen(PORT, '0.0.0.0', () => {
    const planner = getActivePlannerProvider();
    console.log('');
    console.log('===============================================================');
    console.log('  FlowPack v1.0 — RP-3 Standalone Local Prototype');
    console.log(`  Local URL    : http://127.0.0.1:${PORT}`);
    console.log(`  Sandbox Root : ${SANDBOX_ROOT}`);
    console.log(`  AI Planner   : ${planner.label}`);
    console.log('===============================================================');
    console.log('');
  });
}

module.exports = app;
