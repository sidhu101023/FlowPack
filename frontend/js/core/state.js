/**
 * Shared Vanilla JS Reactive State Store for FlowPack Workspace.
 *
 * Supported execution lifecycle states:
 * 1. idle
 * 2. prompt_submitted
 * 3. planning
 * 4. running
 * 5. stopping
 * 6. cancelled
 * 7. completed
 * 8. failed
 */

const ACTIVE_TASK_STATUSES = new Set([
  'pending',
  'planning',
  'running',
  'waiting_approval',
  'paused',
  'awaiting_clarification',
  'awaiting_plan_confirmation',
  'awaiting_action_plan'
]);

const initialState = {
  // Workspace mode & lifecycle
  workspaceView: 'initial', // 'initial' | 'execution'
  promptMode: 'workflow_agent', // 'chat' | 'workflow_agent'
  lifecycleState: 'idle',
  isSubmitting: false,
  isStopping: false,
  isReviewActionBusy: false,

  // Draft inputs (preserved across mode switches)
  selectedFolder: '',
  workflowName: '',
  selectedWorkflowId: null,
  promptDraft: '',

  // Active execution / chat session
  activeTaskId: null,
  activeTask: null,
  chatMessages: [], // { id, role: 'user'|'assistant', text, folderPath, modelLabel, timestamp, error }
  knownAuditIds: new Set(),

  // Loaded backend data
  user: null,
  authenticated: false,
  planner: null,
  workflows: [],
  installedWorkflows: [],
  libraryWorkflows: [],
  availableFolders: [],
  agentHistory: [],
  keptHistory: [],
  legacyRuns: [],
  historyFilter: 'all', // 'all' | 'active' | 'completed' | 'cancelled' | 'kept'
  historyFilterOpen: false,

  // Integration statuses (never faked)
  integrations: {
    google: { checked: false, ready: false, connected: false, email: null, error: null },
    n8n: { checked: false, configured: false, connected: false, baseUrlOrigin: null, workflows: [], selectedWorkflowId: null },
    ai: { checked: false, label: '' }
  },

  // Responsive & UI state
  sidebarCollapsed: false,
  mobileSidebarOpen: false,
  mobileAuditOpen: false,
  overflowMenuOpen: false,
  plusMenuOpen: false,
  validationError: ''
};

let currentState = { ...initialState };
const listeners = new Set();

export function deriveLifecycleState(task, { isSubmitting = false, isStopping = false } = {}) {
  if (isStopping) return 'stopping';
  if (isSubmitting && !task) return 'prompt_submitted';
  if (!task) return 'idle';

  const status = task.organizationExecution?.status || task.status;
  if (task.controlRequested === 'cancel' && status !== 'cancelled') return 'stopping';
  if (status === 'cancelled' || status === 'denied') return 'cancelled';
  if (status === 'failed' || status === 'limit_reached') return 'failed';
  if (status === 'completed') return 'completed';
  if (status === 'pending' || status === 'planning') return 'planning';
  if (ACTIVE_TASK_STATUSES.has(status)) return 'running';
  return 'idle';
}

export function isTaskActive(task) {
  if (!task) return false;
  const orgStatus = task.organizationExecution?.status;
  if (orgStatus === 'running') return true;
  return ACTIVE_TASK_STATUSES.has(task.status);
}

export function getState() {
  return currentState;
}

export function setState(updater) {
  const patch = typeof updater === 'function' ? updater(currentState) : updater;
  if (!patch || typeof patch !== 'object') return currentState;

  const next = { ...currentState, ...patch };
  if ('activeTask' in patch || 'isSubmitting' in patch || 'isStopping' in patch) {
    if (!('lifecycleState' in patch)) {
      next.lifecycleState = deriveLifecycleState(next.activeTask, {
        isSubmitting: next.isSubmitting,
        isStopping: next.isStopping
      });
    }
  }
  currentState = next;
  for (const listener of listeners) {
    try {
      listener(currentState);
    } catch (err) {
      console.error('State listener error:', err);
    }
  }
  return currentState;
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetToNewChat({ clearFolder = false } = {}) {
  setState((prev) => ({
    workspaceView: 'initial',
    lifecycleState: 'idle',
    isSubmitting: false,
    isStopping: false,
    isReviewActionBusy: false,
    activeTaskId: null,
    activeTask: null,
    chatMessages: [],
    knownAuditIds: new Set(),
    promptDraft: '',
    workflowName: '',
    selectedWorkflowId: null,
    selectedFolder: clearFolder ? '' : prev.selectedFolder,
    validationError: '',
    mobileAuditOpen: false
  }));
}
