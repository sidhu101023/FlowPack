/**
 * Global Left Sidebar Component
 */
import { escHtml, getFolderBasename, icons } from '../services/api.js';

function getUserDisplay(state) {
  if (state.authenticated && state.user) {
    const fullName = state.user.full_name || state.user.email || 'User';
    const initial = fullName.trim().slice(0, 1).toUpperCase() || 'U';
    return { name: fullName, sub: state.user.email || 'Authenticated', initial };
  }
  return { name: 'Local Agent', sub: 'Sign in for cloud sync', initial: 'L' };
}

function formatHistoryLabel(task) {
  if (task.workflowName && task.targetPath) {
    const base = getFolderBasename(task.targetPath);
    if (base) return `${base} · ${task.workflowName}`;
  }
  const text = String(task.instruction || task.workflowName || 'Workflow session').trim();
  return text.length > 34 ? `${text.slice(0, 34)}…` : text;
}

function filterHistoryTasks(tasks = [], filter = 'all') {
  const seenIds = new Set();
  const unique = [];
  for (const task of tasks) {
    if (!task?.id || seenIds.has(task.id)) continue;
    seenIds.add(task.id);
    unique.push(task);
  }
  return unique.filter((task) => {
    if (filter === 'active') {
      return ['pending', 'planning', 'running', 'waiting_approval', 'paused', 'awaiting_clarification', 'awaiting_plan_confirmation', 'awaiting_action_plan'].includes(task.status);
    }
    if (filter === 'completed') return task.status === 'completed';
    if (filter === 'cancelled') return ['cancelled', 'denied'].includes(task.status);
    if (filter === 'kept') return task.reviewDecision === 'kept';
    return true;
  });
}

export function renderSidebar(container, state, { activeNav = 'new-chat' } = {}) {
  if (!container) return;

  const userInfo = getUserDisplay(state);
  const myWorkflows = (state.installedWorkflows || []).slice(0, 6);
  const filteredHistory = filterHistoryTasks(state.agentHistory || [], state.historyFilter).slice(0, 6);

  container.classList.toggle('collapsed', Boolean(state.sidebarCollapsed));
  container.classList.toggle('mobile-open', Boolean(state.mobileSidebarOpen));

  container.innerHTML = `
    <div class="sidebar-header">
      <button type="button" class="sidebar-brand" data-sidebar-action="logo" title="FlowPack New Chat">
        <span class="sidebar-logo">${icons.flowpackLogo}</span>
        <span class="sidebar-wordmark">FlowPack</span>
      </button>
      <button type="button" class="sidebar-collapse-btn" data-sidebar-action="toggle-collapse" title="${state.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}" aria-label="Toggle sidebar">
        ${icons.panelLeft}
      </button>
    </div>

    <nav class="sidebar-nav" aria-label="Primary Navigation">
      <button type="button" class="sidebar-nav-item ${activeNav === 'new-chat' ? 'active' : ''}" data-sidebar-action="new-chat" title="New chat">
        ${icons.plus}
        <span class="nav-label">New chat</span>
      </button>
      <button type="button" class="sidebar-nav-item ${activeNav === 'library' ? 'active' : ''}" data-sidebar-action="library" title="Library">
        ${icons.library}
        <span class="nav-label">Library</span>
      </button>
      <button type="button" class="sidebar-nav-item ${activeNav === 'n8n' ? 'active' : ''}" data-sidebar-action="n8n" title="N8N">
        ${icons.n8n}
        <span class="nav-label">N8N</span>
      </button>
      <button type="button" class="sidebar-nav-item ${activeNav === 'integrations' ? 'active' : ''}" data-sidebar-action="integrations" title="Connected Integrations">
        ${icons.plug}
        <span class="nav-label">Connected Integrations</span>
      </button>
    </nav>

    <div class="sidebar-scroll sidebar-section-body">
      <div class="sidebar-divider"></div>

      <section class="sidebar-section" aria-label="My Workflows">
        <div class="sidebar-section-header" style="padding: 2px 0;">
          <button type="button" class="sidebar-nav-item ${activeNav === 'my-workflows' ? 'active' : ''}" data-sidebar-action="my-workflows" style="padding: 7px 10px;">
            <span class="sidebar-section-title" style="${activeNav === 'my-workflows' ? 'color:var(--text-primary);font-size:13px;' : ''}">My Workflows</span>
          </button>
        </div>
        <div class="sidebar-list">
          ${myWorkflows.length
            ? myWorkflows.map((wf) => `
              <button type="button" class="sidebar-list-item ${activeNav !== 'library' && activeNav !== 'my-workflows' && state.selectedWorkflowId === wf.id ? 'active' : ''}" data-sidebar-action="open-workflow" data-workflow-id="${escHtml(wf.id)}" title="${escHtml(wf.name)}">
                ${icons.workflow}
                <span class="sidebar-list-text">${escHtml(wf.name)}</span>
              </button>
            `).join('')
            : '<div class="sidebar-empty-hint">No installed workflows yet</div>'}
          <button type="button" class="sidebar-more-btn" data-sidebar-action="view-all-workflows">
            ${icons.moreHorizontal}
            <span>View all workflows</span>
          </button>
        </div>
      </section>

      <div class="sidebar-divider"></div>

      <section class="sidebar-section" aria-label="History">
        <div class="sidebar-section-header">
          <span class="sidebar-section-title">History</span>
          <button type="button" class="sidebar-filter-btn ${state.historyFilterOpen || state.historyFilter !== 'all' ? 'active' : ''}" data-sidebar-action="toggle-history-filter" title="Filter history" aria-label="Filter history">
            ${icons.filter}
          </button>
        </div>
        ${state.historyFilterOpen ? `
          <div class="sidebar-filter-bar">
            ${[['all', 'All'], ['active', 'Active'], ['completed', 'Done'], ['cancelled', 'Stopped'], ['kept', 'Kept']].map(([key, label]) => `
              <button type="button" class="sidebar-filter-chip ${state.historyFilter === key ? 'active' : ''}" data-sidebar-action="set-history-filter" data-filter="${key}">${label}</button>
            `).join('')}
          </div>
        ` : ''}
        <div class="sidebar-list">
          ${filteredHistory.length
            ? filteredHistory.map((task) => `
              <button type="button" class="sidebar-list-item ${state.activeTaskId === task.id ? 'active' : ''}" data-sidebar-action="open-history" data-task-id="${escHtml(task.id)}" title="${escHtml(task.instruction || task.workflowName || task.id)}">
                ${icons.history}
                <span class="sidebar-list-text">${escHtml(formatHistoryLabel(task))}</span>
              </button>
            `).join('')
            : '<div class="sidebar-empty-hint">No matching history entries</div>'}
          <button type="button" class="sidebar-more-btn" data-sidebar-action="view-full-history">
            ${icons.moreHorizontal}
            <span>View full history</span>
          </button>
        </div>
      </section>
    </div>

    <div class="sidebar-footer">
      <button type="button" class="sidebar-user-btn" data-sidebar-action="user-profile" title="${escHtml(userInfo.name)}">
        <span class="sidebar-avatar">${escHtml(userInfo.initial)}</span>
        <span class="sidebar-user-meta">
          <span class="sidebar-user-name">${escHtml(userInfo.name)}</span>
          <span class="sidebar-user-sub">${escHtml(userInfo.sub)}</span>
        </span>
      </button>
      <button type="button" class="sidebar-settings-btn" data-sidebar-action="settings" title="Settings & Sandbox Controls" aria-label="Settings">
        ${icons.settings}
      </button>
    </div>
  `;
}

export function bindSidebarEvents(container, handlers) {
  if (!container || container.dataset.bound === 'true') return;
  container.dataset.bound = 'true';

  container.addEventListener('click', (event) => {
    const target = event.target.closest('[data-sidebar-action]');
    if (!target) return;
    const action = target.dataset.sidebarAction;

    switch (action) {
      case 'logo':
      case 'new-chat':
        handlers.onNewChat?.();
        break;
      case 'toggle-collapse':
        handlers.onToggleCollapse?.();
        break;
      case 'library':
        handlers.onOpenLibrary?.();
        break;
      case 'n8n':
        handlers.onOpenN8n?.();
        break;
      case 'integrations':
        handlers.onOpenIntegrations?.();
        break;
      case 'open-workflow':
        handlers.onOpenWorkflow?.(target.dataset.workflowId);
        break;
      case 'my-workflows':
      case 'view-all-workflows':
        handlers.onViewAllWorkflows?.();
        break;
      case 'toggle-history-filter':
        handlers.onToggleHistoryFilter?.();
        break;
      case 'set-history-filter':
        handlers.onSetHistoryFilter?.(target.dataset.filter);
        break;
      case 'open-history':
        handlers.onOpenHistory?.(target.dataset.taskId);
        break;
      case 'view-full-history':
        handlers.onViewFullHistory?.();
        break;
      case 'user-profile':
        handlers.onOpenProfile?.();
        break;
      case 'settings':
        handlers.onOpenSettings?.();
        break;
      default:
        break;
    }
  });
}
