/**
 * Auth session, system health, N8N, and Google Drive integration service.
 */
import { apiFetch } from './api.js';

export async function getAuthSession() {
  return apiFetch('/api/auth/session');
}

export async function getSystemHealth() {
  return apiFetch('/api/health');
}

export async function getRouterStatus() {
  return apiFetch('/api/router/status');
}

export async function getN8nStatus() {
  return apiFetch('/api/integrations/n8n/status');
}

export async function testN8nConnection() {
  return apiFetch('/api/integrations/n8n/test', { method: 'POST', body: '{}' });
}

export async function listN8nWorkflows() {
  return apiFetch('/api/integrations/n8n/workflows');
}

export async function saveN8nWebhook(workflowId, { webhookPath, method, workflowName }) {
  return apiFetch(`/api/integrations/n8n/workflows/${encodeURIComponent(workflowId)}/webhook`, {
    method: 'PUT',
    body: JSON.stringify({ webhookPath, method, workflowName })
  });
}

export async function removeN8nWebhook(workflowId) {
  return apiFetch(`/api/integrations/n8n/workflows/${encodeURIComponent(workflowId)}/webhook`, {
    method: 'DELETE'
  });
}

export async function triggerN8nWorkflow(workflowId, { confirmed = true, payload = {} }) {
  return apiFetch(`/api/integrations/n8n/workflows/${encodeURIComponent(workflowId)}/trigger`, {
    method: 'POST',
    body: JSON.stringify({ confirmed, payload })
  });
}

export async function ensureIntegrationSession() {
  return apiFetch('/api/integrations/auth/session', {
    method: 'POST',
    body: '{}'
  });
}

export async function getGoogleStatus() {
  await ensureIntegrationSession();
  return apiFetch('/api/integrations/google/status');
}

export async function connectGoogleDrive() {
  await ensureIntegrationSession();
  return apiFetch('/api/integrations/google/connect');
}

export async function disconnectGoogleDrive() {
  await ensureIntegrationSession();
  return apiFetch('/api/integrations/google/connection', { method: 'DELETE' });
}

export async function listGoogleFiles(params = {}) {
  await ensureIntegrationSession();
  const qs = new URLSearchParams();
  if (params.pageSize) qs.set('pageSize', String(params.pageSize));
  if (params.pageToken) qs.set('pageToken', params.pageToken);
  return apiFetch(`/api/integrations/google/files${qs.toString() ? `?${qs.toString()}` : ''}`);
}
