/**
 * Reusable Glassmorphic Modal System for FlowPack
 */
import { brandIcons, escHtml, formatDateTime, icons } from '../services/api.js';
import { getState, setState } from '../core/state.js';
import * as workflowSvc from '../services/workflow-service.js';
import * as executionSvc from '../services/execution-service.js';
import * as integrationSvc from '../services/integration-service.js';
import { navigateToAccount, navigateToWorkflowDetails } from '../core/router.js';

let modalRoot = null;
let toastCallback = () => {};
let refreshCallback = async () => {};
let reopenTaskCallback = async () => {};

export function initModalSystem(rootEl, { onToast, onRefreshData, onReopenTask } = {}) {
  modalRoot = rootEl;
  if (onToast) toastCallback = onToast;
  if (onRefreshData) refreshCallback = onRefreshData;
  if (onReopenTask) reopenTaskCallback = onReopenTask;

  if (modalRoot && modalRoot.dataset.bound !== 'true') {
    modalRoot.dataset.bound = 'true';
    modalRoot.addEventListener('click', (event) => {
      if (event.target === modalRoot || event.target.closest('[data-modal-close]')) {
        closeModal();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modalRoot && !modalRoot.classList.contains('hidden')) {
        closeModal();
      }
    });
  }
}

export function closeModal() {
  if (!modalRoot) return;
  modalRoot.classList.add('hidden');
  modalRoot.innerHTML = '';
}

function showModal(title, bodyHtml, { large = false } = {}) {
  if (!modalRoot) return;
  modalRoot.innerHTML = `
    <div class="modal-dialog ${large ? 'modal-lg' : ''}" role="dialog" aria-modal="true" aria-label="${escHtml(title)}">
      <div class="modal-header">
        <h3 class="modal-title">${escHtml(title)}</h3>
        <button type="button" class="icon-btn" data-modal-close aria-label="Close modal">${icons.close}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
  modalRoot.classList.remove('hidden');
  return modalRoot.querySelector('.modal-body');
}

function buildInstallDefaults(perms = {}) {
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

export async function openFolderPickerModal({ onSelect } = {}) {
  let folders = getState().availableFolders || [];
  try {
    const res = await workflowSvc.fetchSandboxDirectories();
    folders = res.folders || folders;
    setState({ availableFolders: folders });
  } catch { /* fallback to cached list */ }

  const selected = getState().selectedFolder;
  const body = showModal('Select Workspace Folder', `
    <input type="search" class="modal-search-input" id="modal-folder-search" placeholder="Filter folders inside ./sandbox_demo/..." autocomplete="off" />
    <div class="modal-list" id="modal-folder-list"></div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
      <span class="text-muted">Only authorized sandbox directories are listed.</span>
      ${selected ? '<button type="button" class="btn btn-outline btn-sm" id="btn-clear-folder">Clear selection</button>' : ''}
    </div>
  `);

  const listEl = body.querySelector('#modal-folder-list');
  const searchEl = body.querySelector('#modal-folder-search');

  const renderList = (query = '') => {
    const q = query.trim().toLowerCase();
    const filtered = folders.filter((f) => !q || f.toLowerCase().includes(q));
    listEl.innerHTML = filtered.length
      ? filtered.map((folder) => `
          <button type="button" class="modal-list-item ${folder === selected ? 'selected' : ''}" data-pick-folder="${escHtml(folder)}">
            <span style="display:inline-flex;color:var(--accent-cyan);">${icons.folder}</span>
            <span class="modal-item-meta">
              <span class="modal-item-title">${escHtml(folder.split('/').pop())}</span>
              <span class="modal-item-mono">${escHtml(folder)}</span>
            </span>
            ${folder === selected ? '<span class="status-badge status-badge-completed">Selected</span>' : ''}
          </button>
        `).join('')
      : '<div class="text-secondary">No folders match your search.</div>';
  };

  renderList();
  searchEl.addEventListener('input', () => renderList(searchEl.value));
  listEl.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-pick-folder]');
    if (!btn) return;
    const picked = btn.dataset.pickFolder;
    setState({ selectedFolder: picked, validationError: '' });
    onSelect?.(picked);
    closeModal();
  });
  body.querySelector('#btn-clear-folder')?.addEventListener('click', () => {
    setState({ selectedFolder: '' });
    onSelect?.('');
    closeModal();
  });
}

export async function openWorkflowsModal({ initialTab = 'library', onUseInWorkspace } = {}) {
  let activeTab = initialTab; // 'library' | 'installed'
  let search = '';
  let importPreview = null;

  const renderBody = () => {
    const { workflows = [] } = getState();
    const items = workflows.filter((wf) => {
      const matchesTab = activeTab === 'installed' ? wf.isInstalled : !wf.isInstalled;
      const q = search.trim().toLowerCase();
      const matchesSearch = !q || `${wf.name} ${wf.description} ${wf.category}`.toLowerCase().includes(q);
      return matchesTab && matchesSearch;
    });

    const installedCount = workflows.filter((w) => w.isInstalled).length;
    const libraryCount = workflows.filter((w) => !w.isInstalled).length;

    const body = showModal(activeTab === 'library' ? 'Workflow Library' : 'All Workflows', `
      <div class="modal-tabs">
        <button type="button" class="modal-tab-btn ${activeTab === 'library' ? 'active' : ''}" data-wf-tab="library">Library (${libraryCount})</button>
        <button type="button" class="modal-tab-btn ${activeTab === 'installed' ? 'active' : ''}" data-wf-tab="installed">My Workflows (${installedCount})</button>
      </div>

      <div class="modal-section-box">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <span class="text-secondary">Import a <code>.flowpack</code> or <code>.json</code> package</span>
          <div style="display:flex;gap:8px;align-items:center;">
            <input type="file" id="modal-import-file" accept=".flowpack,.json,application/json,application/zip" style="font-size:12px;max-width:220px;" />
            <button type="button" class="btn btn-outline btn-sm" id="btn-modal-import-preview" disabled>Preview Import</button>
          </div>
        </div>
        ${importPreview ? `
          <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:8px;">
            <strong>${escHtml(importPreview.workflow.name)} (v${escHtml(importPreview.workflow.version)})</strong>
            <span class="text-secondary">${escHtml(importPreview.workflow.description || '')}</span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn btn-solid-blue btn-sm" id="btn-confirm-import-pkg">Confirm Install</button>
              <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-import-pkg">Cancel</button>
            </div>
          </div>
        ` : ''}
      </div>

      <input type="search" class="modal-search-input" id="modal-wf-search" value="${escHtml(search)}" placeholder="Search workflows by name or description..." />

      <div class="modal-grid">
        ${items.length ? items.map((wf) => `
          <div class="modal-card">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
              <strong style="font-size:14px;">${escHtml(wf.name)}</strong>
              <span class="text-muted">v${escHtml(wf.version || '1.0')}</span>
            </div>
            <p class="text-secondary" style="font-size:12.5px;">${escHtml(wf.description || '')}</p>
            <div class="modal-card-actions">
              <button type="button" class="btn btn-outline btn-sm" data-wf-details="${escHtml(wf.id)}">Details</button>
              ${wf.isInstalled
                ? `<button type="button" class="btn btn-outline btn-sm" data-wf-export="${escHtml(wf.id)}">Export</button>
                   <button type="button" class="btn btn-solid-blue btn-sm" data-wf-use="${escHtml(wf.id)}">Use in Workspace</button>`
                : `<button type="button" class="btn btn-solid-blue btn-sm" data-wf-install="${escHtml(wf.id)}">Install</button>`}
            </div>
          </div>
        `).join('') : '<div class="text-secondary">No workflows found in this view.</div>'}
      </div>
    `, { large: true });

    body.querySelectorAll('[data-wf-tab]').forEach((btn) => {
      btn.addEventListener('click', () => { activeTab = btn.dataset.wfTab; renderBody(); });
    });

    const searchInput = body.querySelector('#modal-wf-search');
    searchInput.addEventListener('input', () => { search = searchInput.value; renderBody(); });

    const fileInput = body.querySelector('#modal-import-file');
    const previewBtn = body.querySelector('#btn-modal-import-preview');
    fileInput.addEventListener('change', () => { previewBtn.disabled = !fileInput.files?.length; });
    previewBtn.addEventListener('click', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        previewBtn.disabled = true;
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        importPreview = await workflowSvc.previewWorkflowImport(file.name, btoa(binary));
        renderBody();
      } catch (err) {
        toastCallback(err.message, 'error');
        previewBtn.disabled = false;
      }
    });

    body.querySelector('#btn-confirm-import-pkg')?.addEventListener('click', async () => {
      if (!importPreview) return;
      try {
        const perms = importPreview.workflow.permissions || {};
        const approvedGrants = {
          READ: perms.READ || perms.readPaths || [],
          WRITE: perms.WRITE || perms.writePaths || [],
          ALLOWED_DELETE_PREFIXES: perms.ALLOWED_DELETE_PREFIXES || perms.deletePaths || [],
          requireApprovalForOverwrite: true,
          requireApprovalForDelete: true,
          actionPermissions: perms.actionPermissions || buildInstallDefaults(perms)
        };
        await workflowSvc.confirmWorkflowImport(importPreview.previewId, approvedGrants, Boolean(importPreview.existing));
        importPreview = null;
        await refreshCallback();
        activeTab = 'installed';
        toastCallback('Workflow package installed.', 'success');
        renderBody();
      } catch (err) {
        toastCallback(err.message, 'error');
      }
    });

    body.querySelector('#btn-cancel-import-pkg')?.addEventListener('click', () => {
      importPreview = null;
      renderBody();
    });

    body.querySelectorAll('[data-wf-details]').forEach((btn) => {
      btn.addEventListener('click', () => navigateToWorkflowDetails(btn.dataset.wfDetails));
    });

    body.querySelectorAll('[data-wf-export]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await workflowSvc.exportWorkflowPackage(btn.dataset.wfExport);
          toastCallback('Workflow package downloaded.', 'success');
        } catch (err) {
          toastCallback(err.message, 'error');
        }
      });
    });

    body.querySelectorAll('[data-wf-use]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const wf = getState().workflows.find((w) => w.id === btn.dataset.wfUse);
        if (!wf) return;
        const firstRead = (wf.installedMeta?.approvedGrants?.READ || wf.permissions?.READ || [])[0] || '';
        setState({
          selectedWorkflowId: wf.id,
          workflowName: wf.name,
          selectedFolder: firstRead || getState().selectedFolder,
          promptMode: 'workflow_agent'
        });
        onUseInWorkspace?.(wf);
        closeModal();
      });
    });

    body.querySelectorAll('[data-wf-install]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const wf = getState().workflows.find((w) => w.id === btn.dataset.wfInstall);
        if (!wf) return;
        try {
          btn.disabled = true;
          const perms = wf.permissions || {};
          const grants = {
            READ: perms.READ || perms.readPaths || [],
            WRITE: perms.WRITE || perms.writePaths || [],
            ALLOWED_DELETE_PREFIXES: perms.ALLOWED_DELETE_PREFIXES || perms.deletePaths || [],
            requireApprovalForOverwrite: true,
            requireApprovalForDelete: true,
            actionPermissions: perms.actionPermissions || buildInstallDefaults(perms)
          };
          await workflowSvc.installWorkflow(wf.id, grants);
          await refreshCallback();
          activeTab = 'installed';
          toastCallback(`Installed "${wf.name}".`, 'success');
          renderBody();
        } catch (err) {
          toastCallback(err.message, 'error');
          btn.disabled = false;
        }
      });
    });
  };

  renderBody();
}

export async function openN8nModal() {
  let n8nState = {
    status: getState().integrations.n8n || {},
    workflows: getState().integrations.n8n?.workflows || [],
    selectedId: getState().integrations.n8n?.selectedWorkflowId || null,
    testResult: null,
    triggerResult: null,
    payload: '{}',
    busy: false,
    error: ''
  };

  const renderBody = () => {
    const selected = n8nState.workflows.find((w) => w.id === n8nState.selectedId) || null;
    const st = n8nState.status || {};

    const body = showModal('N8N Integration', `
      ${n8nState.error ? `<div class="audit-review-banner reverted" style="color:#FCA5A5;">${escHtml(n8nState.error)}</div>` : ''}
      <div class="modal-section-box">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div>
            <strong>Instance Configuration</strong>
            <div class="text-muted">N8N_BASE_URL: ${st.baseUrlValid ? escHtml(st.baseUrlOrigin || 'configured') : 'not configured'} · API Key: ${st.apiKeyConfigured ? 'configured' : 'missing'}</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn btn-solid-blue btn-sm" id="btn-n8n-test" ${n8nState.busy ? 'disabled' : ''}>Test Connection</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-n8n-refresh" ${n8nState.busy || !st.configured ? 'disabled' : ''}>Refresh</button>
          </div>
        </div>
        ${n8nState.testResult ? `<div class="text-secondary" style="margin-top:6px;">${escHtml(n8nState.testResult.message || '')}</div>` : ''}
      </div>

      <div class="modal-section-box">
        <strong>Available n8n Workflows (${n8nState.workflows.length})</strong>
        <div class="modal-list" style="max-height:200px;overflow-y:auto;">
          ${n8nState.workflows.length
            ? n8nState.workflows.map((wf) => `
                <button type="button" class="modal-list-item ${selected?.id === wf.id ? 'selected' : ''}" data-n8n-id="${escHtml(wf.id)}">
                  <span class="modal-item-meta">
                    <span class="modal-item-title">${escHtml(wf.name)}</span>
                    <span class="modal-item-sub">${wf.webhookConfigured ? `Webhook: /${escHtml(wf.webhookPath)}` : 'No webhook configured'}</span>
                  </span>
                  <span class="status-badge ${wf.active ? 'status-badge-completed' : 'status-badge-cancelled'}">${wf.active ? 'Active' : 'Inactive'}</span>
                </button>
              `).join('')
            : `<span class="text-muted">${st.configured ? 'Click Test Connection or Refresh to load workflows.' : 'Set N8N_BASE_URL and N8N_API_KEY in .env to enable n8n.'}</span>`}
        </div>
      </div>

      ${selected ? `
        <div class="modal-section-box">
          <strong>Trigger: ${escHtml(selected.name)}</strong>
          <label class="text-muted" for="n8n-wh-path">Webhook Path</label>
          <input type="text" class="modal-input" id="n8n-wh-path" value="${escHtml(selected.webhookPath || '')}" placeholder="webhook/my-workflow" />
          <label class="text-muted" for="n8n-wh-method">Method</label>
          <select class="modal-select" id="n8n-wh-method">
            <option value="POST" ${selected.webhookMethod !== 'GET' ? 'selected' : ''}>POST</option>
            <option value="GET" ${selected.webhookMethod === 'GET' ? 'selected' : ''}>GET</option>
          </select>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-n8n-save-wh" ${n8nState.busy ? 'disabled' : ''}>Save Webhook</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-n8n-del-wh" ${n8nState.busy || !selected.webhookConfigured ? 'disabled' : ''}>Remove Webhook</button>
          </div>
          <label class="text-muted" for="n8n-json-payload">JSON Payload</label>
          <textarea class="modal-textarea" id="n8n-json-payload" rows="3">${escHtml(n8nState.payload)}</textarea>
          <button type="button" class="btn btn-solid-blue btn-sm" id="btn-n8n-trigger" ${n8nState.busy || !selected.webhookConfigured ? 'disabled' : ''}>Trigger Workflow</button>
          ${n8nState.triggerResult ? `<pre class="modal-item-mono" style="white-space:pre-wrap;margin:0;">${escHtml(JSON.stringify(n8nState.triggerResult, null, 2))}</pre>` : ''}
        </div>
      ` : ''}
    `, { large: true });

    body.querySelector('#btn-n8n-test')?.addEventListener('click', async () => {
      n8nState.busy = true; n8nState.error = ''; renderBody();
      try {
        n8nState.testResult = await integrationSvc.testN8nConnection();
        const wfRes = await integrationSvc.listN8nWorkflows().catch(() => ({ workflows: [] }));
        n8nState.workflows = wfRes.workflows || [];
        setState((prev) => ({
          integrations: { ...prev.integrations, n8n: { ...prev.integrations.n8n, connected: Boolean(n8nState.testResult.connected), workflows: n8nState.workflows } }
        }));
      } catch (err) {
        n8nState.error = err.message;
      } finally { n8nState.busy = false; renderBody(); }
    });

    body.querySelector('#btn-n8n-refresh')?.addEventListener('click', async () => {
      n8nState.busy = true; n8nState.error = ''; renderBody();
      try {
        const res = await integrationSvc.listN8nWorkflows();
        n8nState.workflows = res.workflows || [];
      } catch (err) { n8nState.error = err.message; }
      finally { n8nState.busy = false; renderBody(); }
    });

    body.querySelectorAll('[data-n8n-id]').forEach((btn) => {
      btn.addEventListener('click', () => { n8nState.selectedId = btn.dataset.n8nId; n8nState.triggerResult = null; renderBody(); });
    });

    body.querySelector('#btn-n8n-save-wh')?.addEventListener('click', async () => {
      const webhookPath = body.querySelector('#n8n-wh-path').value.trim();
      const method = body.querySelector('#n8n-wh-method').value;
      n8nState.busy = true; n8nState.error = ''; renderBody();
      try {
        await integrationSvc.saveN8nWebhook(selected.id, { webhookPath, method, workflowName: selected.name });
        const res = await integrationSvc.listN8nWorkflows();
        n8nState.workflows = res.workflows || [];
        toastCallback('n8n webhook saved.', 'success');
      } catch (err) { n8nState.error = err.message; }
      finally { n8nState.busy = false; renderBody(); }
    });

    body.querySelector('#btn-n8n-del-wh')?.addEventListener('click', async () => {
      n8nState.busy = true; n8nState.error = ''; renderBody();
      try {
        await integrationSvc.removeN8nWebhook(selected.id);
        const res = await integrationSvc.listN8nWorkflows();
        n8nState.workflows = res.workflows || [];
        toastCallback('Webhook removed.', 'success');
      } catch (err) { n8nState.error = err.message; }
      finally { n8nState.busy = false; renderBody(); }
    });

    body.querySelector('#btn-n8n-trigger')?.addEventListener('click', async () => {
      n8nState.payload = body.querySelector('#n8n-json-payload').value;
      let parsed = {};
      try { parsed = n8nState.payload.trim() ? JSON.parse(n8nState.payload) : {}; }
      catch (err) { n8nState.error = `Invalid JSON: ${err.message}`; renderBody(); return; }
      if (!window.confirm(`Trigger "${selected.name}" webhook?`)) return;
      n8nState.busy = true; n8nState.error = ''; renderBody();
      try {
        n8nState.triggerResult = await integrationSvc.triggerN8nWorkflow(selected.id, { confirmed: true, payload: parsed });
        toastCallback('n8n webhook triggered.', 'success');
      } catch (err) { n8nState.error = err.message; }
      finally { n8nState.busy = false; renderBody(); }
    });
  };

  try {
    const res = await integrationSvc.getN8nStatus();
    n8nState.status = res.status || {};
    if (n8nState.status.configured) {
      const wfRes = await integrationSvc.listN8nWorkflows().catch(() => ({ workflows: [] }));
      n8nState.workflows = wfRes.workflows || [];
    }
  } catch (err) { n8nState.error = err.message; }

  renderBody();
}

export async function openIntegrationsModal(focusKey = null) {
  let googleFiles = [];
  let googleError = '';

  const loadDrive = async () => {
    try {
      const st = await integrationSvc.getGoogleStatus();
      const connected = st.connection?.status === 'connected';
      setState((prev) => ({
        integrations: {
          ...prev.integrations,
          google: { checked: true, ready: Boolean(st.config?.ready), connected, email: st.connection?.google_email || null, error: null }
        }
      }));
      if (connected) {
        const filesRes = await integrationSvc.listGoogleFiles({ pageSize: 10 }).catch(() => ({ files: [] }));
        googleFiles = filesRes.files || [];
      }
    } catch (err) {
      googleError = err.message;
    }
  };

  await loadDrive();

  const renderBody = () => {
    const { integrations } = getState();
    const g = integrations.google || {};
    const n8n = integrations.n8n || {};

    const connectors = [
      {
        key: 'google-drive',
        name: 'Google Drive',
        icon: brandIcons.googleDrive,
        connected: Boolean(g.connected),
        statusText: g.connected ? `Connected (${g.email || 'Google account'})` : (g.ready ? 'Ready to connect via OAuth' : 'Disabled or not configured on server'),
        actionHtml: g.connected
          ? '<button type="button" class="btn btn-outline btn-sm" id="btn-int-google-disconnect">Disconnect</button>'
          : `<button type="button" class="btn btn-solid-blue btn-sm" id="btn-int-google-connect" ${g.ready ? '' : 'disabled'}>Connect Google Drive</button>`
      },
      {
        key: 'n8n',
        name: 'N8N Automation',
        icon: brandIcons.n8n,
        connected: Boolean(n8n.connected),
        statusText: n8n.configured ? (n8n.connected ? `Connected (${n8n.baseUrlOrigin || 'n8n'})` : 'Configured (click Manage to test)') : 'Not configured in backend (.env)',
        actionHtml: '<button type="button" class="btn btn-outline btn-sm" id="btn-int-open-n8n">Manage N8N</button>'
      },
      {
        key: 'python',
        name: 'Python Runtime',
        icon: brandIcons.python,
        connected: false,
        statusText: 'Not connected — no Python execution connector in backend',
        actionHtml: '<span class="text-muted">Unavailable</span>'
      },
      {
        key: 'gmail',
        name: 'Gmail',
        icon: brandIcons.gmail,
        connected: false,
        statusText: 'Not connected — Gmail connector is not configured in backend',
        actionHtml: '<span class="text-muted">Unavailable</span>'
      },
      {
        key: 'github',
        name: 'GitHub',
        icon: brandIcons.github,
        connected: false,
        statusText: 'Not connected — GitHub connector is not configured in backend',
        actionHtml: '<span class="text-muted">Unavailable</span>'
      },
      {
        key: 'google-docs',
        name: 'Google Docs',
        icon: brandIcons.googleDocs,
        connected: Boolean(g.connected),
        statusText: g.connected ? 'Accessible via connected Google Drive export' : 'Requires Google Drive OAuth connection',
        actionHtml: g.connected ? '<span class="status-badge status-badge-completed">Via Drive</span>' : '<span class="text-muted">Disconnected</span>'
      }
    ];

    const body = showModal('Connected Integrations', `
      ${googleError ? `<div class="audit-review-banner reverted">${escHtml(googleError)}</div>` : ''}
      <div class="modal-list">
        ${connectors.map((item) => `
          <div class="modal-list-item ${focusKey === item.key ? 'selected' : ''}">
            <span style="display:inline-flex;">${item.icon}</span>
            <span class="modal-item-meta">
              <span class="modal-item-title">${escHtml(item.name)}</span>
              <span class="modal-item-sub">${escHtml(item.statusText)}</span>
            </span>
            <span class="status-badge ${item.connected ? 'status-badge-completed' : 'status-badge-cancelled'}">${item.connected ? 'Connected' : 'Not Connected'}</span>
            ${item.actionHtml}
          </div>
        `).join('')}
      </div>
      ${g.connected && googleFiles.length ? `
        <div class="modal-section-box">
          <strong>Recent Google Drive Files</strong>
          <div class="modal-list">
            ${googleFiles.map((f) => `<div class="modal-list-item"><span class="modal-item-meta"><span class="modal-item-title">${escHtml(f.name)}</span><span class="modal-item-sub">${escHtml(f.mimeType || '')}</span></span></div>`).join('')}
          </div>
        </div>
      ` : ''}
    `, { large: true });

    body.querySelector('#btn-int-google-connect')?.addEventListener('click', async () => {
      try {
        const res = await integrationSvc.connectGoogleDrive();
        if (res.authorizationUrl) window.location.assign(res.authorizationUrl);
      } catch (err) { toastCallback(err.message, 'error'); }
    });

    body.querySelector('#btn-int-google-disconnect')?.addEventListener('click', async () => {
      try {
        await integrationSvc.disconnectGoogleDrive();
        googleFiles = [];
        await loadDrive();
        toastCallback('Google Drive disconnected.', 'success');
        renderBody();
      } catch (err) { toastCallback(err.message, 'error'); }
    });

    body.querySelector('#btn-int-open-n8n')?.addEventListener('click', () => {
      openN8nModal();
    });
  };

  renderBody();
}

export async function openFullHistoryModal() {
  let tab = 'tasks'; // 'tasks' | 'kept' | 'runs'
  await refreshCallback();

  const renderBody = () => {
    const { agentHistory = [], keptHistory = [], legacyRuns = [] } = getState();
    const body = showModal('Full Execution History', `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div class="modal-tabs" style="border:none;padding:0;">
          <button type="button" class="modal-tab-btn ${tab === 'tasks' ? 'active' : ''}" data-hist-tab="tasks">Agent Sessions (${agentHistory.length})</button>
          <button type="button" class="modal-tab-btn ${tab === 'kept' ? 'active' : ''}" data-hist-tab="kept">Kept Workflows (${keptHistory.length})</button>
          <button type="button" class="modal-tab-btn ${tab === 'runs' ? 'active' : ''}" data-hist-tab="runs">Audit Runs (${legacyRuns.length})</button>
        </div>
        <div style="display:flex;gap:8px;">
          <a class="btn btn-outline btn-sm" href="/api/runs/export?format=json">Export JSON</a>
          <a class="btn btn-outline btn-sm" href="/api/runs/export?format=csv">Export CSV</a>
        </div>
      </div>

      <div class="modal-list">
        ${tab === 'tasks' ? (
          agentHistory.length
            ? agentHistory.map((t) => `
                <button type="button" class="modal-list-item" data-reopen-task="${escHtml(t.id)}">
                  <span class="modal-item-meta">
                    <span class="modal-item-title">${escHtml(t.workflowName || 'Workflow Agent')} · ${escHtml(t.status)}</span>
                    <span class="modal-item-sub">${escHtml(t.instruction || '')}</span>
                    <span class="modal-item-mono">${escHtml(t.targetPath || '')} · ${escHtml(formatDateTime(t.createdAt))}</span>
                  </span>
                  <span class="btn btn-outline btn-sm">Open</span>
                </button>
              `).join('')
            : '<div class="text-secondary">No agent sessions recorded yet.</div>'
        ) : tab === 'kept' ? (
          keptHistory.length
            ? keptHistory.map((k) => `
                <div class="modal-list-item">
                  <span class="modal-item-meta">
                    <span class="modal-item-title">${escHtml(k.workflowName)}</span>
                    <span class="modal-item-sub">${escHtml(k.description)}</span>
                    <span class="modal-item-mono">${escHtml(formatDateTime(k.completedAt))}</span>
                  </span>
                  <span class="status-badge status-badge-completed">Kept</span>
                </div>
              `).join('')
            : '<div class="text-secondary">No kept workflows yet.</div>'
        ) : (
          legacyRuns.length
            ? legacyRuns.map((r) => `
                <div class="modal-list-item">
                  <span class="modal-item-meta">
                    <span class="modal-item-title">${escHtml(r.workflowName)} (${escHtml(r.status)})</span>
                    <span class="modal-item-mono">${escHtml(formatDateTime(r.startedAt))}</span>
                  </span>
                  <a class="btn btn-outline btn-sm" href="/api/runs/${encodeURIComponent(r.id)}/export?format=json">JSON</a>
                </div>
              `).join('')
            : '<div class="text-secondary">No legacy runs recorded.</div>'
        )}
      </div>
    `, { large: true });

    body.querySelectorAll('[data-hist-tab]').forEach((btn) => {
      btn.addEventListener('click', () => { tab = btn.dataset.histTab; renderBody(); });
    });
    body.querySelectorAll('[data-reopen-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        closeModal();
        await reopenTaskCallback(btn.dataset.reopenTask);
      });
    });
  };

  renderBody();
}

export async function openSettingsModal() {
  const body = showModal('Settings & Sandbox Controls', '<div class="text-secondary">Loading backend status…</div>');
  try {
    const [health, files, routerStatus] = await Promise.all([
      integrationSvc.getSystemHealth(),
      workflowSvc.fetchSandboxFiles(),
      integrationSvc.getRouterStatus().catch(() => null)
    ]);

    const renderTree = (nodes, depth = 0) => nodes.slice(0, 60).map((n) => {
      const pad = '&nbsp;'.repeat(depth * 3);
      if (n.type === 'dir') {
        return `<div>${pad}📁 <strong>${escHtml(n.name)}/</strong></div>${renderTree(n.children || [], depth + 1)}`;
      }
      return `<div>${pad}📄 ${escHtml(n.name)}</div>`;
    }).join('');

    body.innerHTML = `
      <div class="modal-section-box">
        <strong>System Health</strong>
        <div class="text-secondary">Planner: <span class="modal-item-mono">${escHtml(health.planner?.label || 'Hybrid Router')}</span></div>
        <div class="text-secondary">Sandbox Root: <span class="modal-item-mono">${escHtml(health.sandboxRoot || '')}</span></div>
      </div>

      ${routerStatus?.models?.length ? `
        <div class="modal-section-box">
          <strong>Configured AI Models (${routerStatus.models.length})</strong>
          <div class="modal-list" style="max-height:150px;overflow-y:auto;">
            ${routerStatus.models.map((m) => `
              <div class="modal-list-item" style="padding:7px 10px;">
                <span class="modal-item-meta">
                  <span class="modal-item-title">${escHtml(m.name)} (${escHtml(m.provider)})</span>
                </span>
                <span class="status-badge ${m.enabled && m.configuration?.valid ? 'status-badge-completed' : 'status-badge-cancelled'}">${m.enabled ? 'Enabled' : 'Disabled'}</span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="modal-section-box">
        <strong>Sandbox Directory Tree</strong>
        <div class="modal-item-mono" style="max-height:180px;overflow-y:auto;line-height:1.55;">
          ${renderTree(files.tree || [])}
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
        <button type="button" class="btn btn-outline btn-sm" id="btn-modal-reset-demo">Reset Demo Sandbox Fixtures</button>
        <a class="btn btn-outline btn-sm" href="/legacy">Open Legacy UI</a>
      </div>
    `;

    body.querySelector('#btn-modal-reset-demo')?.addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        const res = await workflowSvc.resetSandboxDemo(false);
        await refreshCallback();
        toastCallback(res.message || 'Sandbox reset cleanly.', 'success');
        openSettingsModal();
      } catch (err) {
        toastCallback(err.message, 'error');
        btn.disabled = false;
      }
    });
  } catch (err) {
    body.innerHTML = `<div class="audit-review-banner reverted">${escHtml(err.message)}</div>`;
  }
}

export function openProfileModal() {
  const { authenticated, user } = getState();
  showModal('User Account', authenticated && user ? `
    <div class="modal-section-box">
      <div style="display:flex;align-items:center;gap:12px;">
        <span class="sidebar-avatar" style="width:40px;height:40px;font-size:15px;">${escHtml((user.full_name || user.email || 'U').slice(0, 1).toUpperCase())}</span>
        <div>
          <div style="font-weight:600;font-size:15px;">${escHtml(user.full_name || 'FlowPack User')}</div>
          <div class="text-secondary">${escHtml(user.email || '')}</div>
        </div>
      </div>
      <div class="text-muted">${user.email_confirmed_at ? 'Email verified' : 'Email verification pending'}</div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button type="button" class="btn btn-solid-blue btn-sm" id="btn-goto-account">Manage Account</button>
    </div>
  ` : `
    <div class="modal-section-box">
      <strong>Local Workspace Mode</strong>
      <p class="text-secondary">You are currently using FlowPack locally without a signed-in cloud account. Sign in to sync cloud profile settings and connect Google Drive.</p>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button type="button" class="btn btn-solid-blue btn-sm" id="btn-goto-account">Sign In / Create Account</button>
    </div>
  `);

  modalRoot.querySelector('#btn-goto-account')?.addEventListener('click', () => {
    navigateToAccount();
  });
}

const ACTION_PERMISSION_META = [
  { key: 'read', label: 'Read files', desc: 'Inspect directory contents and read documents inside approved READ paths.' },
  { key: 'write', label: 'Write files', desc: 'Create or update files inside approved WRITE paths (overwrite requires gate approval).' },
  { key: 'create', label: 'Create folders', desc: 'Create destination subdirectories inside approved WRITE paths.' },
  { key: 'copy', label: 'Copy files', desc: 'Copy source files into organized destinations while preserving originals.' },
  { key: 'generate_document', label: 'Generate reports & spreadsheets', desc: 'Produce Markdown, PDF, DOCX, or XLSX summaries.' },
  { key: 'move', label: 'Move files (elevated)', desc: 'Relocate files across approved directories.' },
  { key: 'rename', label: 'Rename files (elevated)', desc: 'Rename files while preserving extensions.' },
  { key: 'delete', label: 'Delete files (elevated)', desc: 'Move files to .flowpack-trash (requires declared delete prefixes).' },
  { key: 'execute_workflow', label: 'Run workflow', desc: 'Allow executing this workflow in the Workflow Agent workspace.' }
];

export function openWorkflowDocumentationModal(wf) {
  if (!wf) return;
  const steps = Array.isArray(wf.stepsTemplate) ? wf.stepsTemplate : [];
  const whatItDoes = Array.isArray(wf.whatItDoes) ? wf.whatItDoes : [];
  const perms = wf.installedMeta?.approvedGrants || wf.permissions || {};
  const readPaths = perms.READ || perms.readPaths || [];
  const writePaths = perms.WRITE || perms.writePaths || [];
  const deletePaths = perms.ALLOWED_DELETE_PREFIXES || perms.deletePaths || [];

  const hasDocs = Boolean(wf.description || whatItDoes.length || steps.length || wf.sourceFile);
  if (!hasDocs) {
    showModal('Documentation Unavailable', '<p class="text-secondary">No workflow documentation metadata is available for this entry.</p>');
    return;
  }

  showModal(`Documentation — ${wf.name}`, `
    <div class="modal-section-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>${escHtml(wf.name)} (v${escHtml(wf.version || '1.0')})</strong>
        <span class="text-muted">${escHtml(wf.author || 'FlowPack')} · ${escHtml(wf.category || 'Automation')}</span>
      </div>
      <p class="text-secondary">${escHtml(wf.description || 'No description provided.')}</p>
      ${wf.sourceFile ? `<div class="text-muted">Package source: <code class="modal-item-mono">${escHtml(wf.sourceFile)}</code></div>` : ''}
      ${wf.summaryFilename ? `<div class="text-muted">Summary output: <code class="modal-item-mono">${escHtml(wf.summaryFilename)}</code></div>` : ''}
    </div>

    ${whatItDoes.length ? `
      <div class="modal-section-box">
        <strong>Capabilities &amp; Behavior</strong>
        <ul class="wf-bullet-list">
          ${whatItDoes.map((line) => `<li>${escHtml(line)}</li>`).join('')}
        </ul>
      </div>
    ` : ''}

    ${steps.length ? `
      <div class="modal-section-box">
        <strong>Execution Stages (${steps.length})</strong>
        <ol class="wf-details-steps">
          ${steps.map((s) => `<li><strong>${escHtml(s.title)}</strong>${s.subtitle ? ` — ${escHtml(s.subtitle)}` : ''}</li>`).join('')}
        </ol>
      </div>
    ` : ''}

    <div class="modal-section-box">
      <strong>Declared Sandbox Boundaries</strong>
      <div class="text-secondary">READ: <code class="modal-item-mono">${escHtml(readPaths.join(', ') || 'None')}</code></div>
      <div class="text-secondary">WRITE: <code class="modal-item-mono">${escHtml(writePaths.join(', ') || 'None')}</code></div>
      <div class="text-secondary">DELETE PREFIXES: <code class="modal-item-mono">${escHtml(deletePaths.join(', ') || 'None (deletes blocked)')}</code></div>
      <div class="text-muted">${escHtml(perms.blockedLabel || wf.permissions?.blockedLabel || 'All directories outside declared paths remain blocked.')}</div>
    </div>
  `, { large: true });
}

export function openPermissionDialog(wf, { mode = 'edit', onCompleted } = {}) {
  if (!wf) return;
  const isInstall = mode === 'install';
  const wfPerms = wf.permissions || {};
  const existingGrants = wf.installedMeta?.approvedGrants || {};
  const readPaths = (isInstall ? (wfPerms.READ || wfPerms.readPaths) : (existingGrants.READ || wfPerms.READ || [])) || [];
  const writePaths = (isInstall ? (wfPerms.WRITE || wfPerms.writePaths) : (existingGrants.WRITE || wfPerms.WRITE || [])) || [];
  const deletePrefixes = (isInstall ? (wfPerms.ALLOWED_DELETE_PREFIXES || wfPerms.deletePaths) : (existingGrants.ALLOWED_DELETE_PREFIXES || [])) || [];
  const requested = wfPerms.actionPermissions && typeof wfPerms.actionPermissions === 'object' ? wfPerms.actionPermissions : {};
  const currentActions = isInstall
    ? buildInstallDefaults(wfPerms)
    : (existingGrants.actionPermissions || buildInstallDefaults(wfPerms));

  const body = showModal(
    isInstall ? `Install & Approve Permissions — ${wf.name}` : `Manage Permissions — ${wf.name}`,
    `
      <div id="perm-dialog-error" class="audit-review-banner reverted hidden"></div>

      <div class="modal-section-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong>${escHtml(wf.name)}</strong>
          <span class="status-badge ${wf.isInstalled ? 'status-badge-completed' : 'status-badge-cancelled'}">${wf.isInstalled ? 'Installed' : 'Not Installed'}</span>
        </div>
        <p class="text-secondary" style="font-size:12.5px;">All declared paths are strictly verified by the backend sandbox guard inside <code>./sandbox_demo/</code> or workspace boundaries.</p>
      </div>

      <div class="modal-section-box">
        <label class="text-muted" for="perm-read-input">Approved READ Paths (one per line)</label>
        <textarea class="modal-textarea text-mono" id="perm-read-input" rows="2" ${isInstall ? 'readonly' : ''}>${escHtml(readPaths.join('\n'))}</textarea>
        <label class="text-muted" for="perm-write-input">Approved WRITE Paths (one per line)</label>
        <textarea class="modal-textarea text-mono" id="perm-write-input" rows="2" ${isInstall ? 'readonly' : ''}>${escHtml(writePaths.join('\n'))}</textarea>
        <div class="text-muted">Delete prefixes: <code class="modal-item-mono">${escHtml(deletePrefixes.join(', ') || 'None declared (delete permission disabled)')}</code></div>
      </div>

      <div class="modal-section-box">
        <strong>Action Permissions</strong>
        <p class="text-muted">${isInstall ? 'Elevated permissions are unchecked by default. Enable only actions you explicitly approve.' : 'Grant or revoke action capabilities for this installed workflow.'}</p>
        <div class="modal-list" style="max-height:220px;overflow-y:auto;">
          ${ACTION_PERMISSION_META.map((item) => {
            const checked = Boolean(currentActions[item.key]);
            const isRequested = requested[item.key] === true;
            const disabled = item.key === 'delete' && deletePrefixes.length === 0;
            return `
              <label class="modal-list-item" style="padding:8px 10px;cursor:${disabled ? 'not-allowed' : 'pointer'};opacity:${disabled ? '0.6' : '1'};">
                <input type="checkbox" data-perm-action="${item.key}" ${checked && !disabled ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
                <span class="modal-item-meta">
                  <span class="modal-item-title">${escHtml(item.label)}${isRequested ? ' <span class="text-muted" style="font-weight:400;">(Requested)</span>' : ''}</span>
                  <span class="modal-item-sub" style="white-space:normal;">${escHtml(item.desc)}</span>
                </span>
                <span class="status-badge ${checked && !disabled ? 'status-badge-completed' : 'status-badge-cancelled'}">${checked && !disabled ? 'Granted' : 'Denied'}</span>
              </label>
            `;
          }).join('')}
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:10px;">
        <button type="button" class="btn btn-outline btn-sm" data-modal-close>Cancel</button>
        <button type="button" class="btn btn-solid-blue btn-sm" id="btn-perm-submit">
          ${isInstall ? 'Confirm &amp; Install Workflow' : 'Save Permissions'}
        </button>
      </div>
    `,
    { large: true }
  );

  // Live toggle badge label when checkboxes change
  body.querySelectorAll('[data-perm-action]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const badge = cb.closest('.modal-list-item')?.querySelector('.status-badge');
      if (badge) {
        badge.textContent = cb.checked ? 'Granted' : 'Denied';
        badge.className = `status-badge ${cb.checked ? 'status-badge-completed' : 'status-badge-cancelled'}`;
      }
    });
  });

  const submitBtn = body.querySelector('#btn-perm-submit');
  const errBox = body.querySelector('#perm-dialog-error');

  submitBtn.addEventListener('click', async () => {
    if (submitBtn.disabled) return;
    errBox.classList.add('hidden');
    submitBtn.disabled = true;
    const origText = submitBtn.innerHTML;
    submitBtn.innerHTML = `<span class="spinner"></span> ${isInstall ? 'Installing…' : 'Saving…'}`;

    try {
      const parsePaths = (id) => body.querySelector(`#${id}`).value.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
      const nextRead = parsePaths('perm-read-input');
      const nextWrite = parsePaths('perm-write-input');
      const actionPermissions = Object.fromEntries(
        [...body.querySelectorAll('[data-perm-action]')].map((el) => [el.dataset.permAction, el.checked])
      );

      const approvedGrants = {
        READ: nextRead,
        WRITE: nextWrite,
        ALLOWED_DELETE_PREFIXES: deletePrefixes,
        requireApprovalForOverwrite: existingGrants.requireApprovalForOverwrite !== false,
        requireApprovalForDelete: existingGrants.requireApprovalForDelete !== false,
        actionPermissions
      };

      if (isInstall) {
        await workflowSvc.installWorkflow(wf.id, approvedGrants);
        toastCallback(`Installed "${wf.name}" into My Workflows.`, 'success');
      } else {
        await workflowSvc.updateWorkflowPermissions(wf.id, approvedGrants);
        toastCallback(`Permissions updated for "${wf.name}".`, 'success');
      }

      await refreshCallback();
      closeModal();
      onCompleted?.();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
      submitBtn.disabled = false;
      submitBtn.innerHTML = origText;
    }
  });
}

export async function openGoogleDriveManageModal({ config, connection, onChanged } = {}) {
  let files = [];
  let filesError = '';
  if (connection?.status === 'connected') {
    try {
      const res = await integrationSvc.listGoogleFiles({ pageSize: 8 });
      files = res.files || [];
    } catch (err) {
      filesError = err.message;
    }
  }

  const statusText = connection?.status || (config?.ready ? 'disconnected' : 'unavailable');
  const body = showModal('Manage Google Drive Integration', `
    <div class="modal-section-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:10px;">
          <span class="integration-logo-box" style="width:36px;height:36px;">${brandIcons.googleDrive}</span>
          <div>
            <strong>Google Drive</strong>
            <div class="text-secondary">${escHtml(connection?.google_email || 'No Google account linked')}</div>
          </div>
        </div>
        <span class="status-badge ${statusText === 'connected' ? 'status-badge-completed' : statusText === 'revoked' || statusText === 'expired' ? 'status-badge-warning' : 'status-badge-cancelled'}">${escHtml(statusText)}</span>
      </div>
      ${connection?.last_refreshed_at ? `<div class="text-muted">Last verified: ${escHtml(formatDateTime(connection.last_refreshed_at))}</div>` : ''}
      ${Array.isArray(connection?.scopes) && connection.scopes.length ? `<div class="text-muted">Scopes: <code class="modal-item-mono">${escHtml(connection.scopes.join(', '))}</code></div>` : ''}
    </div>

    ${filesError ? `<div class="audit-review-banner reverted">${escHtml(filesError)}</div>` : ''}

    ${files.length ? `
      <div class="modal-section-box">
        <strong>Recent Drive Files (${files.length})</strong>
        <div class="modal-list" style="max-height:180px;overflow-y:auto;">
          ${files.map((f) => `
            <div class="modal-list-item" style="padding:8px 10px;">
              <span class="modal-item-meta">
                <span class="modal-item-title">${escHtml(f.name)}</span>
                <span class="modal-item-sub">${escHtml(f.mimeType || '')}</span>
              </span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}

    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <button type="button" class="btn btn-danger btn-sm" id="btn-gd-disconnect" ${connection ? '' : 'disabled'}>Disconnect</button>
      <div style="display:flex;gap:8px;">
        <button type="button" class="btn btn-outline btn-sm" data-modal-close>Close</button>
        <button type="button" class="btn btn-solid-blue btn-sm" id="btn-gd-reconnect" ${config?.ready ? '' : 'disabled'}>Reconnect Google Drive</button>
      </div>
    </div>
  `, { large: true });

  body.querySelector('#btn-gd-reconnect')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Connecting…';
    try {
      const res = await integrationSvc.connectGoogleDrive();
      if (res.authorizationUrl) {
        window.location.assign(res.authorizationUrl);
      } else {
        throw new Error('Backend did not return a Google authorization URL.');
      }
    } catch (err) {
      toastCallback(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Reconnect Google Drive';
    }
  });

  body.querySelector('#btn-gd-disconnect')?.addEventListener('click', async (event) => {
    if (!window.confirm('Disconnect Google Drive? Stored encrypted OAuth credentials for your account will be removed. Local workflows and sandbox files will remain untouched.')) {
      return;
    }
    const btn = event.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Disconnecting…';
    try {
      await integrationSvc.disconnectGoogleDrive();
      toastCallback('Google Drive disconnected.', 'success');
      closeModal();
      await onChanged?.();
    } catch (err) {
      toastCallback(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Disconnect';
    }
  });
}

export function openIntegrationUnavailableModal(integration) {
  if (!integration) return;
  showModal(`${integration.name} — Not Configured`, `
    <div class="modal-section-box">
      <div style="display:flex;align-items:center;gap:12px;">
        <span class="integration-logo-box">${integration.logo}</span>
        <div>
          <strong>${escHtml(integration.name)}</strong>
          <div class="text-secondary">${escHtml(integration.description)}</div>
        </div>
      </div>
      <p class="text-secondary" style="margin-top:6px;">${escHtml(integration.unavailableReason)}</p>
      <div class="text-muted">Supported backend integrations right now: <strong>Google Drive</strong> (OAuth 2.0 + PKCE) and <strong>N8N</strong> (backend API &amp; webhook triggers).</div>
    </div>
    <div style="display:flex;justify-content:flex-end;">
      <button type="button" class="btn btn-outline btn-sm" data-modal-close>Close</button>
    </div>
  `);
}
