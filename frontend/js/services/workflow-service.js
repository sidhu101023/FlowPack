/**
 * Workflow & sandbox directory service.
 */
import { apiFetch, downloadBlob, normalizeFolderPath } from './api.js';

export function isFolderWithinGrant(folder, grant) {
  const f = normalizeFolderPath(folder).toLowerCase();
  const g = normalizeFolderPath(grant).toLowerCase();
  return Boolean(f && g && (f === g || f.startsWith(`${g}/`)));
}

export function findMatchingInstalledWorkflow(folderPath, installedWorkflows = []) {
  if (!folderPath) return null;
  for (const wf of installedWorkflows) {
    const grants = wf.installedMeta?.approvedGrants?.READ || wf.permissions?.READ || [];
    if (grants.some((grant) => isFolderWithinGrant(folderPath, grant))) {
      return wf;
    }
  }
  return null;
}

export async function fetchWorkflows() {
  return apiFetch('/api/workflows');
}

export async function fetchSandboxDirectories() {
  return apiFetch('/api/sandbox/directories');
}

export async function fetchSandboxFiles() {
  return apiFetch('/api/sandbox/files');
}

export async function installWorkflow(workflowId, approvedGrants) {
  return apiFetch(`/api/workflows/${encodeURIComponent(workflowId)}/install`, {
    method: 'POST',
    body: JSON.stringify({ approvedGrants })
  });
}

export async function updateWorkflowPermissions(workflowId, approvedGrants) {
  return apiFetch(`/api/workflows/${encodeURIComponent(workflowId)}/permissions`, {
    method: 'PUT',
    body: JSON.stringify({ approvedGrants })
  });
}

export async function previewWorkflowImport(fileName, packageBase64) {
  return apiFetch('/api/workflows/import/preview', {
    method: 'POST',
    body: JSON.stringify({ fileName, packageBase64 })
  });
}

export async function confirmWorkflowImport(previewId, approvedGrants, replaceExisting = false) {
  return apiFetch('/api/workflows/import/confirm', {
    method: 'POST',
    body: JSON.stringify({ previewId, approvedGrants, replaceExisting })
  });
}

export async function exportWorkflowPackage(workflowId) {
  return downloadBlob(`/api/workflows/${encodeURIComponent(workflowId)}/export`, `${workflowId}.flowpack`);
}

export async function resetSandboxDemo(resetAllData = false) {
  return apiFetch('/api/demo/reset', {
    method: 'POST',
    body: JSON.stringify({ clearSnapshots: true, resetAllData })
  });
}
