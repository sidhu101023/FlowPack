/**
 * Workflow Library Page Controller
 */
import { getState, setState, subscribe } from '../core/state.js';
import {
  navigateToIntegrations,
  navigateToLibrary,
  navigateToMyWorkflows,
  navigateToNewChat,
  navigateToWorkflowDetails
} from '../core/router.js';
import * as workflowSvc from '../services/workflow-service.js';
import * as executionSvc from '../services/execution-service.js';
import * as integrationSvc from '../services/integration-service.js';
import { bindSidebarEvents, renderSidebar } from '../components/sidebar.js';
import {
  deriveSupportedCategories,
  filterWorkflowsList,
  renderCatalogEmptyState,
  renderCatalogLoadingState,
  renderWorkflowCard,
  renderWorkflowCategoryFilters,
  renderWorkflowDetailsPanel,
  renderWorkflowSearch
} from '../components/workflow-catalog.js';
import {
  initModalSystem,
  openFullHistoryModal,
  openIntegrationsModal,
  openN8nModal,
  openPermissionDialog,
  openProfileModal,
  openSettingsModal,
  openWorkflowDocumentationModal
} from '../components/modal.js';

let searchQuery = '';
let activeCategory = 'All';
let selectedWorkflowId = null;
let loading = true;
let loadError = '';
let busyWorkflowId = null;
let mobileDetailsOpen = false;

function showToast(message, kind = 'info') {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;
  const el = document.createElement('div');
  el.className = `toast ${kind !== 'info' ? `toast-${kind}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function refreshData() {
  loading = true;
  loadError = '';
  renderPage(getState());
  try {
    const [wfRes, agentRes, authRes] = await Promise.all([
      workflowSvc.fetchWorkflows(),
      executionSvc.listAgentTasks().catch(() => ({ tasks: [] })),
      integrationSvc.getAuthSession().catch(() => ({ authenticated: false, user: null }))
    ]);
    const workflows = wfRes.workflows || [];
    if (!selectedWorkflowId || !workflows.some((w) => w.id === selectedWorkflowId)) {
      const firstUninstalled = workflows.find((w) => !w.isInstalled) || workflows[0];
      selectedWorkflowId = firstUninstalled?.id || null;
    }
    loading = false;
    setState({
      workflows,
      installedWorkflows: wfRes.installedWorkflows || [],
      libraryWorkflows: wfRes.libraryWorkflows || [],
      agentHistory: agentRes.tasks || [],
      authenticated: Boolean(authRes?.authenticated && authRes?.user),
      user: authRes?.user || null
    });
  } catch (err) {
    loading = false;
    loadError = err.message || 'Unable to load workflows.';
    renderPage(getState());
  }
}

function renderPage(state) {
  const sidebarEl = document.getElementById('sidebar');
  renderSidebar(sidebarEl, state, { activeNav: 'library' });

  const backdrop = document.getElementById('drawer-backdrop');
  backdrop?.classList.toggle('hidden', !state.mobileSidebarOpen && !mobileDetailsOpen);

  const catalogList = state.workflows || [];
  const categories = deriveSupportedCategories(catalogList);
  if (!categories.includes(activeCategory)) activeCategory = 'All';

  const filtered = filterWorkflowsList(catalogList, { search: searchQuery, category: activeCategory });
  if (filtered.length && !filtered.some((w) => w.id === selectedWorkflowId)) {
    selectedWorkflowId = filtered[0].id;
  }
  const selectedWf = catalogList.find((w) => w.id === selectedWorkflowId) || filtered[0] || null;

  const searchSlot = document.getElementById('library-search-slot');
  if (searchSlot) {
    const activeInput = searchSlot.querySelector('#catalog-search-input');
    if (activeInput && document.activeElement === activeInput) {
      // Preserve focus while typing; update clear button only
      const clearBtn = searchSlot.querySelector('.catalog-search-clear');
      if (searchQuery && !clearBtn) {
        searchSlot.querySelector('.catalog-search-wrap')?.insertAdjacentHTML(
          'beforeend',
          `<button type="button" class="catalog-search-clear" data-catalog-action="clear-search" title="Clear search" aria-label="Clear search">×</button>`
        );
      } else if (!searchQuery && clearBtn) {
        clearBtn.remove();
      }
    } else {
      searchSlot.innerHTML = renderWorkflowSearch(searchQuery);
    }
  }

  const filtersSlot = document.getElementById('library-filters-slot');
  if (filtersSlot) {
    filtersSlot.innerHTML = renderWorkflowCategoryFilters(categories, activeCategory);
  }

  const gridEl = document.getElementById('library-grid');
  if (gridEl) {
    if (loading) {
      gridEl.innerHTML = renderCatalogLoadingState();
    } else if (loadError) {
      gridEl.innerHTML = `
        <div class="glass-panel catalog-empty-state">
          <strong style="color:#FCA5A5;">Failed to load Workflow Library</strong>
          <p class="text-secondary">${loadError}</p>
          <button type="button" class="btn btn-outline btn-sm" id="btn-retry-load">Retry</button>
        </div>
      `;
    } else if (!filtered.length) {
      gridEl.innerHTML = renderCatalogEmptyState({
        mode: 'library',
        hasFilter: Boolean(searchQuery.trim() || activeCategory !== 'All')
      });
    } else {
      gridEl.innerHTML = filtered.map((wf) => renderWorkflowCard(wf, {
        mode: 'library',
        selected: selectedWf?.id === wf.id,
        busyId: busyWorkflowId
      })).join('');
    }
  }

  const detailsPanel = document.getElementById('library-details-panel');
  if (detailsPanel) {
    detailsPanel.classList.toggle('mobile-open', mobileDetailsOpen);
    detailsPanel.innerHTML = renderWorkflowDetailsPanel(selectedWf, {
      mode: 'library',
      busyId: busyWorkflowId
    });
  }
}

function handleInstallRequest(workflowId) {
  const wf = getState().workflows.find((w) => w.id === workflowId);
  if (!wf || busyWorkflowId === wf.id) return;
  if (wf.isInstalled) {
    navigateToMyWorkflows();
    return;
  }

  openPermissionDialog(wf, {
    mode: 'install',
    onCompleted: () => {
      selectedWorkflowId = wf.id;
      renderPage(getState());
    }
  });
}

function bindEvents() {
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

  const centerCol = document.getElementById('library-center-col');
  centerCol.addEventListener('input', (event) => {
    if (event.target.id === 'catalog-search-input') {
      searchQuery = event.target.value;
      renderPage(getState());
    }
  });

  centerCol.addEventListener('click', (event) => {
    if (event.target.id === 'btn-retry-load') {
      refreshData();
      return;
    }

    const actionBtn = event.target.closest('[data-catalog-action]');
    if (actionBtn) {
      event.stopPropagation();
      const action = actionBtn.dataset.catalogAction;
      if (action === 'clear-search') {
        searchQuery = '';
        renderPage(getState());
      } else if (action === 'reset-filters') {
        searchQuery = '';
        activeCategory = 'All';
        renderPage(getState());
      } else if (action === 'set-category') {
        activeCategory = actionBtn.dataset.category || 'All';
        renderPage(getState());
      } else if (action === 'install') {
        selectedWorkflowId = actionBtn.dataset.workflowId;
        renderPage(getState());
        handleInstallRequest(actionBtn.dataset.workflowId);
      } else if (action === 'open-installed') {
        navigateToMyWorkflows();
      }
      return;
    }

    const card = event.target.closest('[data-catalog-card]');
    if (card) {
      selectedWorkflowId = card.dataset.catalogCard;
      mobileDetailsOpen = window.innerWidth <= 980;
      renderPage(getState());
    }
  });

  centerCol.addEventListener('keydown', (event) => {
    const card = event.target.closest('[data-catalog-card]');
    if (card && (event.key === 'Enter' || event.key === ' ')) {
      if (event.target.closest('button')) return;
      event.preventDefault();
      selectedWorkflowId = card.dataset.catalogCard;
      mobileDetailsOpen = window.innerWidth <= 980;
      renderPage(getState());
    }
  });

  const detailsPanel = document.getElementById('library-details-panel');
  detailsPanel.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-details-action]');
    if (!btn) return;
    const action = btn.dataset.detailsAction;
    const wf = getState().workflows.find((w) => w.id === btn.dataset.workflowId);
    if (!wf) return;

    if (action === 'install') handleInstallRequest(wf.id);
    else if (action === 'open-installed') navigateToMyWorkflows();
    else if (action === 'docs') openWorkflowDocumentationModal(wf);
  });

  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => {
    mobileDetailsOpen = false;
    setState((prev) => ({ mobileSidebarOpen: !prev.mobileSidebarOpen }));
  });
  document.getElementById('btn-mobile-details')?.addEventListener('click', () => {
    mobileDetailsOpen = !mobileDetailsOpen;
    setState({ mobileSidebarOpen: false });
  });
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
    mobileDetailsOpen = false;
    setState({ mobileSidebarOpen: false });
  });
}

export async function initLibraryPage() {
  initModalSystem(document.getElementById('modal-root'), {
    onToast: showToast,
    onRefreshData: refreshData,
    onReopenTask: (taskId) => navigateToNewChat({ taskId })
  });
  subscribe(renderPage);
  bindEvents();
  await refreshData();
}
