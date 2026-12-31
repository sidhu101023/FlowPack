/**
 * FlowPack Frontend Entrypoint
 */
import { initNewChatPage } from '../pages/new-chat.js';
import { initWorkflowDetailsPage } from '../pages/workflow-details.js';
import { initLibraryPage } from '../pages/library.js';
import { initMyWorkflowsPage } from '../pages/my-workflows.js';
import { initConnectedIntegrationsPage } from '../pages/connected-integrations.js';

document.addEventListener('DOMContentLoaded', () => {
  const page = document.body?.dataset?.page || 'new-chat';
  if (page === 'workflow-details') {
    initWorkflowDetailsPage().catch((err) => console.error('Workflow details init error:', err));
  } else if (page === 'library') {
    initLibraryPage().catch((err) => console.error('Library init error:', err));
  } else if (page === 'my-workflows') {
    initMyWorkflowsPage().catch((err) => console.error('My workflows init error:', err));
  } else if (page === 'connected-integrations') {
    initConnectedIntegrationsPage().catch((err) => console.error('Connected integrations init error:', err));
  } else {
    initNewChatPage().catch((err) => console.error('New chat init error:', err));
  }
});
