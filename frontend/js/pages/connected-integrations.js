/**
 * Connected Integrations Page Controller
 */
import { brandIcons, escHtml, icons } from '../services/api.js';
import { getState, setState, subscribe } from '../core/state.js';
import {
  navigateToAccount,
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
  initModalSystem,
  openFullHistoryModal,
  openGoogleDriveManageModal,
  openIntegrationUnavailableModal,
  openN8nModal,
  openProfileModal,
  openSettingsModal
} from '../components/modal.js';

const OAUTH_ERROR_MESSAGES = {
  access_denied: 'Google authorization was cancelled or denied.',
  invalid_request: 'Invalid Google OAuth callback request.',
  invalid_state: 'OAuth state verification failed. Please try connecting again.',
  state_expired: 'OAuth session expired. Please start Google connection again.',
  state_replayed: 'OAuth state was already used. Please start a fresh connection.',
  state_mismatch: 'OAuth state did not match the authenticated user.',
  pkce_missing: 'OAuth PKCE verification failed. Please try again.',
  token_exchange_failed: 'Failed to exchange Google authorization code.',
  userinfo_failed: 'Connected to Google, but failed to retrieve account identity.',
  integration_disabled: 'Google Drive integration is currently disabled or unconfigured on the server.',
  server_error: 'An unexpected error occurred during Google authorization.'
};

// Exact two-column visual ordering matching reference screenshot:
// Left column: Google Drive, Gmail, GitHub, Slack
// Right column: Notion, Discord, Dropbox, Microsoft OneDrive
const INTEGRATIONS_CATALOG = [
  {
    id: 'google-drive',
    name: 'Google Drive',
    description: 'Cloud storage & file sync',
    category: 'storage',
    keywords: 'google drive cloud storage file sync oauth documents backup',
    logo: brandIcons.googleDrive,
    backendSupported: true
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Notes, docs & workspace sync',
    category: 'productivity',
    keywords: 'notion notes docs workspace knowledge base wiki',
    logo: brandIcons.notion,
    backendSupported: false,
    unavailableReason: 'Notion OAuth and API sync are not yet implemented in the FlowPack backend.'
  },
  {
    id: 'gmail',
    name: 'Gmail',
    description: 'Email notifications & triggers',
    category: 'email',
    keywords: 'google gmail email notifications triggers mail inbox',
    logo: brandIcons.gmail,
    backendSupported: false,
    unavailableReason: 'Gmail OAuth scopes and email routes are not enabled in the FlowPack backend (Google OAuth currently configures Google Drive read-only & userinfo.email scopes only).'
  },
  {
    id: 'discord',
    name: 'Discord',
    description: 'Webhook notifications & bot alerts',
    category: 'messaging',
    keywords: 'discord webhook notifications bot alerts chat server',
    logo: brandIcons.discord,
    backendSupported: false,
    unavailableReason: 'Discord OAuth and bot alert connectors are not implemented in the FlowPack backend.'
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Repository & code automations',
    category: 'developer',
    keywords: 'github repository git code automations pull requests issues',
    logo: brandIcons.github,
    backendSupported: false,
    unavailableReason: 'GitHub OAuth and repository API connectors are not implemented in the FlowPack backend.'
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    description: 'Cloud file transfer & backups',
    category: 'storage',
    keywords: 'dropbox cloud storage file transfer backups sync',
    logo: brandIcons.dropbox,
    backendSupported: false,
    unavailableReason: 'Dropbox OAuth and file transfer connectors are not implemented in the FlowPack backend.'
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Team alerts & chat commands',
    category: 'messaging',
    keywords: 'slack team alerts chat commands workspace messaging',
    logo: brandIcons.slack,
    backendSupported: false,
    unavailableReason: 'Slack OAuth and slash-command connectors are not implemented in the FlowPack backend.'
  },
  {
    id: 'onedrive',
    name: 'Microsoft OneDrive',
    description: 'Enterprise file storage & access',
    category: 'storage',
    keywords: 'microsoft onedrive enterprise cloud file storage access',
    logo: brandIcons.onedrive,
    backendSupported: false,
    unavailableReason: 'Microsoft identity / OneDrive Graph API connectors are not implemented in the FlowPack backend.'
  }
];

let searchQuery = '';
let googleStatus = {
  checked: false,
  connecting: false,
  failed: false,
  error: '',
  config: null,
  connection: null
};

function showToast(message, kind = 'info') {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;
  const el = document.createElement('div');
  el.className = `toast ${kind !== 'info' ? `toast-${kind}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function loadGoogleIntegrationStatus({ silent = true } = {}) {
  try {
    const res = await integrationSvc.getGoogleStatus();
    googleStatus = {
      ...googleStatus,
      checked: true,
      connecting: false,
      failed: false,
      error: '',
      config: res.config || null,
      connection: res.connection || null
    };
  } catch (err) {
    googleStatus = {
      ...googleStatus,
      checked: true,
      connecting: false,
      failed: err.statusCode && err.statusCode >= 500,
      error: err.message || 'Unable to check Google Drive status.',
      config: null,
      connection: null
    };
    if (!silent) showToast(googleStatus.error, 'error');
  }
  renderPage(getState());
}

async function loadSharedSidebarData() {
  const [wfRes, agentRes, authRes] = await Promise.all([
    workflowSvc.fetchWorkflows().catch(() => ({ workflows: [], installedWorkflows: [], libraryWorkflows: [] })),
    executionSvc.listAgentTasks().catch(() => ({ tasks: [] })),
    integrationSvc.getAuthSession().catch(() => ({ authenticated: false, user: null }))
  ]);

  const authenticated = Boolean(authRes?.authenticated && authRes?.user);
  setState({
    workflows: wfRes.workflows || [],
    installedWorkflows: wfRes.installedWorkflows || [],
    libraryWorkflows: wfRes.libraryWorkflows || [],
    agentHistory: agentRes.tasks || [],
    authenticated,
    user: authRes?.user || null
  });

  // Check Google status cleanly if authenticated (or after OAuth redirect)
  const params = new URLSearchParams(window.location.search);
  if (authenticated || params.has('google_status')) {
    await loadGoogleIntegrationStatus({ silent: true });
  }
}

function getGoogleButtonConfig() {
  if (googleStatus.connecting) {
    return { cls: '', label: 'Connecting...', disabled: true, isConnecting: true, action: 'connect' };
  }
  const conn = googleStatus.connection;
  if (conn?.status === 'connected') {
    return { cls: 'is-connected', label: 'Connected', disabled: false, isConnected: true, action: 'manage' };
  }
  if (conn?.status === 'revoked' || conn?.status === 'expired') {
    return { cls: 'is-warning', label: 'Reconnect', disabled: false, action: 'connect' };
  }
  if (googleStatus.failed || conn?.status === 'error') {
    return { cls: 'is-error', label: 'Retry', disabled: false, action: 'connect' };
  }
  return { cls: '', label: '+ Connect', disabled: false, action: 'connect' };
}

function renderCardButton(item) {
  if (item.id === 'google-drive') {
    const cfg = getGoogleButtonConfig();
    if (cfg.isConnecting) {
      return `
        <button type="button" class="integration-connect-btn" disabled aria-busy="true">
          <span class="spinner" style="width:12px;height:12px;"></span>
          <span>Connecting...</span>
        </button>
      `;
    }
    if (cfg.isConnected) {
      return `
        <button type="button" class="integration-connect-btn is-connected" data-integration-action="manage" data-integration-id="${escHtml(item.id)}" title="Connected (${escHtml(googleStatus.connection?.google_email || 'Google account')}) — Click to manage">
          <span class="integration-connected-dot" aria-hidden="true"></span>
          <span>Connected</span>
        </button>
      `;
    }
    return `
      <button type="button" class="integration-connect-btn ${cfg.cls}" data-integration-action="${cfg.action}" data-integration-id="${escHtml(item.id)}" title="${escHtml(googleStatus.error || 'Connect Google Drive via OAuth 2.0')}">
        <span>${escHtml(cfg.label)}</span>
      </button>
    `;
  }

  return `
    <button type="button" class="integration-connect-btn" data-integration-action="unavailable" data-integration-id="${escHtml(item.id)}" title="${escHtml(item.name)} — not configured in backend">
      <span>+ Connect</span>
    </button>
  `;
}

function filterIntegrations(query) {
  const q = query.trim().toLowerCase();
  if (!q) return INTEGRATIONS_CATALOG;
  return INTEGRATIONS_CATALOG.filter((item) =>
    `${item.name} ${item.description} ${item.category} ${item.keywords}`.toLowerCase().includes(q)
  );
}

function renderSearchBar() {
  return `
    <div class="integrations-search-wrap">
      <span class="integrations-search-icon" aria-hidden="true">${icons.search}</span>
      <input
        type="search"
        class="integrations-search-input"
        id="integrations-search-input"
        value="${escHtml(searchQuery)}"
        placeholder="Search integrations..."
        aria-label="Search integrations"
        autocomplete="off"
      />
      ${searchQuery ? `
        <button type="button" class="integrations-search-clear" data-search-clear aria-label="Clear search" title="Clear search">
          ${icons.close}
        </button>
      ` : ''}
    </div>
  `;
}

function renderPage(state) {
  const sidebarEl = document.getElementById('sidebar');
  renderSidebar(sidebarEl, state, { activeNav: 'integrations' });

  const backdrop = document.getElementById('drawer-backdrop');
  backdrop?.classList.toggle('hidden', !state.mobileSidebarOpen);

  const searchSlot = document.getElementById('integrations-search-slot');
  if (searchSlot) {
    const activeInput = searchSlot.querySelector('#integrations-search-input');
    if (activeInput && document.activeElement === activeInput) {
      const clearBtn = searchSlot.querySelector('[data-search-clear]');
      if (searchQuery && !clearBtn) {
        searchSlot.querySelector('.integrations-search-wrap')?.insertAdjacentHTML(
          'beforeend',
          `<button type="button" class="integrations-search-clear" data-search-clear aria-label="Clear search" title="Clear search">${icons.close}</button>`
        );
      } else if (!searchQuery && clearBtn) {
        clearBtn.remove();
      }
    } else {
      searchSlot.innerHTML = renderSearchBar();
    }
  }

  const gridEl = document.getElementById('integrations-grid');
  if (!gridEl) return;

  const visible = filterIntegrations(searchQuery);
  if (!visible.length) {
    gridEl.innerHTML = `
      <div class="glass-panel integrations-empty">
        <strong style="font-size:15px;">No integrations match "${escHtml(searchQuery)}"</strong>
        <p class="text-secondary">Try searching for Google, storage, email, GitHub, or Slack.</p>
        <button type="button" class="btn btn-outline btn-sm" id="btn-clear-integrations-search">Clear search</button>
      </div>
    `;
    return;
  }

  gridEl.innerHTML = visible.map((item) => `
    <article class="integration-card" data-integration-card="${escHtml(item.id)}">
      <div class="integration-card-left">
        <span class="integration-logo-box" aria-hidden="true">${item.logo}</span>
        <div class="integration-meta">
          <h2 class="integration-name">${escHtml(item.name)}</h2>
          <p class="integration-desc">${escHtml(item.description)}</p>
        </div>
      </div>
      <div class="integration-card-actions">
        ${renderCardButton(item)}
      </div>
    </article>
  `).join('');
}

async function handleGoogleConnect() {
  if (googleStatus.connecting) return;

  // 1. Check current backend status first so already-connected accounts open Manage instead of restarting OAuth
  googleStatus = { ...googleStatus, connecting: true, failed: false, error: '' };
  renderPage(getState());

  try {
    const statusRes = await integrationSvc.getGoogleStatus();
    if (statusRes.connection?.status === 'connected') {
      googleStatus = {
        ...googleStatus,
        checked: true,
        connecting: false,
        config: statusRes.config || null,
        connection: statusRes.connection
      };
      renderPage(getState());
      await openGoogleDriveManageModal({
        config: googleStatus.config,
        connection: googleStatus.connection,
        onChanged: () => loadGoogleIntegrationStatus({ silent: true })
      });
      return;
    }

    // 2. Initiate real OAuth PKCE + state authorization on backend
    const authRes = await integrationSvc.connectGoogleDrive();
    if (authRes.authorizationUrl) {
      window.location.assign(authRes.authorizationUrl);
      return;
    }
    throw new Error('Backend did not return a Google authorization URL.');
  } catch (err) {
    googleStatus = {
      ...googleStatus,
      checked: true,
      connecting: false,
      failed: true,
      error: err.message || 'Unable to connect Google Drive.'
    };
    renderPage(getState());
    if (err.statusCode === 401 || err.code === 'ANONYMOUS_AUTH_UNAVAILABLE' || err.code === 'ACCOUNT_REQUIRED') {
      showToast('Sign in to your FlowPack account before connecting Google Drive.', 'warning');
      setTimeout(() => navigateToAccount(), 1100);
    } else {
      showToast(googleStatus.error, 'error');
    }
  }
}

function applyOAuthRedirectNotice() {
  const params = new URLSearchParams(window.location.search);
  const status = params.get('google_status');
  const errCode = params.get('google_error');
  if (!status) return;

  params.delete('google_status');
  params.delete('google_error');
  const remaining = params.toString();
  window.history.replaceState({}, '', `${window.location.pathname}${remaining ? `?${remaining}` : ''}`);

  if (status === 'connected') {
    showToast('Google Drive connected successfully.', 'success');
  } else {
    showToast(OAUTH_ERROR_MESSAGES[errCode] || OAUTH_ERROR_MESSAGES.server_error, 'error');
  }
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

  const container = document.getElementById('integrations-container');
  container.addEventListener('input', (event) => {
    if (event.target.id === 'integrations-search-input') {
      searchQuery = event.target.value;
      renderPage(getState());
    }
  });

  container.addEventListener('click', async (event) => {
    if (event.target.closest('[data-search-clear]') || event.target.id === 'btn-clear-integrations-search') {
      searchQuery = '';
      renderPage(getState());
      document.getElementById('integrations-search-input')?.focus();
      return;
    }

    const btn = event.target.closest('[data-integration-action]');
    if (!btn) return;
    const action = btn.dataset.integrationAction;
    const id = btn.dataset.integrationId;
    const item = INTEGRATIONS_CATALOG.find((entry) => entry.id === id);
    if (!item) return;

    if (id === 'google-drive') {
      if (action === 'manage') {
        await openGoogleDriveManageModal({
          config: googleStatus.config,
          connection: googleStatus.connection,
          onChanged: () => loadGoogleIntegrationStatus({ silent: true })
        });
      } else {
        await handleGoogleConnect();
      }
      return;
    }

    openIntegrationUnavailableModal(item);
  });

  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => {
    setState((prev) => ({ mobileSidebarOpen: !prev.mobileSidebarOpen }));
  });
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
    setState({ mobileSidebarOpen: false });
  });
}

export async function initConnectedIntegrationsPage() {
  initModalSystem(document.getElementById('modal-root'), {
    onToast: showToast,
    onRefreshData: loadSharedSidebarData,
    onReopenTask: (taskId) => navigateToNewChat({ taskId })
  });

  subscribe(renderPage);
  bindEvents();
  renderPage(getState());

  applyOAuthRedirectNotice();
  await loadSharedSidebarData();
}
