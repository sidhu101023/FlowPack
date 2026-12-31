/**
 * New Chat & Execution Workspace Controller
 */
import { brandIcons, escHtml, icons } from '../services/api.js';
import { getState, isTaskActive, resetToNewChat, setState, subscribe } from '../core/state.js';
import { getRouteQuery, navigateToAccount, navigateToIntegrations, navigateToLibrary, navigateToMyWorkflows, navigateToWorkflowDetails, syncTaskIdInUrl } from '../core/router.js';
import * as workflowSvc from '../services/workflow-service.js';
import * as executionSvc from '../services/execution-service.js';
import * as integrationSvc from '../services/integration-service.js';
import { bindSidebarEvents, renderSidebar } from '../components/sidebar.js';
import { bindPromptBarEvents, renderPromptBar } from '../components/prompt-bar.js';
import { renderAgenticPlanningCard } from '../components/timeline.js';
import { bindAuditLogEvents, renderAuditLogPanel } from '../components/audit-log.js';
import {
  initModalSystem,
  openFolderPickerModal,
  openFullHistoryModal,
  openIntegrationsModal,
  openN8nModal,
  openProfileModal,
  openSettingsModal,
  openWorkflowsModal
} from '../components/modal.js';

let pollTimer = null;
let editingWorkflowName = false;
let lastSubmittedRequest = null; // { text, folderPath, timestamp }

function showToast(message, kind = 'info') {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;
  const el = document.createElement('div');
  el.className = `toast ${kind !== 'info' ? `toast-${kind}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function getFirstName(state) {
  if (state.authenticated && state.user) {
    const full = String(state.user.full_name || '').trim();
    if (full) return full.split(/\s+/)[0];
    if (state.user.email) return state.user.email.split('@')[0];
  }
  return 'there';
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(taskId) {
  stopPolling();
  if (!taskId) return;
  pollTimer = setInterval(async () => {
    try {
      const res = await executionSvc.getExecution(taskId);
      const task = res.execution;
      if (!task) {
        stopPolling();
        return;
      }
      setState({
        activeTask: task,
        isStopping: task.controlRequested === 'cancel' && task.status !== 'cancelled'
      });
      if (!isTaskActive(task)) {
        stopPolling();
        await refreshSharedData();
      }
    } catch {
      stopPolling();
    }
  }, 900);
}

async function refreshSharedData() {
  const [wfRes, agentRes, keptRes, runsRes] = await Promise.all([
    workflowSvc.fetchWorkflows().catch(() => ({ workflows: [], installedWorkflows: [], libraryWorkflows: [], planner: null })),
    executionSvc.listAgentTasks().catch(() => ({ tasks: [] })),
    executionSvc.listKeptHistory().catch(() => ({ history: [] })),
    executionSvc.listLegacyRuns().catch(() => ({ runs: [] }))
  ]);

  let folders = getState().availableFolders;
  if (!folders.length) {
    folders = (await workflowSvc.fetchSandboxDirectories().catch(() => ({ folders: [] }))).folders || [];
  }

  setState({
    workflows: wfRes.workflows || [],
    installedWorkflows: wfRes.installedWorkflows || [],
    libraryWorkflows: wfRes.libraryWorkflows || [],
    planner: wfRes.planner || null,
    availableFolders: folders,
    agentHistory: agentRes.tasks || [],
    keptHistory: keptRes.history || [],
    legacyRuns: runsRes.runs || []
  });
}

async function loadSessionAndIntegrations() {
  const [authRes, n8nRes] = await Promise.all([
    integrationSvc.getAuthSession().catch(() => ({ authenticated: false, user: null })),
    integrationSvc.getN8nStatus().catch(() => ({ status: null }))
  ]);

  const authenticated = Boolean(authRes?.authenticated && authRes?.user);
  let googleRes = null;
  if (authenticated) {
    googleRes = await integrationSvc.getGoogleStatus().catch(() => null);
  }

  setState((prev) => ({
    authenticated,
    user: authRes?.user || null,
    integrations: {
      ...prev.integrations,
      n8n: {
        ...prev.integrations.n8n,
        checked: true,
        configured: Boolean(n8nRes?.status?.configured),
        baseUrlOrigin: n8nRes?.status?.baseUrlOrigin || null
      },
      google: {
        ...prev.integrations.google,
        checked: Boolean(googleRes),
        ready: Boolean(googleRes?.config?.ready),
        connected: googleRes?.connection?.status === 'connected',
        email: googleRes?.connection?.google_email || null
      }
    }
  }));
}

async function reopenTask(taskId) {
  if (!taskId) return;
  try {
    stopPolling();
    const res = await executionSvc.getExecution(taskId);
    const task = res.execution;
    if (!task) {
      showToast('Execution record could not be found.', 'error');
      return;
    }
    const knownAuditIds = new Set((task.timeline || []).map((e) => e.id).filter(Boolean));
    setState({
      workspaceView: 'execution',
      promptMode: 'workflow_agent',
      activeTaskId: task.id,
      activeTask: task,
      selectedFolder: task.targetPath || getState().selectedFolder,
      selectedWorkflowId: task.workflowId || null,
      workflowName: task.workflowName || '',
      chatMessages: [],
      knownAuditIds,
      isSubmitting: false,
      isStopping: false,
      validationError: '',
      mobileSidebarOpen: false
    });
    syncTaskIdInUrl(task.id);
    if (isTaskActive(task)) {
      startPolling(task.id);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleSubmitPrompt() {
  const state = getState();
  if (state.isSubmitting) return;

  const text = String(state.promptDraft || '').trim();
  if (!text) {
    setState({ validationError: 'Enter a prompt or workflow instruction.' });
    return;
  }

  if (state.promptMode === 'chat') {
    await handleChatSubmit(text);
    return;
  }

  // Workflow Agent Mode
  if (isTaskActive(state.activeTask)) {
    setState({ validationError: 'Stop or finish the active execution before starting a new workflow run.' });
    return;
  }

  const folder = String(state.selectedFolder || '').trim();
  if (!folder) {
    setState({ validationError: 'Select a workspace folder before submitting in Workflow Agent mode.' });
    const chip = document.querySelector('.folder-chip-btn');
    if (chip) {
      chip.classList.add('error-pulse');
      setTimeout(() => chip.classList.remove('error-pulse'), 1400);
    }
    return;
  }

  lastSubmittedRequest = { text, folderPath: folder, timestamp: new Date().toISOString() };
  setState({
    workspaceView: 'execution',
    isSubmitting: true,
    validationError: '',
    promptDraft: '',
    activeTask: null,
    activeTaskId: null,
    chatMessages: [],
    knownAuditIds: new Set()
  });

  try {
    const matchedWorkflow = (state.selectedWorkflowId
      ? state.installedWorkflows.find((w) => w.id === state.selectedWorkflowId)
      : null) || workflowSvc.findMatchingInstalledWorkflow(folder, state.installedWorkflows);

    let task;
    if (matchedWorkflow) {
      try {
        const res = await executionSvc.startWorkflowExecution({
          workflowId: matchedWorkflow.id,
          targetPath: folder,
          taskDescription: text
        });
        task = res.task;
      } catch (err) {
        // If installed workflow's READ/WRITE grant doesn't cover this folder, fall back to standalone agent start
        if (err.statusCode === 403) {
          const res = await executionSvc.startStandaloneAgent({
            instruction: text,
            readPaths: [folder],
            writePaths: [folder]
          });
          task = res.task;
        } else {
          throw err;
        }
      }
    } else {
      const res = await executionSvc.startStandaloneAgent({
        instruction: text,
        readPaths: [folder],
        writePaths: [folder]
      });
      task = res.task;
    }

    setState({
      isSubmitting: false,
      activeTaskId: task.id,
      activeTask: task
    });
    syncTaskIdInUrl(task.id);
    if (isTaskActive(task)) {
      startPolling(task.id);
    }
    await refreshSharedData();
  } catch (err) {
    setState({
      isSubmitting: false,
      validationError: err.message
    });
    showToast(err.message, 'error');
  }
}

async function handleChatSubmit(text) {
  const state = getState();
  const userMsg = {
    id: `u-${Date.now()}`,
    role: 'user',
    text,
    folderPath: state.selectedFolder || '',
    timestamp: new Date().toISOString()
  };

  setState((prev) => ({
    workspaceView: 'execution',
    isSubmitting: true,
    validationError: '',
    promptDraft: '',
    chatMessages: [...prev.chatMessages, userMsg]
  }));

  try {
    const contextPrefix = state.selectedFolder ? `[Selected Workspace Folder: ${state.selectedFolder}]\n` : '';
    const res = await executionSvc.sendChatPrompt(`${contextPrefix}${text}`);
    const assistantMsg = {
      id: `a-${Date.now()}`,
      role: 'assistant',
      text: res.text || 'No response text returned.',
      modelLabel: res.model ? `${res.provider || 'AI'} · ${res.model}` : 'FlowPack AI',
      timestamp: new Date().toISOString()
    };
    setState((prev) => ({
      isSubmitting: false,
      chatMessages: [...prev.chatMessages, assistantMsg]
    }));
  } catch (err) {
    const errorMsg = {
      id: `e-${Date.now()}`,
      role: 'assistant',
      text: `Unable to complete chat request: ${err.message}`,
      modelLabel: 'Backend Error',
      error: true,
      timestamp: new Date().toISOString()
    };
    setState((prev) => ({
      isSubmitting: false,
      chatMessages: [...prev.chatMessages, errorMsg]
    }));
    showToast(err.message, 'error');
  }
}

async function handleStopExecution() {
  const state = getState();
  const task = state.activeTask;
  if (!task || state.isStopping) return;

  setState({ isStopping: true });
  try {
    let res;
    if (task.organizationExecution?.status === 'running') {
      res = await executionSvc.cancelOrganizationExecution(task.id);
    } else {
      res = await executionSvc.cancelExecution(task.id);
    }
    const updated = res.execution;
    setState({
      activeTask: updated,
      isStopping: updated?.controlRequested === 'cancel' && updated?.status !== 'cancelled'
    });
    if (!isTaskActive(updated)) {
      stopPolling();
      await refreshSharedData();
    }
    showToast(updated?.status === 'cancelled' ? 'Execution cancelled. Completed operations preserved.' : 'Cancellation requested; finishing current safe step.', 'info');
  } catch (err) {
    setState({ isStopping: false });
    showToast(err.message, 'error');
  }
}

async function handleUndoAll() {
  const state = getState();
  const task = state.activeTask;
  if (!task || state.isReviewActionBusy) return;

  const confirmMsg = task.organizationExecution
    ? 'Remove ONLY verified unchanged files created by this execution? Originals and modified files are preserved.'
    : 'Revert filesystem changes recorded by this execution?';
  if (!window.confirm(confirmMsg)) return;

  setState({ isReviewActionBusy: true });
  try {
    if (task.organizationExecution) {
      const res = await executionSvc.undoOrganizationExecution(task.id);
      setState({ activeTask: res.execution, isReviewActionBusy: false });
      showToast('Safe verified undo completed.', 'success');
    } else {
      const res = await executionSvc.undoAgentTask(task.id);
      setState({ activeTask: res.task, isReviewActionBusy: false });
      const count = res.reverted?.length ?? res.task?.undoResults?.reverted?.length ?? 0;
      showToast(`Undo completed (${count} filesystem entry/entries processed).`, 'success');
    }
    await refreshSharedData();
  } catch (err) {
    setState({ isReviewActionBusy: false });
    showToast(err.message, 'error');
  }
}

async function handleKeepExecution() {
  const state = getState();
  const task = state.activeTask;
  if (!task || state.isReviewActionBusy) return;

  setState({ isReviewActionBusy: true });
  try {
    if (task.organizationExecution) {
      const res = await executionSvc.keepOrganizationExecution(task.id);
      setState({ activeTask: res.execution, isReviewActionBusy: false });
    } else {
      const res = await executionSvc.keepAgentTask(task.id);
      setState({ activeTask: res.task, isReviewActionBusy: false });
    }
    await refreshSharedData();
    showToast('Execution verified and kept in history.', 'success');
  } catch (err) {
    setState({ isReviewActionBusy: false });
    showToast(err.message, 'error');
  }
}

async function handleExecutionGateAction(action, btn) {
  const state = getState();
  const task = state.activeTask;
  if (!task) return;

  btn.disabled = true;
  try {
    let res;
    if (action === 'confirm-context') {
      const rejected = [...document.querySelectorAll('.gate-reject-mapping:checked')].map((i) => i.value);
      res = await executionSvc.confirmContext(task.id, rejected);
    } else if (action === 'rescan-context') {
      res = await executionSvc.rescanContext(task.id);
    } else if (action === 'reject-context') {
      res = await executionSvc.rejectContext(task.id);
    } else if (action === 'submit-clarification') {
      const answer = document.getElementById('gate-clarification-input')?.value || '';
      res = await executionSvc.answerClarification(task.id, answer);
    } else if (action === 'confirm-action-plan' || action === 'reject-action-plan') {
      res = await executionSvc.confirmActionPlan(task.id, action === 'confirm-action-plan');
    } else if (action === 'approve-tool' || action === 'deny-tool') {
      const out = action === 'approve-tool'
        ? await executionSvc.approvePendingTool(task.id)
        : await executionSvc.denyPendingTool(task.id);
      res = { execution: out.task };
    } else if (action === 'preview-org-plan') {
      res = await executionSvc.generateOrganizationPlan(task.id);
    } else if (action === 'approve-org-plan' || action === 'reject-org-plan') {
      res = await executionSvc.approveOrganizationPlan(task.id, {
        approved: action === 'approve-org-plan',
        expectedPlanId: btn.dataset.planId || undefined,
        expectedPlanFingerprint: btn.dataset.planFp || undefined
      });
    } else if (action === 'execute-org-plan') {
      res = await executionSvc.executeOrganizationPlan(task.id);
    } else if (action === 'resume-exec') {
      res = await executionSvc.resumeExecution(task.id);
    } else if (action === 'retry-exec') {
      res = await executionSvc.retryExecution(task.id);
    }

    const updated = res?.execution || res?.task;
    if (updated) {
      setState({ activeTask: updated });
      if (isTaskActive(updated)) startPolling(updated.id);
      else await refreshSharedData();
    }
  } catch (err) {
    btn.disabled = false;
    showToast(err.message, 'error');
  }
}

function renderInitialHero(state) {
  const firstName = getFirstName(state);
  const gConnected = Boolean(state.integrations.google?.connected);
  const n8nConnected = Boolean(state.integrations.n8n?.connected);

  const integrationItems = [
    { key: 'google-drive', label: 'Google Drive', icon: brandIcons.googleDrive, connected: gConnected },
    { key: 'n8n', label: 'N8N', icon: brandIcons.n8n, connected: n8nConnected },
    { key: 'python', label: 'Python', icon: brandIcons.python, connected: false },
    { key: 'gmail', label: 'Gmail', icon: brandIcons.gmail, connected: false },
    { key: 'github', label: 'GitHub', icon: brandIcons.github, connected: false },
    { key: 'google-docs', label: 'Google Docs', icon: brandIcons.googleDocs, connected: gConnected }
  ];

  const wfChipHtml = editingWorkflowName
    ? `<input type="text" class="workflow-name-input" id="workflow-name-input" maxlength="80" value="${escHtml(state.workflowName)}" placeholder="Workflow name" aria-label="Workflow name" />`
    : `<button type="button" class="workflow-name-chip ${state.workflowName ? '' : 'is-placeholder'}" id="btn-workflow-name-chip" title="Click to name this workflow session">
         <span>${escHtml(state.workflowName || 'Workflow name')}</span>
       </button>`;

  return `
    <div class="initial-hero-stack anim-fade-in">
      <div class="integration-icons-row" role="group" aria-label="Supported Integrations">
        ${integrationItems.map((item) => `
          <button type="button" class="integration-icon-btn ${item.connected ? 'connected' : 'disconnected'}" data-hero-integration="${item.key}" title="${escHtml(item.label)} — ${item.connected ? 'Connected' : 'Not connected'}">
            ${item.icon}
          </button>
        `).join('')}
      </div>

      <div class="greeting-block">
        <h1 class="text-hero">Hi ${escHtml(firstName)}</h1>
        <div class="workflow-name-chip-wrap">${wfChipHtml}</div>
      </div>

      <div id="initial-prompt-slot" style="width:100%;display:flex;justify-content:center;"></div>
    </div>
  `;
}

function renderExecutionMiddle(state) {
  const task = state.activeTask;
  const chatMsgs = state.chatMessages || [];

  // Show chat bubbles if in chat session (or when no agent task exists yet)
  if (!task && chatMsgs.length) {
    return chatMsgs.map((msg) => msg.role === 'user' ? `
      <div class="user-prompt-card anim-fade-in">
        ${msg.folderPath ? `
          <div class="prompt-folder-badge">
            <span class="prompt-folder-badge-icon">${icons.folder}</span>
            <span class="prompt-folder-path">${escHtml(msg.folderPath)}</span>
          </div>
        ` : ''}
        <div class="user-prompt-text">${escHtml(msg.text)}</div>
      </div>
    ` : `
      <article class="glass-panel chat-assistant-card anim-fade-in">
        <div class="chat-assistant-header">
          <strong class="text-panel-title">FlowPack Assistant</strong>
          <span class="chat-model-pill">${escHtml(msg.modelLabel || 'Hybrid Router')}</span>
        </div>
        <div class="chat-assistant-body" style="${msg.error ? 'color:#FCA5A5;' : ''}">${escHtml(msg.text)}</div>
      </article>
    `).join('');
  }

  const folderDisplay = task?.targetPath || lastSubmittedRequest?.folderPath || state.selectedFolder || './sandbox_demo';
  const promptDisplay = task?.instruction || lastSubmittedRequest?.text || '';

  return `
    ${promptDisplay ? `
      <div class="user-prompt-card anim-fade-in">
        <div class="prompt-folder-badge">
          <span class="prompt-folder-badge-icon">${icons.folder}</span>
          <span class="prompt-folder-path">${escHtml(folderDisplay)}</span>
        </div>
        <div class="user-prompt-text">${escHtml(promptDisplay)}</div>
      </div>
    ` : ''}

    ${task ? renderAgenticPlanningCard(task) : `
      <article class="glass-panel planning-card anim-fade-in">
        <div class="planning-card-header">
          <h2 class="text-panel-title">Agentic Planning</h2>
          <span class="status-badge status-badge-planning"><span class="spinner" style="width:10px;height:10px;"></span> Starting</span>
        </div>
        <p class="planning-summary-text">Submitting workflow request to FlowPack backend…</p>
      </article>
    `}
  `;
}

function renderWorkspace(state) {
  const sidebarEl = document.getElementById('sidebar');
  renderSidebar(sidebarEl, state, { activeNav: 'new-chat' });

  const backdropEl = document.getElementById('drawer-backdrop');
  if (backdropEl) {
    backdropEl.classList.toggle('hidden', !state.mobileSidebarOpen && !state.mobileAuditOpen);
  }

  const overflowDropdown = document.getElementById('overflow-dropdown');
  if (overflowDropdown) {
    overflowDropdown.classList.toggle('hidden', !state.overflowMenuOpen);
  }

  const initialView = document.getElementById('workspace-initial');
  const execView = document.getElementById('workspace-execution');
  const mobileAuditBtn = document.getElementById('btn-mobile-audit');

  if (state.workspaceView === 'initial') {
    initialView.classList.remove('hidden');
    execView.classList.add('hidden');
    mobileAuditBtn?.classList.add('hidden');

    // Only re-render initial hero container if not currently editing prompt or workflow name
    if (!initialView.querySelector('#initial-prompt-slot')) {
      initialView.innerHTML = renderInitialHero(state);
    } else {
      const heroImg = initialView.querySelector('.text-hero');
      if (heroImg) heroImg.textContent = `Hi ${getFirstName(state)}`;
    }

    const promptSlot = document.getElementById('initial-prompt-slot');
    renderPromptBar(promptSlot, state, 'initial');
    bindPromptBarEvents(promptSlot, promptHandlers);
  } else {
    initialView.classList.add('hidden');
    execView.classList.remove('hidden');

    const hasAgentTask = Boolean(state.activeTask) || state.isSubmitting && state.promptMode === 'workflow_agent';
    const auditPanel = document.getElementById('audit-log-panel');
    if (auditPanel) {
      auditPanel.classList.toggle('hidden', !hasAgentTask);
      mobileAuditBtn?.classList.toggle('hidden', !hasAgentTask);
      if (hasAgentTask) renderAuditLogPanel(auditPanel, state);
    }

    const streamEl = document.getElementById('execution-stream');
    if (streamEl) {
      streamEl.innerHTML = renderExecutionMiddle(state);
    }

    const dockedSlot = document.getElementById('docked-prompt-slot');
    renderPromptBar(dockedSlot, state, 'docked');
    bindPromptBarEvents(dockedSlot, promptHandlers);
  }
}

const promptHandlers = {
  onPickFolder: () => openFolderPickerModal(),
  onTogglePlusMenu: () => setState((prev) => ({ plusMenuOpen: !prev.plusMenuOpen })),
  onOpenWorkflowsMenu: () => { setState({ plusMenuOpen: false }); openWorkflowsModal({ initialTab: 'installed' }); },
  onOpenIntegrationsMenu: () => { setState({ plusMenuOpen: false }); openIntegrationsModal(); },
  onInput: (value) => { setState({ promptDraft: value, validationError: '' }); },
  onChangeMode: (mode) => { setState({ promptMode: mode, validationError: '', plusMenuOpen: false }); },
  onSubmit: () => { setState({ plusMenuOpen: false }); handleSubmitPrompt(); },
  onStop: () => handleStopExecution()
};

function bindGlobalWorkspaceEvents() {
  const sidebarEl = document.getElementById('sidebar');
  bindSidebarEvents(sidebarEl, {
    onNewChat: () => {
      stopPolling();
      syncTaskIdInUrl(null);
      resetToNewChat();
    },
    onToggleCollapse: () => setState((prev) => ({ sidebarCollapsed: !prev.sidebarCollapsed })),
    onOpenLibrary: () => navigateToLibrary(),
    onOpenN8n: () => openN8nModal(),
    onOpenIntegrations: () => navigateToIntegrations(),
    onOpenWorkflow: (wfId) => navigateToWorkflowDetails(wfId),
    onViewAllWorkflows: () => navigateToMyWorkflows(),
    onToggleHistoryFilter: () => setState((prev) => ({ historyFilterOpen: !prev.historyFilterOpen })),
    onSetHistoryFilter: (filter) => setState({ historyFilter: filter }),
    onOpenHistory: (taskId) => reopenTask(taskId),
    onViewFullHistory: () => openFullHistoryModal(),
    onOpenProfile: () => openProfileModal(),
    onOpenSettings: () => openSettingsModal()
  });

  const auditPanel = document.getElementById('audit-log-panel');
  bindAuditLogEvents(auditPanel, {
    onUndoAll: handleUndoAll,
    onKeep: handleKeepExecution,
    onInspectAudit: () => openFullHistoryModal()
  });

  // Initial Hero clicks (workflow name chip + integration icons)
  const initialView = document.getElementById('workspace-initial');
  initialView.addEventListener('click', (event) => {
    const intBtn = event.target.closest('[data-hero-integration]');
    if (intBtn) {
      const key = intBtn.dataset.heroIntegration;
      if (key === 'n8n') openN8nModal();
      else openIntegrationsModal(key);
      return;
    }

    if (event.target.closest('#btn-workflow-name-chip')) {
      editingWorkflowName = true;
      initialView.innerHTML = renderInitialHero(getState());
      const input = document.getElementById('workflow-name-input');
      input?.focus();
      input?.select();
      const slot = document.getElementById('initial-prompt-slot');
      renderPromptBar(slot, getState(), 'initial');
      bindPromptBarEvents(slot, promptHandlers);
    }
  });

  initialView.addEventListener('keydown', (event) => {
    if (event.target.id === 'workflow-name-input') {
      if (event.key === 'Enter') {
        event.preventDefault();
        const val = event.target.value.trim();
        editingWorkflowName = false;
        setState({ workflowName: val });
        initialView.innerHTML = renderInitialHero(getState());
        const slot = document.getElementById('initial-prompt-slot');
        renderPromptBar(slot, getState(), 'initial');
        bindPromptBarEvents(slot, promptHandlers);
      } else if (event.key === 'Escape') {
        editingWorkflowName = false;
        initialView.innerHTML = renderInitialHero(getState());
        const slot = document.getElementById('initial-prompt-slot');
        renderPromptBar(slot, getState(), 'initial');
        bindPromptBarEvents(slot, promptHandlers);
      }
    }
  });

  initialView.addEventListener('focusout', (event) => {
    if (event.target.id === 'workflow-name-input') {
      const val = event.target.value.trim();
      editingWorkflowName = false;
      setState({ workflowName: val });
      initialView.innerHTML = renderInitialHero(getState());
      const slot = document.getElementById('initial-prompt-slot');
      renderPromptBar(slot, getState(), 'initial');
      bindPromptBarEvents(slot, promptHandlers);
    }
  });

  // Gate actions inside execution stream
  document.getElementById('execution-stream').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-exec-action]');
    if (!btn) return;
    handleExecutionGateAction(btn.dataset.execAction, btn);
  });

  // Topbar & responsive drawer controls
  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => {
    setState((prev) => ({ mobileSidebarOpen: !prev.mobileSidebarOpen, mobileAuditOpen: false }));
  });
  document.getElementById('btn-mobile-audit')?.addEventListener('click', () => {
    setState((prev) => ({ mobileAuditOpen: !prev.mobileAuditOpen, mobileSidebarOpen: false }));
  });
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
    setState({ mobileSidebarOpen: false, mobileAuditOpen: false });
  });

  // Overflow three-dot menu
  document.getElementById('btn-overflow-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setState((prev) => ({ overflowMenuOpen: !prev.overflowMenuOpen }));
  });
  document.getElementById('overflow-dropdown')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-overflow-action]');
    if (!btn) return;
    setState({ overflowMenuOpen: false });
    const act = btn.dataset.overflowAction;
    if (act === 'reset-demo') {
      try {
        const res = await workflowSvc.resetSandboxDemo(false);
        await refreshSharedData();
        showToast(res.message || 'Sandbox demo reset cleanly.', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    } else if (act === 'settings') {
      openSettingsModal();
    } else if (act === 'library') {
      openWorkflowsModal({ initialTab: 'library' });
    } else if (act === 'account') {
      navigateToAccount();
    } else if (act === 'legacy') {
      window.location.assign('/legacy');
    }
  });

  document.addEventListener('click', (event) => {
    const st = getState();
    if (st.overflowMenuOpen && !event.target.closest('.overflow-menu-wrap')) {
      setState({ overflowMenuOpen: false });
    }
    if (st.plusMenuOpen && !event.target.closest('.prompt-bottom-row') && !event.target.closest('.prompt-card-docked')) {
      setState({ plusMenuOpen: false });
    }
  });
}

export async function initNewChatPage() {
  initModalSystem(document.getElementById('modal-root'), {
    onToast: showToast,
    onRefreshData: refreshSharedData,
    onReopenTask: reopenTask
  });

  subscribe(renderWorkspace);
  bindGlobalWorkspaceEvents();

  // Render immediately so shell is responsive while fetching data
  renderWorkspace(getState());

  await Promise.all([refreshSharedData(), loadSessionAndIntegrations()]);

  // Handle Google OAuth redirect query feedback
  const query = getRouteQuery();
  const googleStatus = query.get('google_status');
  if (googleStatus) {
    showToast(googleStatus === 'connected' ? 'Google Drive connected successfully.' : 'Google Drive authorization was not completed.', googleStatus === 'connected' ? 'success' : 'warning');
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('google_status');
    cleanUrl.searchParams.delete('google_error');
    window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search);
    openIntegrationsModal('google-drive');
  }

  // Restore task or preselected workflow from URL
  const taskIdParam = query.get('taskId');
  const workflowIdParam = query.get('workflowId');
  if (taskIdParam) {
    await reopenTask(taskIdParam);
  } else if (workflowIdParam) {
    const wf = getState().workflows.find((w) => w.id === workflowIdParam);
    if (wf) {
      const defaultFolder = (wf.installedMeta?.approvedGrants?.READ || wf.permissions?.READ || [])[0] || '';
      setState({
        selectedWorkflowId: wf.id,
        workflowName: wf.name,
        selectedFolder: defaultFolder,
        promptMode: 'workflow_agent'
      });
    }
  } else {
    // Re-render hero icons with loaded integration status
    const initialView = document.getElementById('workspace-initial');
    if (initialView && getState().workspaceView === 'initial') {
      initialView.innerHTML = renderInitialHero(getState());
      const slot = document.getElementById('initial-prompt-slot');
      renderPromptBar(slot, getState(), 'initial');
      bindPromptBarEvents(slot, promptHandlers);
    }
  }
}
