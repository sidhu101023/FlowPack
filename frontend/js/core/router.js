/**
 * Lightweight client-side route & URL query manager.
 */

export function getRouteQuery() {
  return new URLSearchParams(window.location.search);
}

export function syncTaskIdInUrl(taskId) {
  const url = new URL(window.location.href);
  if (taskId) {
    url.searchParams.set('taskId', taskId);
    url.searchParams.delete('workflowId');
  } else {
    url.searchParams.delete('taskId');
  }
  window.history.replaceState({}, '', `${url.pathname}${url.search}`);
}

export function navigateToNewChat(params = {}) {
  const url = new URL('/', window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  window.location.assign(url.pathname + url.search);
}

export function navigateToLibrary() {
  window.location.assign('/library');
}

export function navigateToMyWorkflows() {
  window.location.assign('/my-workflows');
}

export function navigateToIntegrations() {
  window.location.assign('/connected-integrations');
}

export function navigateToWorkflowDetails(workflowId) {
  if (!workflowId) return;
  window.location.assign(`/workflow-details?id=${encodeURIComponent(workflowId)}`);
}

export function navigateToAccount() {
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.assign(`/account?next=${encodeURIComponent(next)}`);
}
