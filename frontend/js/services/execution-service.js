/**
 * Execution lifecycle, agent task, audit history, and Chat AI service.
 */
import { apiFetch } from './api.js';

export async function listAgentTasks() {
  return apiFetch('/api/agent');
}

export async function listKeptHistory() {
  return apiFetch('/api/history');
}

export async function listLegacyRuns(query = {}) {
  const params = new URLSearchParams();
  if (query.search) params.set('search', query.search);
  if (query.workflowId && query.workflowId !== 'all') params.set('workflowId', query.workflowId);
  if (query.status && query.status !== 'all') params.set('status', query.status);
  const qs = params.toString();
  return apiFetch(`/api/runs${qs ? `?${qs}` : ''}`);
}

export async function getExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}`);
}

export async function startWorkflowExecution({ workflowId, targetPath, taskDescription }) {
  return apiFetch(`/api/workflows/${encodeURIComponent(workflowId)}/agent-run`, {
    method: 'POST',
    body: JSON.stringify({ targetPath, taskDescription })
  });
}

export async function startStandaloneAgent({ instruction, readPaths, writePaths }) {
  return apiFetch('/api/agent/start', {
    method: 'POST',
    body: JSON.stringify({ instruction, readPaths, writePaths })
  });
}

export async function confirmContext(taskId, rejectedMappings = []) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/confirm-context`, {
    method: 'POST',
    body: JSON.stringify({ rejectedMappings })
  });
}

export async function rescanContext(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/rescan-context`, {
    method: 'POST',
    body: '{}'
  });
}

export async function rejectContext(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/reject-context`, {
    method: 'POST',
    body: '{}'
  });
}

export async function answerClarification(taskId, answer) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/clarify`, {
    method: 'POST',
    body: JSON.stringify({ answer })
  });
}

export async function confirmActionPlan(taskId, approved) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/confirm-plan`, {
    method: 'POST',
    body: JSON.stringify({ approved })
  });
}

export async function approvePendingTool(taskId) {
  return apiFetch(`/api/agent/${encodeURIComponent(taskId)}/approve`, {
    method: 'POST',
    body: '{}'
  });
}

export async function denyPendingTool(taskId) {
  return apiFetch(`/api/agent/${encodeURIComponent(taskId)}/deny`, {
    method: 'POST',
    body: '{}'
  });
}

export async function generateOrganizationPlan(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/organization-plan`, {
    method: 'POST',
    body: '{}'
  });
}

export async function approveOrganizationPlan(taskId, { approved, expectedPlanId, expectedPlanFingerprint }) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/organization-plan/approve`, {
    method: 'POST',
    body: JSON.stringify({ approved, expectedPlanId, expectedPlanFingerprint })
  });
}

export async function executeOrganizationPlan(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/execute-plan`, {
    method: 'POST',
    body: JSON.stringify({ background: true })
  });
}

export async function cancelOrganizationExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/execute-plan/cancel`, {
    method: 'POST',
    body: '{}'
  });
}

export async function recoverOrganizationExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/execute-plan/recover`, {
    method: 'POST',
    body: '{}'
  });
}

export async function keepOrganizationExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/execute-plan/keep`, {
    method: 'POST',
    body: '{}'
  });
}

export async function undoOrganizationExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/execute-plan/undo`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true })
  });
}

export async function cancelExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    body: '{}'
  });
}

export async function resumeExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/resume`, {
    method: 'POST',
    body: '{}'
  });
}

export async function retryExecution(taskId) {
  return apiFetch(`/api/executions/${encodeURIComponent(taskId)}/retry`, {
    method: 'POST',
    body: '{}'
  });
}

export async function undoAgentTask(taskId) {
  return apiFetch(`/api/agent/${encodeURIComponent(taskId)}/undo`, {
    method: 'POST',
    body: '{}'
  });
}

export async function keepAgentTask(taskId) {
  return apiFetch(`/api/agent/${encodeURIComponent(taskId)}/keep`, {
    method: 'POST',
    body: '{}'
  });
}

export async function openOutputFolder(taskId, targetPath) {
  return apiFetch(`/api/agent/${encodeURIComponent(taskId)}/open-output`, {
    method: 'POST',
    body: JSON.stringify({ path: targetPath })
  });
}

export async function sendChatPrompt(prompt) {
  return apiFetch('/api/ai/prompt', {
    method: 'POST',
    body: JSON.stringify({ prompt })
  });
}
