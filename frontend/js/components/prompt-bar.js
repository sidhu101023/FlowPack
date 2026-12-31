/**
 * Prompt Bar Component (supports Initial Centered & Bottom Docked variants)
 */
import { escHtml, getFolderBasename, icons } from '../services/api.js';
import { isTaskActive } from '../core/state.js';

function renderModeSelector(promptMode) {
  return `
    <div class="mode-selector-pill" role="tablist" aria-label="Execution mode">
      <button type="button" role="tab" aria-selected="${promptMode === 'chat'}" class="mode-option-btn ${promptMode === 'chat' ? 'active' : ''}" data-prompt-action="mode-chat">
        ${icons.chatBubble}
        <span>Chat</span>
      </button>
      <button type="button" role="tab" aria-selected="${promptMode === 'workflow_agent'}" class="mode-option-btn ${promptMode === 'workflow_agent' ? 'active' : ''}" data-prompt-action="mode-agent">
        ${icons.agentLink}
        <span>Workflow Agent</span>
      </button>
    </div>
  `;
}

function renderPlusMenu(state) {
  if (!state.plusMenuOpen) return '';
  return `
    <div class="plus-menu-popover" role="menu">
      <button type="button" class="plus-menu-item" role="menuitem" data-prompt-action="pick-folder">
        ${icons.folderPlus}
        <span>Select workspace folder…</span>
      </button>
      <button type="button" class="plus-menu-item" role="menuitem" data-prompt-action="open-workflows">
        ${icons.workflow}
        <span>Attach installed workflow…</span>
      </button>
      <button type="button" class="plus-menu-item" role="menuitem" data-prompt-action="open-integrations">
        ${icons.plug}
        <span>Connected integrations…</span>
      </button>
    </div>
  `;
}

export function renderPromptBar(container, state, variant = 'initial') {
  if (!container) return;

  const active = isTaskActive(state.activeTask);
  const folderBase = getFolderBasename(state.selectedFolder);
  const folderSubtitle = folderBase ? `Folder: ${folderBase}` : 'No folder selected';
  const showStop = variant === 'docked' && (active || state.isStopping);

  const existingVariant = container.dataset.variant;
  const existingTextarea = container.querySelector('.prompt-textarea');

  // If the same variant is already mounted and textarea exists, patch controls smoothly without stealing focus
  if (existingVariant === variant && existingTextarea) {
    if (existingTextarea.value !== state.promptDraft) {
      existingTextarea.value = state.promptDraft;
    }

    const folderValEl = container.querySelector('.folder-chip-value');
    if (folderValEl) folderValEl.textContent = folderSubtitle;

    const plusWrap = container.querySelector('.plus-menu-slot');
    if (plusWrap) plusWrap.innerHTML = renderPlusMenu(state);

    const modeSlot = container.querySelector('.mode-selector-slot');
    if (modeSlot) modeSlot.innerHTML = renderModeSelector(state.promptMode);

    const actionSlot = container.querySelector('.prompt-action-slot');
    if (actionSlot) {
      actionSlot.innerHTML = showStop
        ? `<button type="button" class="prompt-stop-btn" data-prompt-action="stop" ${state.isStopping ? 'disabled' : ''}>
             ${state.isStopping ? '<span class="spinner"></span>' : icons.stopCircle}
             <span>${state.isStopping ? 'Stopping…' : 'Stop'}</span>
           </button>`
        : `<button type="button" class="prompt-submit-btn" data-prompt-action="submit" title="Submit" aria-label="Submit prompt" ${state.isSubmitting ? 'disabled' : ''}>
             ${state.isSubmitting ? '<span class="spinner"></span>' : icons.arrowUp}
           </button>`;
    }

    const errEl = container.querySelector('.prompt-validation-hint');
    if (errEl) {
      errEl.textContent = state.validationError || '';
      errEl.classList.toggle('hidden', !state.validationError);
    }
    return;
  }

  container.dataset.variant = variant;

  if (variant === 'initial') {
    container.innerHTML = `
      <div class="prompt-bar-initial-wrap">
        <div class="prompt-card-initial">
          <div class="prompt-top-row">
            <button type="button" class="folder-chip-btn" data-prompt-action="pick-folder" title="${escHtml(state.selectedFolder || 'Select an authorized folder')}">
              <span class="folder-chip-icon">${icons.folderPlus}</span>
              <span class="folder-chip-text">
                <span class="folder-chip-label">Select folder</span>
                <span class="folder-chip-value">${escHtml(folderSubtitle)}</span>
              </span>
            </button>
          </div>

          <div class="prompt-bottom-row">
            <div class="plus-menu-slot">${renderPlusMenu(state)}</div>
            <button type="button" class="prompt-plus-btn" data-prompt-action="toggle-plus" title="Attach folder, workflow, or integration" aria-label="Add context">
              ${icons.plus}
            </button>
            <textarea class="prompt-textarea" rows="1" maxlength="4000" placeholder="Ask FlowPack to build" aria-label="Prompt input">${escHtml(state.promptDraft)}</textarea>
            <span class="prompt-action-slot">
              <button type="button" class="prompt-submit-btn" data-prompt-action="submit" title="Submit" aria-label="Submit prompt" ${state.isSubmitting ? 'disabled' : ''}>
                ${state.isSubmitting ? '<span class="spinner"></span>' : icons.arrowUp}
              </button>
            </span>
          </div>
        </div>

        <div class="prompt-validation-hint ${state.validationError ? '' : 'hidden'}" role="alert">${escHtml(state.validationError || '')}</div>
        <div class="mode-selector-slot">${renderModeSelector(state.promptMode)}</div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="prompt-bar-docked-wrap">
        <div class="prompt-card-docked">
          <div class="plus-menu-slot">${renderPlusMenu(state)}</div>
          <button type="button" class="prompt-plus-btn" data-prompt-action="toggle-plus" title="Attach folder, workflow, or integration" aria-label="Add context">
            ${icons.plus}
          </button>
          <textarea class="prompt-textarea" rows="1" maxlength="4000" placeholder="Ask FlowPack to build" aria-label="Prompt input">${escHtml(state.promptDraft)}</textarea>
          <span class="prompt-action-slot">
            ${showStop
              ? `<button type="button" class="prompt-stop-btn" data-prompt-action="stop" ${state.isStopping ? 'disabled' : ''}>
                   ${state.isStopping ? '<span class="spinner"></span>' : icons.stopCircle}
                   <span>${state.isStopping ? 'Stopping…' : 'Stop'}</span>
                 </button>`
              : `<button type="button" class="prompt-submit-btn" data-prompt-action="submit" title="Submit" aria-label="Submit prompt" ${state.isSubmitting ? 'disabled' : ''}>
                   ${state.isSubmitting ? '<span class="spinner"></span>' : icons.arrowUp}
                 </button>`}
          </span>
        </div>

        <div class="prompt-validation-hint ${state.validationError ? '' : 'hidden'}" role="alert">${escHtml(state.validationError || '')}</div>
        <div class="mode-selector-slot">${renderModeSelector(state.promptMode)}</div>
      </div>
    `;
  }
}

export function bindPromptBarEvents(container, handlers) {
  if (!container || container.dataset.bound === 'true') return;
  container.dataset.bound = 'true';

  container.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-prompt-action]');
    if (!btn) return;
    const action = btn.dataset.promptAction;

    if (action === 'pick-folder') handlers.onPickFolder?.();
    else if (action === 'toggle-plus') handlers.onTogglePlusMenu?.();
    else if (action === 'open-workflows') handlers.onOpenWorkflowsMenu?.();
    else if (action === 'open-integrations') handlers.onOpenIntegrationsMenu?.();
    else if (action === 'submit') handlers.onSubmit?.();
    else if (action === 'stop') handlers.onStop?.();
    else if (action === 'mode-chat') handlers.onChangeMode?.('chat');
    else if (action === 'mode-agent') handlers.onChangeMode?.('workflow_agent');
  });

  container.addEventListener('input', (event) => {
    const textarea = event.target.closest('.prompt-textarea');
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 150)}px`;
    handlers.onInput?.(textarea.value);
  });

  container.addEventListener('keydown', (event) => {
    const textarea = event.target.closest('.prompt-textarea');
    if (!textarea) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handlers.onSubmit?.();
    }
  });
}
