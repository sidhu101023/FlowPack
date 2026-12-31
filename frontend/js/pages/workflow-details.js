/**
 * Workflow Details Page Controller
 */
import { escHtml, icons } from '../services/api.js';
import { getState, setState, subscribe } from '../core/state.js';
import { getRouteQuery, navigateToIntegrations, navigateToLibrary, navigateToMyWorkflows, navigateToNewChat, navigateToWorkflowDetails } from '../core/router.js';
import * as workflowSvc from '../services/workflow-service.js';
import * as executionSvc from '../services/execution-service.js';
import * as integrationSvc from '../services/integration-service.js';
import { bindSidebarEvents, renderSidebar } from '../components/sidebar.js';
import {
  initModalSystem,
  openFullHistoryModal,
  openIntegrationsModal,
  openN8nModal,
  openProfileModal,
  openSettingsModal,
  openWorkflowsModal
} from '../components/modal.js';

function showToast(message, kind = 'info') {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;
  const el = document.createElement('div');
  el.className = `toast ${kind !== 'info' ? `toast-${kind}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function loadData() {
  const [wfRes, agentRes, authRes] = await Promise.all([
    workflowSvc.fetchWorkflows().catch(() => ({ workflows: [], installedWorkflows: [], libraryWorkflows: [] })),
    executionSvc.listAgentTasks().catch(() => ({ tasks: [] })),
    integrationSvc.getAuthSession().catch(() => ({ authenticated: false, user: null }))
  ]);

  setState({
    workflows: wfRes.workflows || [],
    installedWorkflows: wfRes.installedWorkflows || [],
    libraryWorkflows: wfRes.libraryWorkflows || [],
    agentHistory: agentRes.tasks || [],
    authenticated: Boolean(authRes?.authenticated && authRes?.user),
    user: authRes?.user || null
  });
}

function renderDetailsPage(state) {
  const sidebarEl = document.getElementById('sidebar');
  renderSidebar(sidebarEl, state, { activeNav: 'workflows' });

  const backdrop = document.getElementById('drawer-backdrop');
  backdrop?.classList.toggle('hidden', !state.mobileSidebarOpen);

  const mainEl = document.getElementById('wf-details-container');
  if (!mainEl) return;

  const wfId = getRouteQuery().get('id');
  const wf = (state.workflows || []).find((w) => w.id === wfId) || state.installedWorkflows?.[0] || state.workflows?.[0];

  if (!wf) {
    mainEl.innerHTML = `<div class="glass-panel wf-details-card"><h2>Workflow not found</h2><p class="text-secondary">Select a workflow from the sidebar or Library.</p><button type="button" class="btn btn-solid-blue btn-sm" id="btn-back-new-chat">Back to New Chat</button></div>`;
    return;
  }

  const grants = wf.installedMeta?.approvedGrants || wf.permissions || {};
  const readPaths = (grants.READ || grants.readPaths || []).join('\n');
  const writePaths = (grants.WRITE || grants.writePaths || []).join('\n');
  const actionPerms = grants.actionPermissions || { read: true, write: true, create: true, copy: false, move: false, rename: false, delete: false, execute_workflow: true, generate_document: false };
  const actionRows = [
    ['read', 'Read files'], ['write', 'Write files'], ['create', 'Create folders'],
    ['copy', 'Copy files'], ['generate_document', 'Generate reports'], ['move', 'Move files'],
    ['rename', 'Rename files'], ['delete', 'Delete files'], ['execute_workflow', 'Run workflow']
  ];

  mainEl.innerHTML = `
    <div class="wf-details-header">
      <div>
        <span class="text-muted">${escHtml(wf.category || 'Automation')} · v${escHtml(wf.version || '1.0')} · by ${escHtml(wf.author || 'FlowPack')}</span>
        <h1 class="text-hero" style="font-size:28px;margin-top:4px;">${escHtml(wf.name)}</h1>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button type="button" class="btn btn-outline btn-sm" id="btn-wf-back">← New Chat</button>
        ${wf.isInstalled ? `
          <button type="button" class="btn btn-outline btn-sm" id="btn-wf-export">Export .flowpack</button>
          <button type="button" class="btn btn-solid-blue btn-sm" id="btn-wf-use">Open in Workspace</button>
        ` : `
          <button type="button" class="btn btn-solid-blue btn-sm" id="btn-wf-install">Install Workflow</button>
        `}
      </div>
    </div>

    <div class="wf-details-grid">
      <div style="display:flex;flex-direction:column;gap:18px;">
        <section class="glass-panel wf-details-card">
          <h2 class="text-panel-title">Overview</h2>
          <p class="text-secondary">${escHtml(wf.description || '')}</p>
          ${(wf.whatItDoes || []).length ? `
            <ul class="wf-bullet-list">
              ${wf.whatItDoes.map((item) => `<li>${escHtml(item)}</li>`).join('')}
            </ul>
          ` : ''}
        </section>

        <section class="glass-panel wf-details-card">
          <h2 class="text-panel-title">Planned Steps Template</h2>
          <div class="execution-timeline">
            ${(wf.stepsTemplate || []).map((step) => `
              <div class="timeline-item">
                <div class="timeline-rail">
                  <span class="timeline-node completed">${icons.workflow}</span>
                  <span class="timeline-connector"></span>
                </div>
                <div class="timeline-content">
                  <div class="timeline-title">${escHtml(step.title)}</div>
                  <div class="timeline-desc">${escHtml(step.subtitle || '')}</div>
                </div>
              </div>
            `).join('') || '<p class="text-muted">Adaptive steps generated at runtime.</p>'}
          </div>
        </section>
      </div>

      <section class="glass-panel wf-details-card">
        <h2 class="text-panel-title">Sandbox Permissions</h2>
        <p class="text-muted">All filesystem paths stay inside <code>./sandbox_demo/</code> or workspace boundaries.</p>
        <label class="text-muted" for="wf-read-paths">READ Paths (one per line)</label>
        <textarea class="modal-textarea text-mono" id="wf-read-paths" rows="2" ${wf.isInstalled ? '' : 'disabled'}>${escHtml(readPaths)}</textarea>
        <label class="text-muted" for="wf-write-paths">WRITE Paths (one per line)</label>
        <textarea class="modal-textarea text-mono" id="wf-write-paths" rows="2" ${wf.isInstalled ? '' : 'disabled'}>${escHtml(writePaths)}</textarea>
        <div class="modal-checkbox-grid">
          ${actionRows.map(([key, label]) => `
            <label class="modal-checkbox-row">
              <input type="checkbox" data-wf-perm="${key}" ${actionPerms[key] ? 'checked' : ''} ${wf.isInstalled ? '' : 'disabled'} />
              <span>${escHtml(label)}</span>
            </label>
          `).join('')}
        </div>
        ${wf.isInstalled ? '<button type="button" class="btn btn-solid-blue btn-sm" id="btn-wf-save-perms">Save Reviewed Permissions</button>' : ''}
      </section>
    </div>
  `;

  mainEl.querySelector('#btn-wf-back')?.addEventListener('click', () => navigateToNewChat());
  mainEl.querySelector('#btn-back-new-chat')?.addEventListener('click', () => navigateToNewChat());
  mainEl.querySelector('#btn-wf-use')?.addEventListener('click', () => navigateToNewChat({ workflowId: wf.id }));
  mainEl.querySelector('#btn-wf-export')?.addEventListener('click', async () => {
    try { await workflowSvc.exportWorkflowPackage(wf.id); showToast('Package exported.', 'success'); }
    catch (err) { showToast(err.message, 'error'); }
  });
  mainEl.querySelector('#btn-wf-install')?.addEventListener('click', async () => {
    try {
      await workflowSvc.installWorkflow(wf.id, grants);
      await loadData();
      showToast(`Installed "${wf.name}".`, 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  mainEl.querySelector('#btn-wf-save-perms')?.addEventListener('click', async () => {
    try {
      const parseLines = (id) => document.getElementById(id).value.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
      const nextPerms = Object.fromEntries([...document.querySelectorAll('[data-wf-perm]')].map((el) => [el.dataset.wfPerm, el.checked]));
      await workflowSvc.updateWorkflowPermissions(wf.id, {
        READ: parseLines('wf-read-paths'),
        WRITE: parseLines('wf-write-paths'),
        ALLOWED_DELETE_PREFIXES: grants.ALLOWED_DELETE_PREFIXES || [],
        requireApprovalForOverwrite: true,
        requireApprovalForDelete: true,
        actionPermissions: nextPerms
      });
      await loadData();
      showToast('Permissions updated.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
}

export async function initWorkflowDetailsPage() {
  initModalSystem(document.getElementById('modal-root'), {
    onToast: showToast,
    onRefreshData: loadData,
    onReopenTask: (taskId) => navigateToNewChat({ taskId })
  });

  subscribe(renderDetailsPage);

  const sidebarEl = document.getElementById('sidebar');
  bindSidebarEvents(sidebarEl, {
    onNewChat: () => navigateToNewChat(),
    onToggleCollapse: () => setState((prev) => ({ sidebarCollapsed: !prev.sidebarCollapsed })),
    onOpenLibrary: () => navigateToLibrary(),
    onOpenN8n: () => openN8nModal(),
    onOpenIntegrations: () => navigateToIntegrations(),
    onOpenWorkflow: (wfId) => navigateToWorkflowDetails(wfId),
    onViewAllWorkflows: () => navigateToMyWorkflows(),
    onToggleHistoryFilter: () => setState((prev) => ({ historyFilterOpen: !prev.historyFilterOpen })),
    onSetHistoryFilter: (filter) => setState({ historyFilter: filter }),
    onOpenHistory: (taskId) => navigateToNewChat({ taskId }),
    onViewFullHistory: () => openFullHistoryModal(),
    onOpenProfile: () => openProfileModal(),
    onOpenSettings: () => openSettingsModal()
  });

  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => {
    setState((prev) => ({ mobileSidebarOpen: !prev.mobileSidebarOpen }));
  });
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
    setState({ mobileSidebarOpen: false });
  });

  await loadData();
}
