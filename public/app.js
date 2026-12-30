const state = {
  activeTab: 'gallery',
  gallerySubtab: 'library',
  workflows: [],
  planner: null,
  selectedWorkflowId: null,
  importPreview: null,
  monitorWorkflowId: null,
  drawerMode: null, // 'browse' | 'use'
  runs: [],
  agentTasks: [],
  kpis: null,
  activeRunId: null,
  activeRun: null,
  pollTimer: null,
  selectedAuditRunId: null,
  language: 'en', // 'en' | 'mr'
  showBilingualInLogs: false,
  auditFilters: {
    search: '',
    workflowId: 'all',
    status: 'all'
  },
  activeAgentTaskId: null,
  activeAgentTask: null,
  agentPollTimer: null,
  monitorTargetPath: '',
  monitorTaskDescription: '',
  orgExecFilter: 'all',
  n8n: {
    status: null,
    workflows: [],
    selectedWorkflowId: null,
    connectionResult: null,
    lastError: null,
    lastTriggerResult: null,
    webhookPathDraft: '',
    webhookMethodDraft: 'POST',
    payloadDraft: '{}',
    busy: false
  },
  history: [],
  selectedFolder: ''
  ,availableFolders: []
};

// Utilities
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeFolderPath(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function isFolderWithinGrant(folder, grant) {
  const f = normalizeFolderPath(folder).toLowerCase();
  const g = normalizeFolderPath(grant).toLowerCase();
  return Boolean(f && g && (f === g || f.startsWith(`${g}/`)));
}

function collectAuthorizedFolders(grants, availableFolders) {
  const byKey = new Map();
  for (const candidate of [...(availableFolders || []), ...(grants || [])]) {
    const normalized = normalizeFolderPath(candidate);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (!byKey.has(key) && grants.some((grant) => isFolderWithinGrant(normalized, grant))) {
      byKey.set(key, normalized);
    }
  }
  return [...byKey.values()];
}

function buildInstallPermissionDefaults(perms = {}) {
  const readPaths = perms.READ || perms.readPaths || [];
  const writePaths = perms.WRITE || perms.writePaths || [];
  return {
    read: readPaths.length > 0,
    write: writePaths.length > 0,
    create: writePaths.length > 0,
    move: false,
    copy: false,
    delete: false,
    rename: false,
    execute_workflow: true,
    generate_document: false
  };
}

function buildReviewedGrantsPayload(workflow, { readPaths = [], writePaths = [], actionPermissions = {} } = {}) {
  const existingGrants = workflow?.installedMeta?.approvedGrants || {};
  const existingDeletePrefixes = Array.isArray(existingGrants.ALLOWED_DELETE_PREFIXES)
    ? existingGrants.ALLOWED_DELETE_PREFIXES.filter((value) => typeof value === 'string' && value.trim())
    : [];
  return {
    READ: readPaths,
    WRITE: writePaths,
    ALLOWED_DELETE_PREFIXES: existingDeletePrefixes,
    requireApprovalForOverwrite: existingGrants.requireApprovalForOverwrite !== false,
    requireApprovalForDelete: existingGrants.requireApprovalForDelete !== false,
    actionPermissions
  };
}

function applyContextRescanResponse(response) {
  if (!response?.execution) return null;
  state.activeAgentTask = response.execution;
  if (response.execution.id) state.activeAgentTaskId = response.execution.id;
  return state.activeAgentTask;
}

function showToast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function setImportError(msg) {
  const banner = document.getElementById('import-error-banner');
  if (!msg) {
    banner.classList.add('hidden');
    banner.textContent = '';
    return;
  }
  banner.textContent = `Import validation error: ${msg}`;
  banner.classList.remove('hidden');
}

function setGlobalError(msg) {
  const banner = document.getElementById('global-error-banner');
  const text = document.getElementById('global-error-text');
  if (!banner || !text) return;
  if (!msg) {
    banner.classList.add('hidden');
    text.textContent = '';
    return;
  }
  text.textContent = msg;
  banner.classList.remove('hidden');
}

async function api(url, options = {}) {
  const token = typeof window !== 'undefined' && window.FlowPackGoogleDrive?.getSupabaseAccessToken
    ? window.FlowPackGoogleDrive.getSupabaseAccessToken()
    : '';
  const authHeader = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...authHeader, ...(options.headers || {}) },
    ...options
  });
  const contentType = res.headers.get('content-type') || '';
  let data;
  try { data = await res.json(); }
  catch {
    const detail = contentType.includes('text/html') ? 'The FlowPack server returned a web page for an API request. Restart the project server and try again.' : 'The FlowPack server returned an invalid API response.';
    throw new Error(`${detail} (HTTP ${res.status})`);
  }
  if (!res.ok || data.ok === false) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(message || `Request failed (${res.status})`);
  }
  return data;
}

function formatDurationSaved(run) {
  const dur = `${Number(run.durationSeconds || 0).toFixed(1)} sec`;
  if (run.status === 'undone') return `${dur} (Reverted)`;
  if (run.status === 'blocked') return `${dur} (Aborted)`;
  if (run.dryRun) return `${dur} (Dry-Run)`;
  const savedMins = (Number(run.timeSavedSeconds || 0) / 60).toFixed(1);
  return `${dur} (Saved ~${savedMins} min)`;
}

function formatTimestamp(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function renderStatusBadge(status) {
  const map = {
    pending: ['tag-blue', 'Queued'],
    planning: ['tag-blue', 'Planning'],
    completed: ['tag-green', 'Completed'],
    completed_with_approval: ['tag-green', 'Completed with approval'],
    running: ['tag-blue', 'Running'],
    waiting_approval: ['tag-amber', 'Waiting for your approval'],
    paused: ['tag-amber', 'Paused'],
    awaiting_clarification: ['tag-amber', 'Needs clarification'],
    awaiting_plan_confirmation: ['tag-amber', 'Review workspace scan'],
    awaiting_action_plan: ['tag-amber', 'Review planned changes'],
    blocked: ['tag-red', 'Unsafe action blocked'],
    failed: ['tag-red', 'Failed'],
    limit_reached: ['tag-amber', 'Stopped at safety limit'],
    denied: ['tag-amber', 'Action declined'],
    cancelled: ['tag-amber', 'Cancelled'],
    undone: ['tag-amber', 'Changes undone'],
    ready: ['tag-blue', 'Ready to Run']
  };
  const [cls, label] = map[status] || ['', status];
  return `<span class="tag-pill ${cls}">${escHtml(label)}</span>`;
}

function renderAgentEventType(type) {
  const labels = {
    context_discovered: 'Workspace scan completed',
    context_refreshed: 'Workspace scan refreshed',
    approval_required: 'Waiting for your approval',
    approval_granted: 'Approval granted',
    approval_denied: 'Action declined',
    tool_result: 'Operation completed',
    tool_error: 'Operation blocked or failed',
    action_plan_ready: 'Review planned changes',
    completed: 'Execution completed',
    failed: 'Execution failed'
  };
  return labels[type] || String(type || 'Update').replaceAll('_', ' ');
}

function workflowIconSvg(kind) {
  if (kind === 'file-text') {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
  }
  if (kind === 'code') {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
  }
  if (kind === 'layers') {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`;
  }
  return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
}

// Polling GET /api/runs/:id every 800ms while status is "running" or "waiting_approval"
function stopRunPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function startRunPolling(runId) {
  stopRunPolling();
  if (!runId) return;

  const pollOnce = async () => {
    try {
      const res = await api(`/api/runs/${encodeURIComponent(runId)}`);
      const run = res.run;
      state.activeRun = run;
      state.activeRunId = run.id;

      // Sync into runs list if present
      const idx = state.runs.findIndex((r) => r.id === run.id);
      if (idx >= 0) {
        state.runs[idx] = run;
      } else {
        state.runs.unshift(run);
      }

      if (state.activeTab === 'monitor') {
        renderMonitor();
      }

      if (!['running', 'waiting_approval'].includes(run.status)) {
        stopRunPolling();
        await loadAuditRuns();
      }
    } catch {
      stopRunPolling();
    }
  };

  state.pollTimer = setInterval(pollOnce, 800);
}

// Navigation
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${tabName}`);
  });

  if (tabName === 'gallery') {
    loadWorkflows();
  } else if (tabName === 'monitor') {
    renderMonitor();
    if (state.activeRun && ['running', 'waiting_approval'].includes(state.activeRun.status)) {
      startRunPolling(state.activeRun.id);
    }
    if (state.activeAgentTaskId && ['pending', 'planning', 'running', 'waiting_approval'].includes(state.activeAgentTask?.status)) {
      clearInterval(state.agentPollTimer);
      state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
    }
  } else if (tabName === 'audit') {
    loadAuditRuns();
  } else if (tabName === 'n8n') {
    renderN8n();
    loadN8nStatus();
  } else if (tabName === 'google') {
    renderGoogleDrive();
    getGoogleDriveController()?.loadStatus();
  }
}

let googleDriveControllerInstance = null;
function renderGoogleDrive() {
  const root = document.getElementById('google-content');
  const mod = window.FlowPackGoogleDrive;
  if (!root || !mod) return;
  const ctrl = getGoogleDriveController();
  root.innerHTML = mod.renderGoogleViewHtml(ctrl.state, mod.getSupabaseAccessToken());
}

function getGoogleDriveController() {
  const mod = window.FlowPackGoogleDrive;
  if (!mod) return null;
  if (!googleDriveControllerInstance) {
    googleDriveControllerInstance = mod.createGoogleDriveController({
      onRender: renderGoogleDrive,
      onToast: showToast
    });
  }
  return googleDriveControllerInstance;
}

// Data Loaders
async function loadWorkflows() {
  const data = await api('/api/workflows');
  state.workflows = data.workflows || [];
  state.planner = data.planner;
  try { state.availableFolders = (await api('/api/sandbox/directories')).folders || []; } catch { state.availableFolders = []; }

  document.getElementById('library-count').textContent = state.workflows.filter((w) => !w.isInstalled).length;
  document.getElementById('installed-count').textContent = state.workflows.filter((w) => w.isInstalled).length;

  const select = document.getElementById('audit-workflow-filter');
  const current = select.value;
  select.innerHTML = '<option value="all">Workflow: All Workflows</option>' +
    state.workflows.map((w) => `<option value="${escHtml(w.id)}">${escHtml(w.name)}</option>`).join('');
  select.value = current || 'all';

  if (!state.monitorWorkflowId) {
    const firstInstalled = state.workflows.find((w) => w.isInstalled) || state.workflows[0];
    if (firstInstalled) state.monitorWorkflowId = firstInstalled.id;
  }
  if (!state.monitorTargetPath) {
    const monitorWorkflow = state.workflows.find((workflow) => workflow.id === state.monitorWorkflowId);
    state.monitorTargetPath = (monitorWorkflow?.installedMeta?.approvedGrants?.READ || monitorWorkflow?.permissions?.READ || monitorWorkflow?.permissions?.readPaths || [])[0] || '';
  }

  renderGallery();
  if (state.activeTab === 'monitor') renderMonitor();
}

async function loadAuditRuns() {
  const params = new URLSearchParams();
  if (state.auditFilters.search) params.set('search', state.auditFilters.search);
  if (state.auditFilters.workflowId !== 'all') params.set('workflowId', state.auditFilters.workflowId);
  if (state.auditFilters.status !== 'all') params.set('status', state.auditFilters.status);

  const [data, agentData] = await Promise.all([api(`/api/runs?${params.toString()}`), api('/api/agent')]);
  state.runs = data.runs || [];
  state.agentTasks = agentData.tasks || [];
  if (!state.activeAgentTaskId) {
    const pendingReview = state.agentTasks.find((task) => task.workflowId && state.workflows.some((workflow) => workflow.id === task.workflowId) && task.reviewDecision !== 'kept' && task.reviewDecision !== 'reverted' && (task.status === 'completed' || ['pending', 'planning', 'running', 'waiting_approval', 'awaiting_clarification', 'awaiting_plan_confirmation', 'awaiting_action_plan', 'paused'].includes(task.status)));
    if (pendingReview) {
      state.activeAgentTaskId = pendingReview.id;
      state.activeAgentTask = pendingReview;
      state.monitorWorkflowId = pendingReview.workflowId;
      state.monitorTargetPath = pendingReview.targetPath || '';
      state.monitorTaskDescription = pendingReview.instruction || '';
      if (!['completed'].includes(pendingReview.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
    }
  }
  try { state.history = (await api('/api/history')).history || []; } catch { state.history = []; }
  state.kpis = data.kpis;

  if (state.activeRunId) {
    const updatedActive = state.runs.find((r) => r.id === state.activeRunId);
    if (updatedActive) state.activeRun = updatedActive;
  } else if (state.runs.length > 0 && !state.activeRun) {
    state.activeRunId = state.runs[0].id;
    state.activeRun = state.runs[0];
  }

  if (!state.selectedAuditRunId && state.runs.length > 0) {
    state.selectedAuditRunId = state.runs[0].id;
  }

  renderAudit();
  if (state.activeTab === 'monitor') renderMonitor();
}

// N8N INTEGRATION VIEW & ACTIONS
async function loadN8nStatus() {
  try {
    const res = await api('/api/integrations/n8n/status');
    state.n8n.status = res.status;
    if (res.status?.configured) {
      await loadN8nWorkflows({ silentError: true });
    }
  } catch (err) {
    state.n8n.lastError = err.message;
  }
  if (state.activeTab === 'n8n') renderN8n();
}

async function testN8nConnection() {
  state.n8n.busy = true;
  state.n8n.lastError = null;
  state.n8n.connectionResult = null;
  renderN8n();
  try {
    const res = await api('/api/integrations/n8n/test', { method: 'POST', body: '{}' });
    state.n8n.connectionResult = res;
    showToast(res.message || 'Connected to n8n instance.');
    await loadN8nWorkflows({ silentError: true });
  } catch (err) {
    state.n8n.connectionResult = { ok: false, connected: false, message: err.message };
    state.n8n.lastError = err.message;
    showToast(err.message);
  } finally {
    state.n8n.busy = false;
    renderN8n();
  }
}

async function loadN8nWorkflows({ silentError = false } = {}) {
  try {
    const res = await api('/api/integrations/n8n/workflows');
    state.n8n.workflows = Array.isArray(res.workflows) ? res.workflows : [];
    state.n8n.lastError = null;
    if (state.n8n.selectedWorkflowId) {
      const selected = state.n8n.workflows.find((w) => w.id === state.n8n.selectedWorkflowId);
      if (selected) {
        state.n8n.webhookPathDraft = selected.webhookPath || '';
        state.n8n.webhookMethodDraft = selected.webhookMethod || 'POST';
      } else {
        state.n8n.selectedWorkflowId = null;
      }
    }
  } catch (err) {
    if (!silentError) {
      state.n8n.lastError = err.message;
      showToast(err.message);
    }
  }
  if (state.activeTab === 'n8n') renderN8n();
}

function selectN8nWorkflow(workflowId) {
  const wf = state.n8n.workflows.find((item) => item.id === workflowId);
  if (!wf) return;
  state.n8n.selectedWorkflowId = wf.id;
  state.n8n.webhookPathDraft = wf.webhookPath || '';
  state.n8n.webhookMethodDraft = wf.webhookMethod || 'POST';
  state.n8n.lastTriggerResult = null;
  state.n8n.lastError = null;
  renderN8n();
}

async function saveN8nWebhook() {
  const wf = state.n8n.workflows.find((item) => item.id === state.n8n.selectedWorkflowId);
  if (!wf) return;
  const pathEl = document.getElementById('n8n-webhook-path');
  const methodEl = document.getElementById('n8n-webhook-method');
  const webhookPath = pathEl ? pathEl.value.trim() : state.n8n.webhookPathDraft;
  const method = methodEl ? methodEl.value : state.n8n.webhookMethodDraft;
  state.n8n.webhookPathDraft = webhookPath;
  state.n8n.webhookMethodDraft = method;
  state.n8n.busy = true;
  state.n8n.lastError = null;
  renderN8n();
  try {
    await api(`/api/integrations/n8n/workflows/${encodeURIComponent(wf.id)}/webhook`, {
      method: 'PUT',
      body: JSON.stringify({ webhookPath, method, workflowName: wf.name })
    });
    showToast(`Saved webhook trigger for "${wf.name}".`);
    await loadN8nStatus();
  } catch (err) {
    state.n8n.lastError = err.message;
    showToast(err.message);
  } finally {
    state.n8n.busy = false;
    renderN8n();
  }
}

async function removeN8nWebhook() {
  const wf = state.n8n.workflows.find((item) => item.id === state.n8n.selectedWorkflowId);
  if (!wf) return;
  state.n8n.busy = true;
  state.n8n.lastError = null;
  renderN8n();
  try {
    await api(`/api/integrations/n8n/workflows/${encodeURIComponent(wf.id)}/webhook`, { method: 'DELETE' });
    state.n8n.webhookPathDraft = '';
    showToast(`Removed webhook configuration for "${wf.name}".`);
    await loadN8nStatus();
  } catch (err) {
    state.n8n.lastError = err.message;
    showToast(err.message);
  } finally {
    state.n8n.busy = false;
    renderN8n();
  }
}

async function triggerN8nWorkflow() {
  const wf = state.n8n.workflows.find((item) => item.id === state.n8n.selectedWorkflowId);
  if (!wf || !wf.webhookConfigured) return;
  const payloadEl = document.getElementById('n8n-trigger-payload');
  const rawPayload = payloadEl ? payloadEl.value : state.n8n.payloadDraft;
  state.n8n.payloadDraft = rawPayload;
  let parsedPayload = {};
  if (rawPayload && rawPayload.trim()) {
    try {
      parsedPayload = JSON.parse(rawPayload);
    } catch (err) {
      state.n8n.lastError = `Invalid JSON payload: ${err.message}`;
      renderN8n();
      return;
    }
    if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
      state.n8n.lastError = 'Trigger payload must be a JSON object.';
      renderN8n();
      return;
    }
  }
  if (!window.confirm(`Trigger configured n8n webhook for "${wf.name}" (${wf.webhookMethod} /${wf.webhookPath})?`)) {
    return;
  }
  state.n8n.busy = true;
  state.n8n.lastError = null;
  state.n8n.lastTriggerResult = null;
  renderN8n();
  try {
    const res = await fetch(`/api/integrations/n8n/workflows/${encodeURIComponent(wf.id)}/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed: true, payload: parsedPayload })
    });
    const data = await res.json();
    state.n8n.lastTriggerResult = data;
    if (!res.ok || data.ok === false) {
      state.n8n.lastError = data.message || data.error || `Trigger failed (HTTP ${res.status})`;
      showToast(state.n8n.lastError);
    } else {
      showToast(data.executionStatus === 'completed'
        ? 'n8n workflow reported completion.'
        : 'n8n webhook request accepted.');
    }
  } catch (err) {
    state.n8n.lastError = err.message;
    state.n8n.lastTriggerResult = { ok: false, executionStatus: 'failed', executionCompleted: false, message: err.message };
    showToast(err.message);
  } finally {
    state.n8n.busy = false;
    renderN8n();
  }
}

function renderN8n() {
  const root = document.getElementById('n8n-content');
  if (!root) return;
  const n8n = state.n8n;
  const st = n8n.status || {};
  const selected = n8n.workflows.find((w) => w.id === n8n.selectedWorkflowId) || null;
  const conn = n8n.connectionResult;
  const triggerRes = n8n.lastTriggerResult;
  const statusTag = (executionStatus) => {
    if (executionStatus === 'completed') return 'tag-green';
    if (executionStatus === 'accepted' || executionStatus === 'response_received') return 'tag-blue';
    if (executionStatus === 'unknown') return 'tag-amber';
    return 'tag-red';
  };
  const formattedResponse = triggerRes?.response !== undefined
    ? (typeof triggerRes.response === 'string' ? triggerRes.response : JSON.stringify(triggerRes.response, null, 2))
    : '';

  root.innerHTML = `<h1 class="page-heading">n8n Integration</h1>
    <p class="muted-text">Connect an external n8n instance using backend environment variables (<code>N8N_BASE_URL</code> and <code>N8N_API_KEY</code>). API keys are never sent to the browser.</p>
    ${n8n.lastError ? `<div class="safety-card safety-red" style="margin:12px 0;padding:10px 14px;" role="alert">${escHtml(n8n.lastError)}</div>` : ''}
    <div class="monitor-grid redesigned-monitor-grid" style="margin-top:14px;">
      <div class="monitor-col">
        <section class="card panel-card">
          <h3>Connection Settings</h3>
          <div class="metrics-row" style="flex-wrap:wrap;gap:8px;margin-bottom:10px;">
            <span class="tag-pill ${st.baseUrlValid ? 'tag-green' : 'tag-red'}">N8N_BASE_URL: ${st.baseUrlValid ? escHtml(st.baseUrlOrigin || 'configured') : 'not configured'}</span>
            <span class="tag-pill ${st.apiKeyConfigured ? 'tag-green' : 'tag-red'}">N8N_API_KEY: ${st.apiKeyConfigured ? 'configured (hidden)' : 'missing'}</span>
            <span class="tag-pill">Timeout: ${Number(st.timeoutMs || 10000)} ms</span>
          </div>
          ${st.baseUrlError ? `<p class="muted-text">${escHtml(st.baseUrlError)}</p>` : ''}
          <div class="workflow-task-actions">
            <button class="btn btn-primary" id="btn-n8n-test" ${n8n.busy ? 'disabled' : ''}>Test Connection</button>
            <button class="btn btn-outline" id="btn-n8n-refresh" ${n8n.busy || !st.configured ? 'disabled' : ''}>Refresh Workflows</button>
          </div>
          ${conn ? `<p style="margin-top:10px;"><span class="tag-pill ${conn.connected ? 'tag-green' : 'tag-red'}">${conn.connected ? 'Connected' : 'Disconnected'}</span> ${escHtml(conn.message || '')}${conn.latencyMs !== undefined ? ` <small class="muted-text">(${Number(conn.latencyMs)} ms)</small>` : ''}</p>` : ''}
        </section>

        <section class="card panel-card">
          <h3>Available Workflows (${n8n.workflows.length})</h3>
          <div id="n8n-workflows-list" class="log-list" style="max-height:360px;overflow-y:auto;">
            ${n8n.workflows.length
              ? n8n.workflows.map((wf) => `<div class="agent-history-item" style="${selected?.id === wf.id ? 'border-color:var(--accent,#2563eb);' : ''}">
                  <div>
                    <strong>${escHtml(wf.name)}</strong>
                    <div class="muted-text">ID: <code>${escHtml(wf.id)}</code></div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
                      <span class="tag-pill ${wf.active ? 'tag-green' : 'tag-amber'}">${wf.active ? 'Active' : 'Inactive'}</span>
                      <span class="tag-pill ${wf.webhookConfigured ? 'tag-blue' : ''}">${wf.webhookConfigured ? `Webhook: /${escHtml(wf.webhookPath)}` : 'No webhook configured'}</span>
                    </div>
                  </div>
                  <button class="btn ${selected?.id === wf.id ? 'btn-primary' : 'btn-outline'} btn-sm" data-n8n-select-id="${escHtml(wf.id)}">${selected?.id === wf.id ? 'Selected' : 'Select'}</button>
                </div>`).join('')
              : `<p class="muted-text">${st.configured ? 'No workflows loaded yet. Click Test Connection or Refresh Workflows.' : 'Set N8N_BASE_URL and N8N_API_KEY in .env and restart FlowPack.'}</p>`}
          </div>
        </section>
      </div>

      <div class="monitor-col">
        <section class="card panel-card">
          <h3>Trigger Selected Workflow</h3>
          ${!selected
            ? '<p class="muted-text">Select a workflow from Available Workflows to configure its webhook trigger and run it.</p>'
            : `<p><strong>${escHtml(selected.name)}</strong> (<code>${escHtml(selected.id)}</code>)</p>
               <label for="n8n-webhook-path">Configured Webhook Path (relative to <code>N8N_BASE_URL</code>)</label>
               <input id="n8n-webhook-path" type="text" maxlength="512" placeholder="webhook/my-workflow" value="${escHtml(n8n.webhookPathDraft)}" ${n8n.busy ? 'disabled' : ''} style="width:100%;margin:6px 0 10px;" />
               <label for="n8n-webhook-method">HTTP Method</label>
               <select id="n8n-webhook-method" ${n8n.busy ? 'disabled' : ''} style="margin:6px 0 10px;">
                 <option value="POST" ${n8n.webhookMethodDraft === 'POST' ? 'selected' : ''}>POST</option>
                 <option value="GET" ${n8n.webhookMethodDraft === 'GET' ? 'selected' : ''}>GET</option>
               </select>
               <div class="workflow-task-actions" style="margin-bottom:14px;">
                 <button class="btn btn-outline" id="btn-n8n-save-webhook" ${n8n.busy ? 'disabled' : ''}>Save Webhook Config</button>
                 <button class="btn btn-outline" id="btn-n8n-remove-webhook" ${n8n.busy || !selected.webhookConfigured ? 'disabled' : ''}>Remove Webhook</button>
               </div>
               <label for="n8n-trigger-payload">JSON Payload (POST only)</label>
               <textarea id="n8n-trigger-payload" rows="4" ${n8n.busy || selected.webhookMethod === 'GET' ? 'disabled' : ''} style="width:100%;margin:6px 0 10px;font-family:Consolas,monospace;">${escHtml(n8n.payloadDraft)}</textarea>
               <div class="workflow-task-actions">
                 <button class="btn btn-primary" id="btn-n8n-trigger" ${n8n.busy || !selected.webhookConfigured ? 'disabled' : ''}>Trigger Workflow</button>
                 ${!selected.webhookConfigured ? '<span class="muted-text">Save a webhook path first.</span>' : ''}
               </div>`}
        </section>

        <section class="card panel-card">
          <h3>Execution Result</h3>
          <div id="n8n-last-result">
            ${!triggerRes
              ? '<p class="muted-text">Webhook responses and execution outcomes appear here. Accepted requests are distinguished from completed executions.</p>'
              : `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">
                  <span class="tag-pill ${statusTag(triggerRes.executionStatus)}">${escHtml(triggerRes.executionStatus || 'unknown')}</span>
                  ${triggerRes.requestStatus ? `<span class="tag-pill">Request: ${escHtml(triggerRes.requestStatus)}</span>` : ''}
                  ${triggerRes.httpStatus ? `<span class="tag-pill">HTTP ${Number(triggerRes.httpStatus)}</span>` : ''}
                  ${triggerRes.executionId ? `<code>Execution: ${escHtml(triggerRes.executionId)}</code>` : ''}
                  ${triggerRes.durationMs !== undefined ? `<small class="muted-text">${Number(triggerRes.durationMs)} ms</small>` : ''}
                </div>
                <p><strong>${triggerRes.executionCompleted ? 'Execution completed.' : 'Execution completion not confirmed.'}</strong> ${escHtml(triggerRes.message || '')}</p>
                ${formattedResponse ? `<pre style="max-height:220px;overflow:auto;">${escHtml(formattedResponse)}</pre>` : ''}`}
          </div>
        </section>
      </div>
    </div>`;
}

// GALLERY RENDER
function renderGallery() {
  const grid = document.getElementById('workflow-cards-grid');
  const items = state.workflows.filter((workflow) => state.gallerySubtab === 'installed' ? workflow.isInstalled : !workflow.isInstalled);

  document.getElementById('subtab-library').classList.toggle('active', state.gallerySubtab === 'library');
  document.getElementById('subtab-installed').classList.toggle('active', state.gallerySubtab === 'installed');

  if (items.length === 0) {
    grid.innerHTML = `<div class="card panel-card">${state.gallerySubtab === 'installed' ? 'No installed workflows yet. Install one from Library or import a package.' : 'All available workflows are installed.'}</div>`;
  } else {
    grid.innerHTML = items.map((wf) => {
      const actionButtons = state.gallerySubtab === 'installed'
        ? `<button class="btn btn-outline" data-action="export-workflow" data-id="${escHtml(wf.id)}">Export .flowpack</button>
           <button class="btn btn-outline" data-action="open-browse" data-id="${escHtml(wf.id)}">Browse</button>
           <button class="btn btn-outline" data-action="review-permissions" data-id="${escHtml(wf.id)}">Review permissions</button>
           <button class="btn btn-primary" data-action="use-workflow" data-id="${escHtml(wf.id)}">▶ Use</button>`
    : `<button class="btn btn-outline" data-action="open-browse" data-id="${escHtml(wf.id)}">Browse</button>
           <button class="btn btn-primary" data-action="install" data-id="${escHtml(wf.id)}">Install</button>`;

      return `
        <article class="card wf-card workflow-simple-card">
          <h3 class="wf-title">${escHtml(wf.name)}</h3>
          ${state.gallerySubtab === 'installed' ? `<p class="muted-text">v${escHtml(wf.installedMeta?.installedVersion || wf.version || '1.0')} | ${escHtml(wf.installedMeta?.status || 'installed')}</p>` : ''}
          ${state.gallerySubtab === 'installed' ? `<div class="workflow-prompts"><strong>Prompts</strong><ul>${(wf.whatItDoes || []).slice(0, 4).map((prompt) => `<li>${escHtml(prompt)}</li>`).join('')}</ul></div>` : ''}
          <div class="wf-actions">${actionButtons}</div>
        </article>
      `;
    }).join('');
  }

  const selectedWf = state.workflows.find((w) => w.id === state.selectedWorkflowId);
  const modal = document.getElementById('workflow-modal');
  const modalContent = document.getElementById('workflow-modal-content');
  if (state.importPreview) {
    const preview = state.importPreview;
    const permissions = preview.workflow.permissions || {};
    const paths = [...(permissions.READ || permissions.readPaths || []).map((value) => `Read: ${value}`), ...(permissions.WRITE || permissions.writePaths || []).map((value) => `Write: ${value}`), ...(permissions.ALLOWED_DELETE_PREFIXES || permissions.deletePaths || []).map((value) => `Delete: ${value}`)];
    const requested = permissions.actionPermissions || {};
    const defaults = buildInstallPermissionDefaults(permissions);
    const actions = [['read','Read files'],['write','Write files'],['create','Create folders'],['execute_workflow','Run workflow'],['copy','Copy files'],['generate_document','Generate reports and spreadsheets'],['move','Move files'],['rename','Rename files'],['delete','Delete files']];
    const requirements = preview.manifest?.environmentRequirements || [];
    modalContent.innerHTML = `<div class="modal-header"><h3 id="workflow-modal-title">Review package: ${escHtml(preview.workflow.name)}</h3><button class="icon-btn" id="btn-close-workflow-modal" aria-label="Close">×</button></div><div class="modal-body"><p>Version ${escHtml(preview.workflow.version)} | ${preview.legacy ? 'Legacy JSON package' : 'Verified .flowpack manifest and checksum'} | ${preview.existing ? `Local conflict: v${escHtml(preview.existing.version || '?')}` : 'Not installed on this Local Agent'}</p><p>${escHtml(preview.workflow.description || '')}</p><h4>Environment requirements</h4><ul class="perm-list">${requirements.map((item) => `<li>${escHtml(item)}</li>`).join('') || '<li>None declared.</li>'}</ul><h4>Requested paths</h4><ul class="perm-list">${paths.map((line) => `<li>${escHtml(line)}</li>`).join('') || '<li>No paths declared.</li>'}</ul><h4>Approve actions</h4><div class="permission-action-list">${actions.map(([key,label]) => `<label class="permission-action"><input type="checkbox" data-package-action="${key}" ${defaults[key] ? 'checked' : ''}><span>${label}${requested[key] ? ' (requested)' : ''}</span></label>`).join('')}</div>${preview.existing ? '<label class="permission-action"><input type="checkbox" id="package-replace-existing"><span>Replace the existing local workflow and its approved grants</span></label>' : ''}<label class="permission-action"><input type="checkbox" id="package-install-approval"><span>I reviewed and approve installing this workflow and the selected permissions</span></label><button class="btn btn-primary btn-block" id="btn-confirm-package-install" disabled>Install on this Local Agent</button></div>`;
    modal.classList.remove('hidden');
    return;
  }
  if (!selectedWf || !state.drawerMode) {
    modal.classList.add('hidden');
    modalContent.innerHTML = '';
    return;
  }
  const perms = selectedWf.permissions || {};
  if (state.drawerMode === 'browse') {
    modalContent.innerHTML = `<div class="modal-header"><h3 id="workflow-modal-title">${escHtml(selectedWf.name)}</h3><button class="icon-btn" id="btn-close-workflow-modal" aria-label="Close">×</button></div><div class="modal-body"><p>${escHtml(selectedWf.description || '')}</p><ul class="drawer-bullets">${(selectedWf.whatItDoes || []).slice(0, 4).map((line) => `<li>${escHtml(line)}</li>`).join('')}</ul></div>`;
    if (selectedWf.isInstalled) modalContent.querySelector('.modal-body').insertAdjacentHTML('beforeend', `<button class="btn btn-outline" id="btn-modal-export-workflow" data-id="${escHtml(selectedWf.id)}">Export .flowpack</button>`);
  } else if (state.drawerMode === 'permissions') {
    const grants = selectedWf.installedMeta?.approvedGrants || {};
    const actionPermissions = grants.actionPermissions || { read: true, write: true, create: true, move: false, copy: false, delete: false, rename: false, execute_workflow: true, generate_document: false };
    const read = (grants.READ || []).join('\n');
    const write = (grants.WRITE || []).join('\n');
    const actionRows = [['read','Read files'],['write','Write files'],['create','Create folders'],['copy','Copy files'],['generate_document','Generate reports and spreadsheets'],['move','Move files'],['rename','Rename files'],['delete','Delete files'],['execute_workflow','Run workflow']];
    modalContent.innerHTML = `<div class="modal-header"><h3 id="workflow-modal-title">Review ${escHtml(selectedWf.name)} permissions</h3><button class="icon-btn" id="btn-close-workflow-modal" aria-label="Close">×</button></div><div class="modal-body"><p>Enter workspace-relative paths. Every path is checked against the sandbox and protected directories before saving.</p><label for="permission-read-paths">READ paths, one per line</label><textarea id="permission-read-paths">${escHtml(read)}</textarea><label for="permission-write-paths">WRITE paths, one per line</label><textarea id="permission-write-paths">${escHtml(write)}</textarea><h4>Allowed actions</h4><div class="permission-action-list">${actionRows.map(([key,label]) => `<label class="permission-action"><input type="checkbox" data-permission-action="${key}" ${actionPermissions[key] ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div><button class="btn btn-primary btn-block" id="btn-modal-save-permissions" data-id="${escHtml(selectedWf.id)}">Save reviewed permissions</button></div>`;
  } else {
    const permissionLines = [...(perms.READ || perms.readPaths || []).map((value) => `Read: ${value}`), ...(perms.WRITE || perms.writePaths || []).map((value) => `Write: ${value}`), ...(perms.ALLOWED_DELETE_PREFIXES || perms.deletePaths || []).map((value) => `Delete (recoverable): ${value}`)];
    const requested = perms.actionPermissions && typeof perms.actionPermissions === 'object' ? perms.actionPermissions : {};
    const defaults = buildInstallPermissionDefaults(perms);
    const actionRows = [['read','Read files'],['write','Write files'],['create','Create folders'],['execute_workflow','Run workflow'],['copy','Copy files'],['generate_document','Generate reports and spreadsheets'],['move','Move files'],['rename','Rename files'],['delete','Delete files']];
    modalContent.innerHTML = `<div class="modal-header"><h3 id="workflow-modal-title">${escHtml(selectedWf.name)}</h3><button class="icon-btn" id="btn-close-workflow-modal" aria-label="Close">×</button></div><div class="modal-body"><h4>Required paths</h4><ul class="perm-list">${permissionLines.map((line) => `<li>${escHtml(line)}</li>`).join('') || '<li>No filesystem permissions declared.</li>'}</ul><h4>Approve action permissions</h4><p class="muted-text">Elevated permissions are unchecked by default. Select only the actions you explicitly approve.</p><div class="permission-action-list">${actionRows.map(([key, label]) => `<label class="permission-action"><input type="checkbox" data-install-permission-action="${key}" ${defaults[key] ? 'checked' : ''}><span>${label}${requested[key] === true ? ' <small class="muted-text">(Requested by workflow)</small>' : ''}</span></label>`).join('')}</div><button class="btn btn-primary btn-block" id="btn-modal-install" data-id="${escHtml(selectedWf.id)}">Install Now</button></div>`;
  }
  modal.classList.remove('hidden');
}

function getMonitorRunReadiness(explicitWorkflow = null) {
  const workflow = explicitWorkflow
    || state.workflows.find((item) => item.id === state.monitorWorkflowId)
    || state.workflows.find((item) => item.isInstalled)
    || state.workflows[0];
  if (!workflow) {
    return { enabled: false, workflow: null, reason: 'Select or install a workflow from Gallery first.' };
  }
  if (!workflow.isInstalled) {
    return { enabled: false, workflow, reason: 'Install this workflow from Gallery before running it.' };
  }
  const actionPerms = workflow.installedMeta?.approvedGrants?.actionPermissions;
  if (actionPerms && actionPerms.execute_workflow === false) {
    return { enabled: false, workflow, reason: 'Enable "Run workflow" permission for this workflow before running.' };
  }
  const readGrants = workflow.installedMeta?.approvedGrants?.READ || workflow.permissions?.READ || workflow.permissions?.readPaths || [];
  const writeGrants = workflow.installedMeta?.approvedGrants?.WRITE || workflow.permissions?.WRITE || workflow.permissions?.writePaths || [];
  if (!readGrants.length || !writeGrants.length) {
    return { enabled: false, workflow, reason: 'Workflow requires approved READ and WRITE folders.' };
  }
  const task = state.activeAgentTask?.workflowId === workflow.id ? state.activeAgentTask : null;
  const busy = Boolean(task && ['pending', 'planning', 'running', 'waiting_approval', 'paused', 'awaiting_clarification', 'awaiting_plan_confirmation', 'awaiting_action_plan'].includes(task.status));
  if (busy) {
    return { enabled: false, workflow, reason: 'Execution is currently active. Stop or finish it before starting another run.' };
  }
  const reviewPending = Boolean(task?.status === 'completed' && (!task.reviewDecision || task.reviewDecision === 'undo_partial'));
  if (reviewPending) {
    return { enabled: false, workflow, reason: 'Keep or Undo the completed execution before starting a new run.' };
  }
  if (!String(state.monitorTargetPath || '').trim()) {
    return { enabled: false, workflow, reason: 'Select an authorized input folder to enable Run Workflow.' };
  }
  if (!String(state.monitorTaskDescription || '').trim()) {
    return { enabled: false, workflow, reason: 'Enter a description of what the workflow should do to enable Run Workflow.' };
  }
  return { enabled: true, workflow, reason: '' };
}

// EXECUTION MONITOR RENDER
function renderMonitor() {
  const root = document.getElementById('monitor-content');
  const workflow = state.workflows.find((item) => item.id === state.monitorWorkflowId) || state.workflows.find((item) => item.isInstalled) || state.workflows[0];
  if (!workflow) { root.innerHTML = '<div class="card panel-card">Install a workflow from Gallery to begin.</div>'; return; }
  if (!state.monitorWorkflowId) state.monitorWorkflowId = workflow.id;
  const task = state.activeAgentTask?.workflowId === workflow.id ? state.activeAgentTask : null;
  const busy = Boolean(task && ['pending', 'planning', 'running', 'waiting_approval', 'paused', 'awaiting_clarification', 'awaiting_plan_confirmation', 'awaiting_action_plan'].includes(task.status));
  const review = task?.status === 'completed' && !task.reviewDecision;
  const grants = workflow.installedMeta?.approvedGrants?.READ || workflow.permissions?.READ || [];
  const folders = collectAuthorizedFolders(grants, state.availableFolders);
  const selectedTargetKey = normalizeFolderPath(state.monitorTargetPath).toLowerCase();
  const readiness = getMonitorRunReadiness(workflow);
  const plan = task?.pendingActionPlan?.map((item) => `${item.tool}: ${JSON.stringify(item.args || {})}`) || [];
  const labels = { pending: 'Analyzing workspace', planning: 'Generating execution plan', awaiting_plan_confirmation: 'Waiting for approval', awaiting_action_plan: 'Waiting for approval', waiting_approval: 'Waiting for approval', running: 'Executing plan', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', denied: 'Cancelled', paused: 'Paused' };
  const mr = { started: 'अंमलबजावणी सुरू झाली.', context_discovered: 'परवानगी असलेल्या कार्यक्षेत्राचे विश्लेषण झाले.', plan_preview_ready: 'योजना तपासणीसाठी तयार आहे.', context_confirmed: 'कार्याचा संदर्भ मंजूर झाला.', action_plan_ready: 'Gemini ने कृती योजना तयार केली.', action_plan_confirmed: 'कृती योजना मंजूर झाली.', approval_required: 'कृतीसाठी तुमची मंजुरी आवश्यक आहे.', approval_granted: 'मंजूर केलेली कृती पूर्ण झाली.', approval_denied: 'कृती नाकारली; ती चालवली नाही.', tool_call: 'साधनाची विनंती झाली.', tool_result: 'कृती पूर्ण झाली.', tool_error: 'कृती अयशस्वी झाली.', completed: 'कार्य पूर्ण झाले.', failed: 'कार्य अयशस्वी झाले.', cancelled: 'कार्य रद्द झाले.', kept: 'परिणाम जतन केला.', undone: 'बदल पूर्ववत केले.', undo_partial: 'काही बदल पूर्ववत झाले; काही पुनर्प्राप्ती आवश्यक आहे.' };
  const elapsed = task?.createdAt ? Math.max(0, ((task.completedAt ? new Date(task.completedAt) : new Date()) - new Date(task.createdAt)) / 1000) : null;
  root.innerHTML = `<h1 class="page-heading">${escHtml(workflow.name)}</h1>
    <section class="monitor-input-grid"><div class="card panel-card input-box"><h3>Upload Folder</h3><label for="monitor-target-path">Select an approved input folder</label><select id="monitor-target-path" ${busy ? 'disabled' : ''}><option value="">Choose an approved folder</option>${folders.map((folder) => `<option value="${escHtml(folder)}" ${normalizeFolderPath(folder).toLowerCase() === selectedTargetKey ? 'selected' : ''}>${escHtml(folder)}</option>`).join('')}</select><p class="muted-text">Folders are limited to installed READ permissions.</p></div><div class="card panel-card input-box"><h3>Description</h3><textarea id="monitor-task-description" maxlength="4000" ${busy ? 'disabled' : ''} placeholder="Describe what you want the workflow to do.">${escHtml(state.monitorTaskDescription)}</textarea></div></section>
    <div class="run-actions"><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;"><button class="btn btn-primary btn-lg" id="btn-workflow-agent-run" data-wf-id="${escHtml(workflow.id)}" ${readiness.enabled ? '' : 'disabled'}>Run Workflow</button><span id="monitor-run-hint" class="muted-text" role="status">${escHtml(readiness.reason)}</span></div><button class="btn btn-outline btn-lg" id="btn-agent-cancel" ${busy ? '' : 'disabled'}>Stop</button></div>
    <div class="monitor-grid redesigned-monitor-grid"><div class="monitor-col">
    <section class="card panel-card scroll-box planning-box"><h3>Agentic Planning</h3><strong>${escHtml(task ? (labels[task.status] || task.status.replaceAll('_', ' ')) : 'Waiting for input')}</strong>${task?.contextSnapshot ? `<p>Workspace: ${escHtml(task.contextSnapshot.summary?.workspace || task.targetPath || '')}</p>` : ''}${plan.length ? `<ol>${plan.map((line) => `<li>${escHtml(line)}</li>`).join('')}</ol>` : task?.finalResponse ? `<p>${escHtml(task.finalResponse)}</p>` : '<p class="muted-text">Gemini’s generated operation plan will appear here after analysis and context review.</p>'}${task?.pendingApproval ? `<div class="approval-callout"><p>${escHtml(task.pendingApproval.approval?.reason || task.pendingApproval.tool)}</p><button class="btn btn-primary" id="btn-agent-approve">Accept</button> <button class="btn btn-outline" id="btn-agent-deny">Deny</button></div>` : ''}${task?.status === 'awaiting_action_plan' ? '<button class="btn btn-primary" id="btn-action-plan-approve">Accept Plan</button> <button class="btn btn-outline" id="btn-action-plan-reject">Deny Plan</button>' : ''}</section>
    <section class="card panel-card approval-box"><h3>Approval / Notifications</h3>${!task ? '<p class="muted-text">Execution notifications appear here.</p>' : `<p>${escHtml(task.status === 'completed' ? 'Execution completed. Review the output before choosing Keep or Undo All.' : task.status === 'awaiting_plan_confirmation' ? (task.contextSnapshot?.summary?.scanIncomplete ? `Workspace scan was incomplete (${task.contextSnapshot.summary.scanCompletionReason || 'INCOMPLETE'}). Rescan before confirming.` : 'Gemini analyzed the workspace. Accept the context to continue.') : task.status === 'waiting_approval' || task.status === 'awaiting_action_plan' ? 'Your approval is required to continue.' : task.finalResponse || labels[task.status] || task.status)}</p>${task.status === 'awaiting_plan_confirmation' ? `${task.contextSnapshot?.summary?.scanIncomplete ? '<button class="btn btn-primary" id="btn-notice-context-rescan">Rescan Workspace</button> ' : '<button class="btn btn-primary" id="btn-context-confirm">Accept Context</button> '}<button class="btn btn-outline" id="btn-action-plan-reject">Deny</button>` : ''}${task.status === 'completed' ? '<button class="btn btn-outline" id="btn-skip-notice">Skip</button>' : ''}${task.status === 'completed' && task.generatedPaths?.length ? `<button class="btn btn-outline" id="btn-open-output" data-path="${escHtml(task.generatedPaths.at(-1))}">Open Output Folder</button>` : ''}${task.status === 'paused' ? '<button class="btn btn-primary" id="btn-agent-resume">Resume</button>' : ''}`}</section>
    </div><div class="monitor-col"><section class="card panel-card scroll-box audit-box"><h3>Audit Log</h3><div class="log-list">${task?.timeline?.length ? task.timeline.map((event) => { const target = event.args?.source || event.args?.destination || event.args?.path || event.result?.data?.path || event.result?.data?.destination; return `<div class="log-row audit-event"><span class="log-ts">${escHtml(new Date(event.at).toLocaleString())}</span><div class="log-msg"><strong>${escHtml(event.tool || event.type.replaceAll('_', ' '))}</strong><span>English: ${escHtml(event.description)}</span><span lang="mr">मराठी: ${escHtml(mr[event.type] || 'कारवाईची नोंद सुरक्षित ठेवली आहे.')}</span>${target ? `<small>${escHtml(target)}</small>` : ''}</div></div>`; }).join('') : '<p class="muted-text">Audit events appear here in English and Marathi.</p>'}</div><div class="review-actions"><button class="btn btn-outline" id="btn-monitor-undo" ${review || task?.reviewDecision === 'undo_partial' ? '' : 'disabled'}>${task?.reviewDecision === 'undo_partial' ? 'Retry Safe Recovery' : 'Undo All'}</button><button class="btn btn-primary" id="btn-monitor-keep" ${review ? '' : 'disabled'}>Keep</button></div>${task?.undoResults ? `<p>${task.undoResults.reverted.length} reverted; ${task.undoResults.skipped.length} need recovery.</p><ul>${[...task.undoResults.reverted, ...task.undoResults.skipped].map((entry) => `<li>${escHtml(entry)}</li>`).join('')}</ul>` : ''}</section>
    <section class="card panel-card progress-box"><h3>Execution Progress</h3>${busy ? '<div class="indeterminate-progress"></div>' : ''}<strong>${task?.status === 'completed' ? '100%' : busy ? 'In progress' : '—'}</strong><p>${escHtml(workflow.name)}</p><p>Manual time: Not measured (no human baseline is recorded)</p><p>Tools used: ${Number(task?.toolCalls || 0)}</p><p>Agent timing: ${elapsed === null ? 'Not recorded' : `${elapsed.toFixed(1)} seconds total`}</p></section></div></div>${renderContextReview(task)}${renderOrganizationPlanReview(task)}${renderOrganizationExecutionMonitor(task)}`;
}

function renderContextReview(task) {
  const context = task?.contextSnapshot;
  if (!context) return '';
  const summary = context.summary || {};
  const mappings = summary.mappings || [];
  const scanIncomplete = Boolean(summary.scanIncomplete);
  const contentLimited = Boolean(summary.contentAnalysisLimited);
  const duplicateIncomplete = summary.duplicateAnalysisComplete === false || summary.hashingComplete === false;
  return `<section class="card panel-card context-review"><h3>Workspace Context · v${escHtml(context.contextVersion || 1)}</h3>
    <p class="muted-text">Analyzed ${escHtml(summary.workspace || context.workspace || 'authorized workspace')} · ${summary.counts?.folders || 0} folders · ${summary.counts?.files || 0} files · ${escHtml(summary.scannedAt || context.scannedAt || '')}</p>
    ${scanIncomplete ? `<div class="approval-callout" role="alert"><strong>Warning: Incomplete workspace scan (${escHtml(summary.scanCompletionReason || 'INCOMPLETE')})</strong><p>Discovered ${Number(summary.counts?.files || 0)} file(s)${Number(summary.contentFilesSkipped || 0) > 0 ? `; ${Number(summary.contentFilesSkipped)} file(s) skipped from content extraction` : ''}. Normal planning confirmation is blocked until a complete scan succeeds.</p>${summary.scanWarnings?.length ? `<ul>${summary.scanWarnings.map((w) => `<li>${escHtml(w.path || '')} ${escHtml(w.message || w.code || '')}</li>`).join('')}</ul>` : ''}</div>` : ''}
    ${duplicateIncomplete ? `<div class="approval-callout" role="alert"><strong>Duplicate analysis incomplete</strong><p>${escHtml(summary.duplicateAnalysisWarning || 'Exact duplicates were computed only over successfully hashed files; some files could not be verified.')}</p>${summary.hashingIncompleteFiles?.length ? `<ul>${summary.hashingIncompleteFiles.slice(0, 10).map((f) => `<li>${escHtml(f.path)} · ${escHtml(f.reason || f.code || '')}</li>`).join('')}</ul>` : ''}</div>` : ''}
    ${contentLimited ? `<div class="approval-callout"><strong>Content analysis limit reached</strong><p>Analyzed ${Number(summary.contentFilesAnalyzed || 0)} file(s); ${Number(summary.contentFilesSkipped || 0)} file(s) were skipped (limit: ${Number(summary.contentAnalysisLimit || 0)} documents or 5 MB per document) and flagged for review.</p></div>` : ''}
    ${summary.summaryTruncated ? `<p class="muted-text">Note: One or more display sections in this summary are truncated due to UI/prompt size limits.</p>` : ''}
    ${task.taskContext?.actionPermissions ? `<div class="permission-summary"><strong>Installed operation permissions</strong><div>${Object.entries(task.taskContext.actionPermissions).map(([name, allowed]) => `<span class="tag-pill ${allowed ? 'tag-green' : 'tag-red'}">${escHtml(name.replaceAll('_', ' '))}: ${allowed ? 'allowed' : 'denied'}</span>`).join('')}</div></div>` : ''}
    <div class="metrics-row"><span>Supported files: <strong>${summary.counts?.supportedFiles || 0}</strong></span><span>Unsupported: <strong>${summary.counts?.unsupportedFiles || 0}</strong></span><span>Empty folders: <strong>${summary.emptyFolders?.length || 0}</strong></span></div>
    ${mappings.length ? `<h4>Proposed folder mappings</h4><div class="context-mappings">${mappings.map((mapping) => `<label class="context-mapping"><input type="checkbox" class="context-reject-mapping" value="${escHtml(mapping.sourcePath)}" ${task.status === 'awaiting_plan_confirmation' && !scanIncomplete ? '' : 'disabled'} /><span><strong>${escHtml(mapping.sourcePath)}</strong> → <code>${escHtml(mapping.destinationPath)}</code><small>${Math.round((mapping.confidence || 0) * 100)}% · ${escHtml(mapping.explanation || '')}</small></span></label>`).join('')}</div>` : '<p class="muted-text">No folder mappings were inferred from this workspace.</p>'}
    ${summary.missing?.length ? `<h4>Missing</h4><ul>${summary.missing.map((item) => `<li>${escHtml(item.expected)}: ${escHtml(item.reason || 'No matching folder found.')}</li>`).join('')}</ul>` : ''}
    ${summary.unexpected?.length ? `<h4>Unmatched folders</h4><ul>${summary.unexpected.slice(0, 30).map((item) => `<li>${escHtml(item.path)} · preserved</li>`).join('')}</ul>` : ''}
    ${summary.supportedFiles?.length ? `<details><summary>Supported files (${summary.supportedFiles.length}${summary.sectionTruncation?.supportedFiles?.truncated ? ` of ${summary.sectionTruncation.supportedFiles.totalCount}` : ''})</summary><ul>${summary.supportedFiles.slice(0, 80).map((file) => `<li>${escHtml(file.path)} · ${escHtml((file.semanticLabels || []).join(', ') || file.extension)}</li>`).join('')}</ul></details>` : ''}
    ${summary.unsupportedFiles?.length ? `<details><summary>Unsupported or unknown formats (${summary.unsupportedFiles.length})</summary><ul>${summary.unsupportedFiles.slice(0, 80).map((file) => `<li>${escHtml(file.path)} · ${escHtml(file.extension || 'no extension')}</li>`).join('')}</ul></details>` : ''}
    ${summary.warnings?.length ? `<details><summary>Scan notes (${summary.warnings.length})</summary><ul>${summary.warnings.slice(0, 30).map((warning) => `<li>${escHtml(warning.path || '')} ${escHtml(warning.message || warning.code || '')}</li>`).join('')}</ul></details>` : ''}
    ${task.status === 'awaiting_clarification' && task.pendingClarification ? `<div class="context-clarification"><h4>Clarification needed</h4><p>${escHtml(task.pendingClarification.question || 'Which discovered folder should be used?')}</p><input id="context-clarification-answer" type="text" maxlength="500" placeholder="Enter a folder path, or say both" /><button class="btn btn-primary" id="btn-context-clarify">Submit answer</button></div>` : ''}
    ${task.status === 'awaiting_plan_confirmation' ? `<div class="workflow-task-actions">${scanIncomplete ? `<button class="btn btn-primary" id="btn-context-rescan">Rescan workspace</button> <button class="btn btn-primary" id="btn-context-confirm" disabled>Confirm context &amp; start</button><span class="muted-text">Confirmation is disabled until a complete scan succeeds.</span>` : `${task.workflowId === 'college-submission-organizer' ? '<button class="btn btn-outline" id="btn-generate-org-plan">Preview organization plan</button> ' : ''}<button class="btn btn-primary" id="btn-context-confirm">Confirm context &amp; start</button><span class="muted-text">Check mappings to reject them before starting.</span>`}</div>` : ''}
  </section>`;
}

function renderOrganizationPlanReview(task) {
  const result = task?.organizationPlan;
  if (!result) return '';
  const review = result.humanReview || {};
  const validated = result.validatedPlan || {};
  const vCounts = validated.counts || {};
  const rCounts = review.counts || {};
  const approval = task?.planApproval || { status: 'pending' };
  const permVal = validated.permissionValidation || {};
  const riskVal = validated.riskValidation || {};
  const collisions = validated.collisions || [];
  const blockers = validated.blockingConditions || [];
  const valErrors = validated.validationErrors || [];
  const ops = validated.operations || result.plan?.operations || [];
  const scanIncomplete = Boolean(task?.contextSnapshot?.scanIncomplete || result?.completeness?.scanIncomplete);

  if (result.blocked) {
    return `<section class="card panel-card"><h3>Organization Plan Blocked (${escHtml(result.reason || 'INCOMPLETE')})</h3><div class="approval-callout" role="alert"><p>${escHtml(result.message)}</p></div></section>`;
  }

  const approvalDisabled = Boolean(
    scanIncomplete ||
    !validated.valid ||
    !validated.canApprove ||
    !permVal.valid ||
    blockers.length > 0 ||
    valErrors.length > 0 ||
    approval.status === 'approved' ||
    approval.status === 'invalidated'
  );
  const catSummary = Object.entries(review.proposedCategoryDistribution || {}).map(([cat, count]) => `${cat}: ${count}`).join(' · ');

  return `<section class="card panel-card organization-plan-review"><h3>Validated Organization Plan &amp; Approval</h3>
    <p class="muted-text">Plan review and approval only — approving this plan does not execute any copy, move, rename, delete, or folder creation operation.</p>
    <div class="metrics-row">
      <span>Scanned: <strong>${Number(vCounts.totalScannedFiles ?? review.totalFilesConsidered ?? 0)}</strong></span>
      <span>Proposed COPY: <strong>${Number(vCounts.copyCount ?? rCounts.proposedForOrganization ?? 0)}</strong></span>
      <span>Review required: <strong>${Number(vCounts.reviewCount ?? rCounts.requiringReview ?? 0)}</strong></span>
      <span>Skipped: <strong>${Number(vCounts.skippedCount ?? rCounts.skipped ?? 0)}</strong></span>
      <span>Not proposed: <strong>${Number(vCounts.notProposedCount ?? 0)}</strong></span>
    </div>
    <div class="permission-summary">
      <strong>Permission validation:</strong>
      <span class="tag-pill ${permVal.readGranted ? 'tag-green' : 'tag-red'}">READ: ${permVal.readGranted ? 'allowed' : 'blocked'}</span>
      <span class="tag-pill ${permVal.writeGranted ? 'tag-green' : 'tag-red'}">WRITE: ${permVal.writeGranted ? 'allowed' : 'blocked'}</span>
      <span class="tag-pill ${permVal.copyGranted ? 'tag-green' : 'tag-red'}">COPY: ${permVal.copyGranted ? 'allowed' : 'missing'}</span>
      <span class="tag-pill tag-green">DELETE/MOVE: not required</span>
    </div>
    <div class="permission-summary">
      <strong>Risk validation:</strong>
      <span class="tag-pill ${riskVal.batchRisk === 'critical' || riskVal.batchRisk === 'high' ? 'tag-red' : 'tag-green'}">Batch risk: ${escHtml(riskVal.batchRisk || 'low')}</span>
      <span>High-risk review triggers: <strong>${Number(riskVal.highRiskReasonsCount || 0)}</strong></span>
    </div>
    <div class="permission-summary">
      <strong>Approval status:</strong>
      <span class="tag-pill ${approval.status === 'approved' ? 'tag-green' : approval.status === 'invalidated' || approval.status === 'rejected' ? 'tag-red' : ''}">${escHtml(String(approval.status || 'pending').toUpperCase())}</span>
      ${approval.approvedPlanId ? `<code>Plan: ${escHtml(approval.approvedPlanId)}</code>` : ''}
      ${approval.planFingerprint ? `<small class="muted-text">SHA-256: ${escHtml(approval.planFingerprint.slice(0, 16))}…</small>` : ''}
      ${approval.approvedAt ? `<small class="muted-text">Approved at ${escHtml(approval.approvedAt)}</small>` : ''}
      ${approval.invalidationReason ? `<p class="muted-text">Invalidated: ${escHtml(approval.invalidationReason)}</p>` : ''}
    </div>
    ${catSummary ? `<p><strong>Category distribution:</strong> ${escHtml(catSummary)}</p>` : ''}
    ${collisions.length ? `<div class="approval-callout" role="alert"><strong>Destination collisions (${collisions.length})</strong><ul>${collisions.map((c) => `<li>${escHtml(c.type)}: ${escHtml(c.reason)}</li>`).join('')}</ul></div>` : ''}
    ${blockers.length ? `<div class="approval-callout" role="alert"><strong>Blocking conditions (${blockers.length})</strong><ul>${blockers.map((b) => `<li>${escHtml(b.code)}: ${escHtml(b.message)}</li>`).join('')}</ul></div>` : ''}
    ${review.contextCompletenessWarnings?.length ? `<div class="approval-callout"><strong>Completeness notices</strong><ul>${review.contextCompletenessWarnings.map((w) => `<li>${escHtml(w)}</li>`).join('')}</ul></div>` : ''}
    ${review.duplicateWarnings?.length ? `<div class="approval-callout"><strong>Duplicate notices</strong><ul>${review.duplicateWarnings.map((w) => `<li>${escHtml(w)}</li>`).join('')}</ul></div>` : ''}
    ${ops.length ? `<details open><summary>Validated operations (${ops.length})</summary><ul>${ops.slice(0, 120).map((op) => `<li><strong>[${escHtml(op.operationType)}]</strong> <code>${escHtml(op.sourceRelativePath)}</code> → <code>${escHtml(op.calculatedDestinationPath || op.recommendedDestinationLabel || op.suggestedDestinationCategory)}</code> (${Math.round((op.confidence || 0) * 100)}%)${op.requiresUserReview ? ' <span class="tag-pill">Review required</span>' : ''}<br><small>Source hash: ${escHtml(op.sourceMetadata?.sha256 ? op.sourceMetadata.sha256.slice(0, 12) + '…' : op.sourceMetadata?.hashStatus || 'none')} · ${Number(op.sourceMetadata?.size ?? 0)} B · ${escHtml(op.reasoning || '')}</small>${op.warnings?.length ? `<br><small class="muted-text">Warnings: ${escHtml(op.warnings.join('; '))}</small>` : ''}</li>`).join('')}</ul></details>` : '<p class="muted-text">No operations proposed.</p>'}
    <div class="workflow-task-actions">
      <button class="btn btn-primary" id="btn-approve-org-plan" data-plan-id="${escHtml(validated.planId || '')}" data-plan-fp="${escHtml(result.planFingerprint || '')}" ${approvalDisabled ? 'disabled' : ''}>Approve validated plan (no execution)</button>
      <button class="btn btn-outline" id="btn-reject-org-plan" data-plan-id="${escHtml(validated.planId || '')}" data-plan-fp="${escHtml(result.planFingerprint || '')}" ${approval.status === 'rejected' || approval.status === 'invalidated' ? 'disabled' : ''}>Reject plan</button>
    </div>
  </section>`;
}

function renderOrganizationExecutionMonitor(task) {
  const exec = task?.organizationExecution;
  const approval = task?.planApproval;
  if (!exec && approval?.status !== 'approved') return '';

  if (!exec && approval?.status === 'approved') {
    return `<section class="card panel-card org-execution-panel"><h3>Safe Copy Execution</h3>
      <p class="muted-text">Approved plan <code>${escHtml(approval.approvedPlanId || '')}</code> (${escHtml((approval.approvalFingerprint || '').slice(0, 16))}…) is ready for verified sequential COPY execution. Originals will never be overwritten, moved, or deleted.</p>
      <div class="workflow-task-actions">
        <button class="btn btn-primary" id="btn-execute-org-plan">Start execution</button>
        <button class="btn btn-outline" id="btn-refresh-org-exec">Refresh execution state</button>
      </div>
    </section>`;
  }

  const allOps = Array.isArray(exec.operations) ? exec.operations : [];
  const filter = state.orgExecFilter || 'all';
  const filteredOps = allOps.filter((op) => {
    if (filter === 'copied') return op.status === 'copied';
    if (filter === 'unresolved') return ['failed', 'recovery_required', 'cancelled', 'pending', 'in_progress', 'preserved_review', 'preserved_skipped', 'preserved_not_proposed'].includes(op.status);
    return true;
  });
  const isRunning = exec.status === 'running';
  const canKeep = exec.status === 'completed' && !exec.recoveryRequired && Number(exec.failedCopies || 0) === 0 && !exec.keepStatus && !exec.undoStatus;
  const canUndo = !isRunning && Number(exec.completedCopies || 0) > 0 && exec.keepStatus !== 'kept' && exec.undoStatus !== 'undone';
  const needsRecovery = Boolean(exec.recoveryRequired || ['recovery_required', 'interrupted'].includes(exec.status));

  return `<section class="card panel-card org-execution-panel"><h3>Safe Copy Execution · ${escHtml(String(exec.status || 'unknown').toUpperCase())}</h3>
    <p class="muted-text">Plan: <code>${escHtml(exec.approvedPlanId || '')}</code> · Approval SHA-256: <code>${escHtml((exec.approvalFingerprint || '').slice(0, 16))}…</code> · Output root: <code>${escHtml(exec.outputRoot || '')}</code></p>
    <div class="metrics-row">
      <span>Total COPY: <strong>${Number(exec.totalCopyOperations || 0)}</strong></span>
      <span>Completed: <strong>${Number(exec.completedCopies || 0)}</strong></span>
      <span>Failed: <strong>${Number(exec.failedCopies || 0)}</strong></span>
      <span>Remaining: <strong>${Number(exec.remainingCopies || 0)}</strong></span>
      <span>REVIEW: <strong>${Number(exec.reviewCount || 0)}</strong></span>
      <span>SKIP: <strong>${Number(exec.skippedCount || 0)}</strong></span>
      <span>NOT_PROPOSED: <strong>${Number(exec.notProposedCount || 0)}</strong></span>
    </div>
    ${needsRecovery ? `<div class="approval-callout" role="alert"><strong>Recovery required (${Number(exec.recoveryRequiredCount || 0)} item(s))</strong><p>Unresolved or interrupted execution items require journal recovery before completion can be claimed. Ambiguous items are never auto-retried.</p><button class="btn btn-outline" id="btn-recover-org-exec">Run journal recovery</button></div>` : ''}
    ${exec.keepStatus === 'kept' ? `<div class="permission-summary"><span class="tag-pill tag-green">KEPT</span> Verified at ${escHtml(exec.keptAt || '')}</div>` : ''}
    ${exec.undoReport ? `<div class="approval-callout"><strong>Safe Undo (${escHtml(exec.undoStatus || '')}):</strong> Removed ${Number(exec.undoReport.removedFiles?.length || 0)} file(s), refused ${Number(exec.undoReport.refusedFiles?.length || 0)} file(s).</div>` : ''}
    <div class="workflow-task-actions">
      <button class="btn btn-outline" id="btn-cancel-org-exec" ${isRunning ? '' : 'disabled'}>Cancel execution</button>
      <button class="btn btn-outline" id="btn-refresh-org-exec">Refresh execution state</button>
      <button class="btn ${filter === 'all' ? 'btn-primary' : 'btn-outline'}" id="btn-filter-exec-all">View all (${allOps.length})</button>
      <button class="btn ${filter === 'copied' ? 'btn-primary' : 'btn-outline'}" id="btn-filter-exec-copied">View copied files (${Number(exec.completedCopies || 0)})</button>
      <button class="btn ${filter === 'unresolved' ? 'btn-primary' : 'btn-outline'}" id="btn-filter-exec-unresolved">View unresolved files</button>
      <button class="btn btn-primary" id="btn-org-exec-keep" ${canKeep ? '' : 'disabled'}>Keep verified output</button>
      <button class="btn btn-outline" id="btn-org-exec-undo" ${canUndo ? '' : 'disabled'}>Safe Undo copied files</button>
    </div>
    ${filteredOps.length ? `<details open><summary>Per-file execution status (${filteredOps.length})</summary><ul>${filteredOps.slice(0, 150).map((op) => `<li><strong>[${escHtml(op.operationType)}]</strong> <code>${escHtml(op.sourceRelativePath)}</code> ${op.calculatedDestinationPath ? `→ <code>${escHtml(op.calculatedDestinationPath)}</code>` : ''} · <span class="tag-pill ${op.status === 'copied' ? 'tag-green' : ['failed', 'recovery_required'].includes(op.status) ? 'tag-red' : ''}">${escHtml(op.status)}</span>${op.destinationSha256 ? `<br><small>Verified SHA-256: ${escHtml(op.destinationSha256.slice(0, 16))}… · ${Number(op.bytesCopied ?? 0)} B</small>` : ''}${op.errorMessage ? `<br><small class="tag-red">${escHtml(op.errorCode || 'ERROR')}: ${escHtml(op.errorMessage)}</small>` : ''}${!op.errorMessage && op.reasoning ? `<br><small class="muted-text">${escHtml(op.reasoning)}</small>` : ''}</li>`).join('')}</ul></details>` : '<p class="muted-text">No operations match the active filter.</p>'}
  </section>`;
}

function renderActionPlan(task) {
  if (task?.status !== 'awaiting_action_plan' || !task.pendingActionPlan?.length) return '';
  return `<section class="card panel-card action-plan-review"><h3>Proposed Operations</h3><p>Gemini has prepared this write batch from the confirmed workspace context. Review the exact registered tool calls before anything in this batch runs.</p><ol>${task.pendingActionPlan.map((action) => `<li><strong>${escHtml(action.tool)}</strong><span class="tag-pill">${escHtml(action.risk)}</span><pre>${escHtml(JSON.stringify(action.args || {}, null, 2))}</pre></li>`).join('')}</ol><div class="workflow-task-actions"><button class="btn btn-primary" id="btn-action-plan-approve">Confirm operations</button><button class="btn btn-outline" id="btn-action-plan-reject">Reject plan</button></div></section>`;
}
// AUDIT HISTORY RENDER
function renderAudit() {
  const keptRoot = document.getElementById('kept-history-list');
  if (keptRoot) {
    keptRoot.innerHTML = state.history.length ? state.history.map((entry) => `<article class="card kept-history-card"><h2>${escHtml(entry.workflowName)}</h2><p>${escHtml(new Date(entry.completedAt).toLocaleString())}</p><p>${escHtml(entry.description)}</p></article>`).join('') : '<div class="card panel-card muted-text">No kept workflows yet.</div>';
    return;
  }
  // Keep the English and Marathi toggle buttons in Audit History synced with state.language.
  document.querySelectorAll('#view-audit .lang-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === state.language);
  });

  const kpiGrid = document.getElementById('audit-kpi-grid');
  const tbody = document.getElementById('audit-runs-tbody');
  const inspector = document.getElementById('audit-inspector');
  const kpis = state.kpis || {
    totalRuns: state.runs.length,
    unsafeActionsBlocked: 0,
    avgTimeSavedMinutes: 0,
    totalTimeSavedHours: 0,
    undoneCount: 0,
    undoRatePercent: 0
  };

  kpiGrid.innerHTML = `
    <div class="card kpi-card">
      <div class="kpi-label">Total Runs</div>
      <div class="kpi-value">${kpis.totalRuns}</div>
      <div class="kpi-sub">Local sandbox execution ledger</div>
    </div>
    <div class="card kpi-card">
      <div class="kpi-label">Unsafe Actions Blocked</div>
      <div class="kpi-value kpi-red">${kpis.unsafeActionsBlocked}</div>
      <div class="kpi-sub">Zero unauthorized file deletes</div>
    </div>
    <div class="card kpi-card">
      <div class="kpi-label">Avg Time Saved</div>
      <div class="kpi-value">${kpis.avgTimeSavedMinutes} min</div>
      <div class="kpi-sub">Total: ${kpis.totalTimeSavedHours} hrs saved</div>
    </div>
    <div class="card kpi-card">
      <div class="kpi-label">Undo Rate</div>
      <div class="kpi-value">${kpis.undoRatePercent}%</div>
      <div class="kpi-sub">${kpis.undoneCount} run(s) rolled back cleanly</div>
    </div>
  `;
  const taskRoot = document.getElementById('agent-history-list');
  taskRoot.innerHTML = state.agentTasks.length ? state.agentTasks.map((task) => `<article class="agent-history-item"><div><strong>${escHtml(task.workflowName || 'Workflow task')}</strong><div class="muted-text">${escHtml(task.instruction || '')}</div><small>${formatTimestamp(task.createdAt)} · ${escHtml(task.targetPath || '')}</small></div><div class="agent-history-actions">${renderStatusBadge(task.status)}<button class="btn btn-outline btn-sm" data-action="open-agent-task" data-task-id="${escHtml(task.id)}">View task</button></div></article>`).join('') : '<div class="muted-text">No Gemini workflow tasks yet.</div>';

  document.getElementById('audit-records-count').textContent = `Showing ${state.runs.length} record(s)`;

  if (state.runs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted-text">No runs match your current filters.</td></tr>`;
    inspector.innerHTML = `<div class="muted-text">Select a run to inspect its immutable audit trail.</div>`;
    return;
  }

  let selectedRun = state.runs.find((r) => r.id === state.selectedAuditRunId);
  if (!selectedRun) {
    selectedRun = state.runs[0];
    state.selectedAuditRunId = selectedRun.id;
  }

  tbody.innerHTML = state.runs.map((run) => `
    <tr class="${run.id === selectedRun.id ? 'selected' : ''}" data-run-id="${escHtml(run.id)}">
      <td>
        <div style="font-weight:600;">${escHtml(run.workflowName)} v${escHtml(run.workflowVersion)}</div>
        <div class="muted-text">${escHtml(run.workflowAuthor)}</div>
      </td>
      <td>${formatTimestamp(run.startedAt)}</td>
      <td>${renderStatusBadge(run.status)}</td>
      <td>${escHtml(formatDurationSaved(run))}</td>
      <td><button class="btn btn-outline btn-sm" data-action="view-audit-run" data-run-id="${escHtml(run.id)}">View Log</button></td>
    </tr>
  `).join('');

  const isMr = state.language === 'mr';
  const showDual = state.showBilingualInLogs || isMr;
  const perms = selectedRun.permissionsEnforced || {};

  inspector.innerHTML = `
    <div class="drawer-header">
      <div>
        <h3 style="margin:0;">Audit Run Inspector</h3>
        <div style="margin-top:4px;font-weight:600;font-size:0.9rem;">
          Selected: ${escHtml(selectedRun.workflowName)} v${escHtml(selectedRun.workflowVersion)}
        </div>
        <div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${renderStatusBadge(selectedRun.status)}
          <span class="muted-text">${formatTimestamp(selectedRun.startedAt)}</span>
        </div>
      </div>
    </div>

    <div class="drawer-meta">
      <div><strong>Ran on:</strong> <code>${escHtml(selectedRun.targetFolder)}</code> &nbsp;·&nbsp; <strong>Runner:</strong> ${escHtml(selectedRun.runnerLabel)}</div>
    </div>

    <div class="drawer-section">
      <div class="log-header-row">
        <h4 style="margin:0;">Plain-Language Action Log</h4>
        <label class="checkbox-row">
          <input type="checkbox" id="chk-audit-bilingual" ${showDual ? 'checked' : ''} />
          <span>Show Marathi</span>
        </label>
      </div>
      <div class="log-list" style="max-height:240px;">
        ${(selectedRun.logs || []).map((log) => `
          <div class="log-row">
            <span class="log-ts">${escHtml(log.timeOffset)}</span>
            <div class="log-msg level-${escHtml(log.level)}">
              ${escHtml(isMr && !state.showBilingualInLogs ? log.messageMr : log.messageEn)}
              ${state.showBilingualInLogs || (isMr && log.messageMr !== log.messageEn)
                ? `<span class="log-mr-sub">${escHtml(isMr ? log.messageEn : log.messageMr)}</span>`
                : ''}
            </div>
          </div>
        `).join('')}
      </div>
    </div>

    <div class="drawer-section">
      <h4>Permission &amp; Safety Enforcement</h4>
      <ul class="perm-list">
        <li><span class="perm-chip perm-read">READ:</span> <code>${escHtml(((perms.READ || perms.readPaths) || []).join(', '))}</code></li>
        <li><span class="perm-chip perm-write">WRITE:</span> <code>${escHtml(((perms.WRITE || perms.writePaths) || []).join(', '))}</code></li>
        ${(perms.approvedActions || []).map((a) => `<li><span class="perm-chip perm-approval">✓ Approved:</span> <span>${escHtml(a)}</span></li>`).join('')}
        ${(perms.blockedActions || []).map((b) => `<li><span class="perm-chip perm-blocked">× Blocked:</span> <span>${escHtml(b)}</span></li>`).join('')}
      </ul>
    </div>

    <div class="inspector-actions">
      <button class="btn btn-outline" id="btn-audit-undo" data-run-id="${escHtml(selectedRun.id)}" ${selectedRun.status === 'undone' || selectedRun.dryRun ? 'disabled' : ''}>
        ↶ ${selectedRun.status === 'undone' ? 'Undone' : 'Undo run'}
      </button>
      <button class="btn btn-outline" id="btn-audit-download-json" data-run-id="${escHtml(selectedRun.id)}">
        Download Full Audit JSON
      </button>
    </div>
  `;
}

// Actions
async function importWorkflowFromInput(jsonObjOrPath, fileName = '') {
  setImportError(null);
  try {
    let body;
    if (typeof jsonObjOrPath === 'object') {
      body = { workflow: jsonObjOrPath, fileName };
    } else {
      const val = String(jsonObjOrPath || '').trim();
      if (!val) {
        setImportError('Enter a .flow.json path or upload a .flow.json file.');
        return;
      }
      if (val.startsWith('{')) {
        body = { workflow: JSON.parse(val) };
      } else {
      body = { filePath: val, fileName };
      }
    }
    const res = await api('/api/workflows/import', {
      method: 'POST',
      body: JSON.stringify(body)
    });
    await loadWorkflows();
    state.gallerySubtab = 'library';
    state.selectedWorkflowId = res.workflow.id;
    state.drawerMode = 'install';
    renderGallery();
    showToast(`Validated "${res.workflow.name}". Review its permissions to install.`);
  } catch (err) {
    setImportError(err.message);
    showToast(`Import failed: ${err.message}`);
  }
}

async function importWorkflowFile(file) {
  setImportError(null);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    state.importPreview = await api('/api/workflows/import/preview', { method: 'POST', body: JSON.stringify({ fileName: file.name, packageBase64: btoa(binary) }) });
    renderGallery();
  } catch (error) { setImportError(error.message); }
}

async function confirmPackageInstall() {
  const preview = state.importPreview;
  if (!preview) return;
  const permissions = preview.workflow.permissions || {};
  const actionPermissions = Object.fromEntries([...document.querySelectorAll('[data-package-action]')].map((input) => [input.dataset.packageAction, input.checked]));
  const approvedGrants = { READ: permissions.READ || permissions.readPaths || [], WRITE: permissions.WRITE || permissions.writePaths || [], ALLOWED_DELETE_PREFIXES: permissions.ALLOWED_DELETE_PREFIXES || permissions.deletePaths || [], requireApprovalForOverwrite: true, requireApprovalForDelete: true, actionPermissions };
  try {
    await api('/api/workflows/import/confirm', { method: 'POST', body: JSON.stringify({ previewId: preview.previewId, approvedGrants, replaceExisting: Boolean(document.getElementById('package-replace-existing')?.checked) }) });
    state.importPreview = null; await loadWorkflows(); state.gallerySubtab = 'installed'; renderGallery(); showToast('Workflow package validated, approved, and installed locally.');
  } catch (error) { setImportError(error.message); showToast(error.message); }
}

async function exportWorkflow(workflowId) {
  try {
    const response = await fetch(`/api/workflows/${encodeURIComponent(workflowId)}/export`);
    if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error?.message || 'Workflow export failed.'); }
    const blob = await response.blob(); const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `${workflowId}.flowpack`; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000); showToast('Portable workflow package downloaded.');
  } catch (error) { showToast(error.message); }
}

async function installWorkflow(workflowId) {
  setGlobalError(null);
  try {
    const workflow = state.workflows.find((item) => item.id === workflowId);
    const checkboxInputs = [...document.querySelectorAll('[data-install-permission-action]')];
    const actionPermissions = checkboxInputs.length
      ? Object.fromEntries(checkboxInputs.map((input) => [input.dataset.installPermissionAction, input.checked]))
      : buildInstallPermissionDefaults(workflow?.permissions || {});
    const grants = {
      READ: workflow?.permissions?.READ || workflow?.permissions?.readPaths || [],
      WRITE: workflow?.permissions?.WRITE || workflow?.permissions?.writePaths || [],
      ALLOWED_DELETE_PREFIXES: workflow?.permissions?.ALLOWED_DELETE_PREFIXES || workflow?.permissions?.deletePaths || [],
      requireApprovalForOverwrite: true,
      requireApprovalForDelete: true,
      actionPermissions
    };
    await api(`/api/workflows/${encodeURIComponent(workflowId)}/install`, {
      method: 'POST',
      body: JSON.stringify({ approvedGrants: grants })
    });
    await loadWorkflows();
    state.selectedWorkflowId = null;
    state.drawerMode = null;
    state.gallerySubtab = 'installed';
    renderGallery();
    showToast('Workflow installed and added to My Workflows.');
  } catch (err) {
    setGlobalError(err.message);
    showToast(err.message);
  }
}

async function reviewWorkflowPermissions(workflowId) {
  const parse = (id) => document.getElementById(id).value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const workflow = state.workflows.find((item) => item.id === workflowId);
  const actionPermissions = Object.fromEntries([...document.querySelectorAll('[data-permission-action]')].map((input) => [input.dataset.permissionAction, input.checked]));
  const approvedGrants = buildReviewedGrantsPayload(workflow, {
    readPaths: parse('permission-read-paths'),
    writePaths: parse('permission-write-paths'),
    actionPermissions
  });
  try {
    await api(`/api/workflows/${encodeURIComponent(workflowId)}/permissions`, { method: 'PUT', body: JSON.stringify({ approvedGrants }) });
    await loadWorkflows(); state.drawerMode = null; state.selectedWorkflowId = null; renderGallery(); showToast('Permissions reviewed and saved.');
  } catch (error) { setGlobalError(error.message); showToast(error.message); }
}

function selectWorkflowForMonitor(workflowId) {
  if (state.activeAgentTask && ['pending', 'planning', 'running', 'waiting_approval', 'paused', 'awaiting_clarification', 'awaiting_plan_confirmation', 'awaiting_action_plan'].includes(state.activeAgentTask.status)) {
    showToast('Stop or finish the active execution before selecting another workflow.');
    return;
  }
  setGlobalError(null);
  state.monitorWorkflowId = workflowId;
  const workflow = state.workflows.find((item) => item.id === workflowId);
  state.monitorTargetPath = ((workflow?.installedMeta?.approvedGrants?.READ || workflow?.permissions?.READ || workflow?.permissions?.readPaths || [])[0] || './sandbox_demo/messy_inputs');
  state.monitorTaskDescription = '';
  state.activeAgentTaskId = null;
  state.activeAgentTask = null;
  clearInterval(state.agentPollTimer);
  // Clear mismatched activeRun so Execution Monitor displays the newly chosen workflow cleanly
  if (state.activeRun && state.activeRun.workflowId !== workflowId) {
    state.activeRun = null;
    state.activeRunId = null;
  }
  switchTab('monitor');
}

async function launchWorkflowAgent(workflowId) {
  setGlobalError(null);
  const targetPath = document.getElementById('monitor-target-path').value.trim();
  const taskDescription = document.getElementById('monitor-task-description').value.trim();
  state.monitorTargetPath = targetPath;
  state.monitorTaskDescription = taskDescription;
  const button = document.getElementById('btn-workflow-agent-run');
  if (!targetPath || !taskDescription || !workflowId) { if (button) button.disabled = true; return; }
  if (button) button.disabled = true;
  state.activeAgentTask = { workflowId, status: 'pending', timeline: [], results: [] };
  renderMonitor();
  try {
    const response = await api(`/api/workflows/${encodeURIComponent(workflowId)}/agent-run`, { method: 'POST', body: JSON.stringify({ targetPath, taskDescription }) });
    state.activeAgentTaskId = response.task.id;
    state.activeAgentTask = response.task;
    renderMonitor();
    clearInterval(state.agentPollTimer);
    if (['pending', 'planning', 'running', 'waiting_approval'].includes(response.task.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
    else { await loadAuditRuns(); }
  } catch (error) {
    state.activeAgentTask = null;
    renderMonitor();
    setGlobalError(error.message);
    showToast(error.message);
  }
}

async function pollWorkflowAgentTask() {
  if (!state.activeAgentTaskId) return;
  try {
    const response = await api(`/api/agent/${encodeURIComponent(state.activeAgentTaskId)}/status`);
    state.activeAgentTask = response.task;
    renderMonitor();
    if (!['pending', 'planning', 'running', 'waiting_approval'].includes(response.task.status)) {
      clearInterval(state.agentPollTimer); state.agentPollTimer = null; await loadAuditRuns();
    }
  } catch (error) { clearInterval(state.agentPollTimer); state.agentPollTimer = null; setGlobalError(error.message); }
}

async function launchWorkflow(workflowId, dryRun = false) {
  setGlobalError(null);
  try {
    state.monitorWorkflowId = workflowId;
    const res = await api('/api/runs/start', {
      method: 'POST',
      body: JSON.stringify({ workflowId, dryRun })
    });
    state.activeRun = res.run;
    state.activeRunId = res.run.id;
    state.selectedAuditRunId = res.run.id;
    await loadWorkflows();
    await loadAuditRuns();
    renderMonitor();
    if (['running', 'waiting_approval'].includes(res.run.status)) {
      startRunPolling(res.run.id);
    }
    showToast(
      dryRun
        ? 'Dry run completed safely — 0 files modified.'
        : res.run.status === 'waiting_approval'
          ? 'Execution paused at Safety Gate 1 for your approval.'
          : 'Workflow run completed.'
    );
  } catch (err) {
    setGlobalError(err.message);
    showToast(err.message);
  }
}

async function resetSandboxDemo({ resetAllData = false } = {}) {
  setGlobalError(null);
  try {
    const res = await api('/api/demo/reset', {
      method: 'POST',
      body: JSON.stringify({ clearSnapshots: true, resetAllData })
    });
    stopRunPolling();
    state.activeRun = null;
    state.activeRunId = null;
    await Promise.all([loadWorkflows(), loadAuditRuns()]);
    if (state.activeTab === 'monitor') renderMonitor();
    showToast(res.message || 'Sandbox demo reset cleanly.');
  } catch (err) {
    setGlobalError(err.message);
    showToast(err.message);
  }
}

async function openSettingsModal() {
  const modal = document.getElementById('settings-modal');
  const body = document.getElementById('settings-modal-body');
  modal.classList.remove('hidden');
  body.innerHTML = 'Loading sandbox status...';
  try {
    const [health, files] = await Promise.all([api('/api/health'), api('/api/sandbox/files')]);
    const renderNodes = (nodes, depth = 0) =>
      nodes
        .map((n) => {
          const pad = '&nbsp;'.repeat(depth * 4);
          if (n.type === 'dir') {
            return `<div>${pad}📁 <strong>${escHtml(n.name)}/</strong></div>${renderNodes(n.children || [], depth + 1)}`;
          }
          return `<div>${pad}📄 ${escHtml(n.name)}</div>`;
        })
        .join('');

    body.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:12px;">
        <div><strong>Active AI Planner:</strong> <span class="tag-pill tag-blue">${escHtml(health.planner.label)}</span></div>
        <div><strong>Sandbox Root:</strong> <code>${escHtml(health.sandboxRoot)}</code></div>
        <div>
          <strong>Live Sandbox Tree:</strong>
          <div class="log-list" style="margin-top:6px;max-height:220px;font-family:Consolas,monospace;font-size:0.8rem;">
            ${renderNodes(files.tree)}
          </div>
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end;">
          <button class="btn btn-outline" id="btn-reset-sandbox">Reset Demo Sandbox Fixtures</button>
        </div>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div class="tag-pill tag-red">${escHtml(err.message)}</div>`;
  }
}

// Event Listeners
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('subtab-library').addEventListener('click', () => {
    state.gallerySubtab = 'library';
    state.drawerMode = null;
    loadWorkflows();
  });
  document.getElementById('subtab-installed').addEventListener('click', () => {
    state.gallerySubtab = 'installed';
    state.drawerMode = null;
    loadWorkflows();
  });

  const filePicker = document.getElementById('import-file-picker');
  document.getElementById('btn-import-workflow').addEventListener('click', () => {
    const file = filePicker.files?.[0];
    if (file) importWorkflowFile(file);
  });
  filePicker.addEventListener('change', () => {
    const file = filePicker.files?.[0];
    document.getElementById('btn-import-workflow').disabled = !file;
    setImportError(null);
  });

  // Gallery delegation
  document.getElementById('workflow-modal').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button?.id === 'btn-close-workflow-modal' || event.target.id === 'workflow-modal') { state.drawerMode = null; state.importPreview = null; renderGallery(); return; }
    if (button?.id === 'btn-modal-install') installWorkflow(button.dataset.id);
    if (button?.id === 'btn-modal-save-permissions') reviewWorkflowPermissions(button.dataset.id);
    if (button?.id === 'btn-modal-export-workflow') exportWorkflow(button.dataset.id);
    if (button?.id === 'btn-confirm-package-install') confirmPackageInstall();
    if (event.target?.id === 'package-install-approval') document.getElementById('btn-confirm-package-install').disabled = !event.target.checked;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.getElementById('workflow-modal').classList.contains('hidden')) { state.drawerMode = null; state.importPreview = null; renderGallery(); }
  });
  document.getElementById('view-gallery').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    if (action === 'export-workflow') {
      exportWorkflow(id);
    } else if (action === 'open-browse') {
      state.selectedWorkflowId = id;
      state.drawerMode = 'browse';
      renderGallery();
    } else if (action === 'use-workflow' || btn.id === 'btn-drawer-use') {
      selectWorkflowForMonitor(id);
    } else if (action === 'install') {
      state.selectedWorkflowId = id; state.drawerMode = 'install'; renderGallery();
    } else if (action === 'review-permissions') {
      state.selectedWorkflowId = id; state.drawerMode = 'permissions'; renderGallery();
    } else if (btn.id === 'btn-modal-install') {
      installWorkflow(id);
    } else if (btn.id === 'btn-close-workflow-modal') {
      state.drawerMode = null;
      renderGallery();
    }
  });

  // Monitor delegation
  document.getElementById('view-monitor').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;

    if (btn.id === 'btn-context-confirm' && state.activeAgentTaskId) {
      try {
        const rejectedMappings = [...document.querySelectorAll('.context-reject-mapping:checked')].map((input) => input.value);
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/confirm-context`, { method: 'POST', body: JSON.stringify({ rejectedMappings }) });
        state.activeAgentTask = response.execution; renderMonitor();
        clearInterval(state.agentPollTimer); state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (['btn-context-rescan', 'btn-notice-context-rescan'].includes(btn.id) && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/rescan-context`, { method: 'POST', body: '{}' });
        applyContextRescanResponse(response); renderMonitor();
        showToast(response.execution?.contextSnapshot?.scanIncomplete ? 'Workspace rescan finished but remained incomplete.' : 'Workspace rescan completed cleanly.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-generate-org-plan' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/organization-plan`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
        showToast('Organization plan preview validated (no files modified).');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (['btn-approve-org-plan', 'btn-reject-org-plan'].includes(btn.id) && state.activeAgentTaskId) {
      try {
        const approved = btn.id === 'btn-approve-org-plan';
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/organization-plan/approve`, {
          method: 'POST',
          body: JSON.stringify({
            approved,
            expectedPlanId: btn.dataset.planId || undefined,
            expectedPlanFingerprint: btn.dataset.planFp || undefined
          })
        });
        state.activeAgentTask = response.execution; renderMonitor();
        showToast(approved ? 'Validated plan approval recorded (no filesystem changes performed).' : 'Validated plan rejected.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-action-plan-reject' && state.activeAgentTaskId && state.activeAgentTask?.status === 'awaiting_plan_confirmation') {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/reject-context`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
      } catch (error) { showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-context-clarify' && state.activeAgentTaskId) {
      try {
        const answer = document.getElementById('context-clarification-answer')?.value || '';
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/clarify`, { method: 'POST', body: JSON.stringify({ answer }) });
        state.activeAgentTask = response.execution; renderMonitor();
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (['btn-action-plan-approve', 'btn-action-plan-reject'].includes(btn.id) && state.activeAgentTaskId) {
      try {
        const approved = btn.id === 'btn-action-plan-approve';
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/confirm-plan`, { method: 'POST', body: JSON.stringify({ approved }) });
        state.activeAgentTask = response.execution; renderMonitor();
        clearInterval(state.agentPollTimer);
        if (['pending', 'planning', 'running', 'waiting_approval'].includes(response.execution.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
        else await loadAuditRuns();
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }

    if (btn.dataset.lang) {
      state.language = btn.dataset.lang;
      renderMonitor();
      return;
    }

    const targetWfId = btn.dataset.wfId || state.monitorWorkflowId;
    if (btn.id === 'btn-workflow-agent-run' && targetWfId) {
      await launchWorkflowAgent(targetWfId);
      return;
    }
    if (btn.id === 'btn-agent-cancel' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/cancel`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
        showToast(response.execution.status === 'cancelled' ? 'Stop accepted. An active Gemini request may finish before cancellation takes effect.' : 'Stop requested; current safe operation will finish first.');
        if (response.execution.status === 'cancelled') { clearInterval(state.agentPollTimer); state.agentPollTimer = null; }
      } catch (error) { showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-execute-org-plan' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan`, { method: 'POST', body: JSON.stringify({ background: true }) });
        state.activeAgentTask = response.execution; renderMonitor();
        clearInterval(state.agentPollTimer);
        if (response.execution?.organizationExecution?.status === 'running' || ['pending', 'planning', 'running'].includes(response.execution?.status)) {
          state.agentPollTimer = setInterval(pollWorkflowAgentTask, 900);
        }
        showToast('Verified sequential copy execution started.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-cancel-org-exec' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/cancel`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
        showToast('Cancellation requested between copy operations.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-refresh-org-exec' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}`);
        state.activeAgentTask = response.execution; renderMonitor();
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-recover-org-exec' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/recover`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
        showToast('Journal recovery reconciliation completed.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (['btn-filter-exec-all', 'btn-filter-exec-copied', 'btn-filter-exec-unresolved'].includes(btn.id)) {
      state.orgExecFilter = btn.id === 'btn-filter-exec-copied' ? 'copied' : (btn.id === 'btn-filter-exec-unresolved' ? 'unresolved' : 'all');
      renderMonitor();
      return;
    }
    if (btn.id === 'btn-org-exec-keep' && state.activeAgentTaskId) {
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/keep`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution;
        await loadAuditRuns(); renderMonitor();
        showToast('All copied destinations re-verified and kept.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-org-exec-undo' && state.activeAgentTaskId) {
      if (!window.confirm('Remove ONLY verified unchanged files created by this execution? Pre-existing or modified files will be preserved.')) return;
      try {
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/undo`, { method: 'POST', body: JSON.stringify({ confirmed: true }) });
        state.activeAgentTask = response.execution;
        await loadAuditRuns(); renderMonitor();
        showToast('Safe verified undo completed.');
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-monitor-keep' && state.activeAgentTaskId) {
      try {
        if (state.activeAgentTask?.organizationExecution) {
          await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/keep`, { method: 'POST', body: '{}' });
        } else {
          await api(`/api/agent/${encodeURIComponent(state.activeAgentTaskId)}/keep`, { method: 'POST', body: '{}' });
        }
        clearInterval(state.agentPollTimer); state.agentPollTimer = null;
        state.activeAgentTaskId = null; state.activeAgentTask = null;
        state.monitorTaskDescription = ''; state.monitorTargetPath = '';
        await loadAuditRuns(); renderMonitor();
        showToast('Workflow kept and added to Audit History.');
      } catch (error) { showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-open-output' && state.activeAgentTaskId) {
      try { await api(`/api/agent/${encodeURIComponent(state.activeAgentTaskId)}/open-output`, { method: 'POST', body: JSON.stringify({ path: btn.dataset.path }) }); }
      catch (error) { showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-skip-notice') { btn.parentElement.querySelector('p').textContent = 'Review complete. Choose Keep or Undo All in the Audit Log.'; btn.remove(); return; }
    if (['btn-agent-pause', 'btn-agent-resume', 'btn-agent-cancel', 'btn-agent-retry'].includes(btn.id) && state.activeAgentTaskId) {
      try {
        const action = btn.id.replace('btn-agent-', '');
        const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/${action}`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.execution; renderMonitor();
        clearInterval(state.agentPollTimer);
        if (['pending', 'planning', 'running', 'waiting_approval'].includes(response.execution.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-monitor-legacy-run' && targetWfId) {
      await launchWorkflow(targetWfId, false);
      return;
    }

    if (btn.id === 'btn-agent-approve' || btn.id === 'btn-agent-deny') {
      if (!state.activeAgentTaskId) return;
      try {
        const action = btn.id === 'btn-agent-approve' ? 'approve' : 'deny';
        const response = await api(`/api/agent/${encodeURIComponent(state.activeAgentTaskId)}/${action}`, { method: 'POST', body: '{}' });
        state.activeAgentTask = response.task;
        renderMonitor();
        clearInterval(state.agentPollTimer);
        if (['pending', 'planning', 'running', 'waiting_approval'].includes(response.task.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
        else await loadAuditRuns();
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }

    if (btn.id === 'btn-monitor-undo' && state.activeAgentTaskId && state.activeAgentTask) {
      try {
        if (state.activeAgentTask.organizationExecution) {
          if (!window.confirm('Remove ONLY verified unchanged files created by this execution?')) return;
          const response = await api(`/api/executions/${encodeURIComponent(state.activeAgentTaskId)}/execute-plan/undo`, { method: 'POST', body: JSON.stringify({ confirmed: true }) });
          state.activeAgentTask = response.execution;
        } else {
          const response = await api(`/api/agent/${encodeURIComponent(state.activeAgentTaskId)}/undo`, { method: 'POST', body: '{}' });
          if (response.task.reviewDecision === 'reverted') {
            clearInterval(state.agentPollTimer); state.agentPollTimer = null;
            state.activeAgentTaskId = null; state.activeAgentTask = null; state.monitorTaskDescription = ''; state.monitorTargetPath = '';
          } else state.activeAgentTask = response.task;
        }
        renderMonitor();
        showToast(response.task.reviewDecision === 'reverted' ? `Undo completed (${response.task.undoResults.reverted.length} change(s) reverted).` : `Partial undo: ${response.task.undoResults.reverted.length} reverted; ${response.task.undoResults.skipped.length} require recovery.`);
      } catch (error) { setGlobalError(error.message); showToast(error.message); }
      return;
    }
    if (btn.id === 'btn-monitor-dryrun' && targetWfId) {
      await launchWorkflow(targetWfId, true);
      return;
    }

    const activeRun = state.activeRun || state.runs.find((r) => r.id === state.activeRunId);
    if (!activeRun) return;

    try {
      if (btn.id === 'btn-approve-gate') {
        const res = await api(`/api/runs/${encodeURIComponent(activeRun.id)}/approve`, { method: 'POST' });
        state.activeRun = res.run;
        state.activeRunId = res.run.id;
        stopRunPolling();
        await loadAuditRuns();
        renderMonitor();
        showToast('Overwrite approved. Execution completed with safety guard active.');
      } else if (btn.id === 'btn-deny-gate') {
        const res = await api(`/api/runs/${encodeURIComponent(activeRun.id)}/deny`, { method: 'POST' });
        state.activeRun = res.run;
        state.activeRunId = res.run.id;
        stopRunPolling();
        await loadAuditRuns();
        renderMonitor();
        showToast('Overwrite denied. Existing file preserved.');
      } else if (btn.id === 'btn-monitor-undo') {
        const res = await api(`/api/runs/${encodeURIComponent(activeRun.id)}/undo`, { method: 'POST' });
        state.activeRun = res.run;
        state.activeRunId = res.run.id;
        stopRunPolling();
        await loadAuditRuns();
        renderMonitor();
        showToast(`Undo complete (${res.reverted.length} filesystem change(s) reverted).`);
      } else if (btn.id === 'btn-monitor-pause') {
        const res = await api(`/api/runs/${encodeURIComponent(activeRun.id)}/pause`, { method: 'POST' });
        state.activeRun = res.run;
        if (['running', 'waiting_approval'].includes(res.run.status)) {
          startRunPolling(res.run.id);
        } else {
          stopRunPolling();
        }
        await loadAuditRuns();
        renderMonitor();
      }
    } catch (err) {
      setGlobalError(err.message);
      showToast(err.message);
    }
  });

  document.getElementById('view-monitor').addEventListener('change', (e) => {
    if (e.target.id === 'chk-monitor-bilingual') {
      state.showBilingualInLogs = e.target.checked;
      renderMonitor();
    }
  });
  const updateMonitorInputs = (event) => {
    const pathEl = document.getElementById('monitor-target-path');
    const descEl = document.getElementById('monitor-task-description');
    if (event.target.id === 'monitor-target-path' || pathEl) state.monitorTargetPath = pathEl ? pathEl.value : state.monitorTargetPath;
    if (event.target.id === 'monitor-task-description' || descEl) state.monitorTaskDescription = descEl ? descEl.value : state.monitorTaskDescription;
    const button = document.getElementById('btn-workflow-agent-run');
    const hint = document.getElementById('monitor-run-hint');
    const readiness = getMonitorRunReadiness();
    if (button) {
      button.disabled = !readiness.enabled;
      if (readiness.workflow?.id) button.dataset.wfId = readiness.workflow.id;
    }
    if (hint) hint.textContent = readiness.reason;
  };
  document.getElementById('view-monitor').addEventListener('input', updateMonitorInputs);
  document.getElementById('view-monitor').addEventListener('change', updateMonitorInputs);

  // Audit filters & delegation
  document.getElementById('audit-search-input').addEventListener('input', (e) => {
    state.auditFilters.search = e.target.value;
    loadAuditRuns();
  });
  document.getElementById('audit-workflow-filter').addEventListener('change', (e) => {
    state.auditFilters.workflowId = e.target.value;
    loadAuditRuns();
  });
  document.getElementById('audit-status-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-status]');
    if (!btn) return;
    state.auditFilters.status = btn.dataset.status;
    document.querySelectorAll('#audit-status-pills .pill-btn').forEach((p) => {
      p.classList.toggle('active', p === btn);
    });
    loadAuditRuns();
  });

  document.getElementById('view-audit').addEventListener('click', async (e) => {
    const langBtn = e.target.closest('button[data-lang]');
    if (langBtn) {
      state.language = langBtn.dataset.lang;
      document.querySelectorAll('#view-audit .lang-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.lang === state.language);
      });
      renderAudit();
      return;
    }

    const row = e.target.closest('tr[data-run-id]');
    if (row) {
      state.selectedAuditRunId = row.dataset.runId;
      renderAudit();
      return;
    }

    const btn = e.target.closest('button');
    if (!btn) return;

    if (btn.dataset.action === 'open-agent-task') {
      const task = state.agentTasks.find((item) => item.id === btn.dataset.taskId);
      if (!task) return;
      state.activeAgentTaskId = task.id;
      state.activeAgentTask = task;
      state.monitorWorkflowId = task.workflowId;
      state.monitorTargetPath = task.targetPath || '';
      state.monitorTaskDescription = task.instruction || '';
      switchTab('monitor');
      if (['pending', 'planning', 'running', 'waiting_approval'].includes(task.status)) state.agentPollTimer = setInterval(pollWorkflowAgentTask, 1100);
      return;
    }

    const filterParams = new URLSearchParams();
    if (state.auditFilters.search) filterParams.set('search', state.auditFilters.search);
    if (state.auditFilters.workflowId !== 'all') filterParams.set('workflowId', state.auditFilters.workflowId);
    if (state.auditFilters.status !== 'all') filterParams.set('status', state.auditFilters.status);

    if (btn.id === 'btn-audit-export-json') {
      filterParams.set('format', 'json');
      window.location.href = `/api/runs/export?${filterParams.toString()}`;
    } else if (btn.id === 'btn-audit-export-csv') {
      filterParams.set('format', 'csv');
      window.location.href = `/api/runs/export?${filterParams.toString()}`;
    } else if (btn.id === 'btn-audit-download-json') {
      const runId = btn.dataset.runId || state.selectedAuditRunId;
      if (runId) window.location.href = `/api/runs/${encodeURIComponent(runId)}/export?format=json`;
    } else if (btn.id === 'btn-audit-undo') {
      const runId = btn.dataset.runId || state.selectedAuditRunId;
      if (!runId) return;
      try {
        const res = await api(`/api/runs/${encodeURIComponent(runId)}/undo`, { method: 'POST' });
        if (state.activeRunId === runId) {
          state.activeRun = res.run;
        }
        await loadAuditRuns();
        showToast(`Run rolled back (${res.reverted.length} file change(s) reverted).`);
      } catch (err) {
        setGlobalError(err.message);
        showToast(err.message);
      }
    }
  });

  document.getElementById('view-audit').addEventListener('change', (e) => {
    if (e.target.id === 'chk-audit-bilingual') {
      state.showBilingualInLogs = e.target.checked;
      renderAudit();
    }
  });

  // Global Error Dismiss & Topbar Reset Demo
  document.getElementById('btn-dismiss-global-error').addEventListener('click', () => setGlobalError(null));
  document.getElementById('btn-topbar-reset-demo').addEventListener('click', () => {
    resetSandboxDemo({ resetAllData: false });
  });

  // n8n integration delegation
  const viewN8n = document.getElementById('view-n8n');
  if (viewN8n) {
    viewN8n.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.id === 'btn-n8n-test') testN8nConnection();
      else if (btn.id === 'btn-n8n-refresh') loadN8nWorkflows();
      else if (btn.dataset.n8nSelectId) selectN8nWorkflow(btn.dataset.n8nSelectId);
      else if (btn.id === 'btn-n8n-save-webhook') saveN8nWebhook();
      else if (btn.id === 'btn-n8n-remove-webhook') removeN8nWebhook();
      else if (btn.id === 'btn-n8n-trigger') triggerN8nWorkflow();
    });
    viewN8n.addEventListener('input', (e) => {
      if (e.target.id === 'n8n-webhook-path') state.n8n.webhookPathDraft = e.target.value;
      if (e.target.id === 'n8n-trigger-payload') state.n8n.payloadDraft = e.target.value;
    });
    viewN8n.addEventListener('change', (e) => {
      if (e.target.id === 'n8n-webhook-method') state.n8n.webhookMethodDraft = e.target.value;
    });
  }

  // Google Drive integration delegation
  const viewGoogle = document.getElementById('view-google');
  if (viewGoogle) {
    viewGoogle.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const ctrl = getGoogleDriveController();
      const mod = window.FlowPackGoogleDrive;
      if (!ctrl || !mod) return;

      if (btn.id === 'btn-google-refresh-status') ctrl.loadStatus();
      else if (btn.id === 'btn-google-connect') ctrl.connect();
      else if (btn.id === 'btn-google-disconnect') ctrl.disconnect();
      else if (btn.id === 'btn-google-save-token') {
        const input = document.getElementById('google-supabase-token-input');
        mod.setSupabaseAccessToken(input ? input.value : '');
        ctrl.loadStatus();
      }
      else if (btn.id === 'btn-google-clear-search') ctrl.searchFiles('');
      else if (btn.id === 'btn-google-prev-page') ctrl.prevPage();
      else if (btn.id === 'btn-google-next-page') ctrl.nextPage();
      else if (btn.dataset.googleSelectId) ctrl.selectFile(btn.dataset.googleSelectId);
      else if (btn.dataset.googleDownloadId) ctrl.downloadFile(btn.dataset.googleDownloadId);
      else if (btn.id === 'btn-google-download-selected' && ctrl.state.selectedFile) {
        ctrl.downloadFile(ctrl.state.selectedFile.id, ctrl.state.selectedExportFormat);
      }
    });
    viewGoogle.addEventListener('submit', (e) => {
      if (e.target.id === 'google-search-form') {
        e.preventDefault();
        const input = document.getElementById('google-search-input');
        getGoogleDriveController()?.searchFiles(input ? input.value : '');
      }
    });
    viewGoogle.addEventListener('change', (e) => {
      if (e.target.id === 'google-export-format') {
        const ctrl = getGoogleDriveController();
        if (ctrl) ctrl.state.selectedExportFormat = e.target.value;
      }
    });
  }

  // Handle Google OAuth redirect parameters on page load
  const oauthNotice = getGoogleDriveController()?.applyOAuthRedirect(window.location.search);
  if (oauthNotice) {
    switchTab('google');
    showToast(oauthNotice.message);
  }

  // Settings Modal
  document.getElementById('btn-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-close-settings').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.add('hidden');
  });
  document.getElementById('settings-modal').addEventListener('click', async (e) => {
    if (e.target.id === 'settings-modal') {
      e.currentTarget.classList.add('hidden');
    } else if (e.target.id === 'btn-reset-sandbox') {
      await resetSandboxDemo({ resetAllData: false });
      await openSettingsModal();
    }
  });

  // Initial load from real backend APIs
  Promise.all([loadWorkflows(), loadAuditRuns()]).catch((err) => {
    setGlobalError(`Failed to load FlowPack data: ${err.message}`);
    showToast(`Failed to load FlowPack data: ${err.message}`);
  });
});

