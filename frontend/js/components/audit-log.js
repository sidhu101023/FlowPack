/**
 * Right-Side Audit Log Panel Component
 */
import { escHtml, formatClockTime, icons } from '../services/api.js';
import { isTaskActive } from '../core/state.js';

// Existing Marathi event translations matching public/app.js
const MARATHI_TRANSLATIONS = {
  started: 'अंमलबजावणी सुरू झाली.',
  context_discovered: 'परवानगी असलेल्या कार्यक्षेत्राचे विश्लेषण झाले.',
  plan_preview_ready: 'योजना तपासणीसाठी तयार आहे.',
  context_confirmed: 'कार्याचा संदर्भ मंजूर झाला.',
  context_refreshed: 'कार्यक्षेत्राची पुन्हा तपासणी पूर्ण झाली.',
  context_rescanned: 'कार्यक्षेत्र पुन्हा तपासले गेले.',
  action_plan_ready: 'कृती योजना तयार केली आहे.',
  action_plan_confirmed: 'कृती योजना मंजूर झाली.',
  action_plan_rejected: 'कृती योजना नाकारली.',
  approval_required: 'कृतीसाठी तुमची मंजुरी आवश्यक आहे.',
  approval_granted: 'मंजूर केलेली कृती पूर्ण झाली.',
  approval_denied: 'कृती नाकारली; ती चालवली नाही.',
  tool_call: 'साधनाची विनंती झाली.',
  tool_selected: 'योग्य साधन निवडले गेले.',
  tool_result: 'कृती पूर्ण झाली.',
  tool_error: 'कृती अयशस्वी झाली.',
  plan_validated: 'कृती योजना तपासली आणि वैध ठरली.',
  request_understood: 'वापरकर्त्याची विनंती समजली.',
  verification: 'अंतिम पडताळणी पूर्ण झाली.',
  completed: 'कार्य पूर्ण झाले.',
  failed: 'कार्य अयशस्वी झाले.',
  cancelled: 'वापरकर्त्याच्या विनंतीनुसार काम थांबवले.',
  cancel_requested: 'वापरकर्त्याच्या विनंतीनुसार काम थांबवले.',
  kept: 'परिणाम जतन केला.',
  undone: 'बदल पूर्ववत केले.',
  undo_partial: 'काही बदल पूर्ववत झाले; काही पुनर्प्राप्ती आवश्यक आहे.'
};

function formatEventTitle(event) {
  if (event.type === 'cancel_requested' || event.type === 'cancelled') return 'execution cancelled';
  return String(event.type || 'audit event').replaceAll('_', ' ');
}

function getMarathiLine(event) {
  if (event.messageMr || event.descriptionMr) return event.messageMr || event.descriptionMr;
  return MARATHI_TRANSLATIONS[event.type] || 'कारवाईची नोंद सुरक्षित ठेवली आहे.';
}

function getReviewButtonStates(task, isReviewActionBusy) {
  if (!task || isReviewActionBusy) {
    return {
      canUndo: false,
      undoTitle: isReviewActionBusy ? 'Processing…' : 'No active execution',
      undoLabel: 'Undo All',
      canKeep: false,
      keepTitle: isReviewActionBusy ? 'Processing…' : 'No active execution',
      keepLabel: 'Keep'
    };
  }

  if (task.organizationExecution) {
    const exec = task.organizationExecution;
    const isRunning = exec.status === 'running';
    const canKeep = exec.status === 'completed' && !exec.recoveryRequired && Number(exec.failedCopies || 0) === 0 && !exec.keepStatus && !exec.undoStatus;
    const canUndo = !isRunning && Number(exec.completedCopies || 0) > 0 && exec.keepStatus !== 'kept' && exec.undoStatus !== 'undone';
    return {
      canUndo,
      undoTitle: canUndo ? 'Revert verified copied files' : 'Undo available after copy execution stops with copied files',
      undoLabel: exec.undoStatus === 'undone' ? 'Undone' : 'Undo All',
      canKeep,
      keepTitle: canKeep ? 'Verify and keep output' : 'Keep is available for completed executions awaiting review',
      keepLabel: exec.keepStatus === 'kept' ? 'Kept' : 'Keep'
    };
  }

  const active = isTaskActive(task);
  const alreadyKept = task.reviewDecision === 'kept';
  const alreadyReverted = task.reviewDecision === 'reverted';
  const canUndo = !active && !alreadyKept && !alreadyReverted && ['completed', 'limit_reached', 'failed', 'denied', 'cancelled'].includes(task.status);
  const canKeep = task.status === 'completed' && !task.reviewDecision;

  let undoTitle = 'Revert filesystem changes from this execution';
  if (active) undoTitle = 'Stop or finish execution before undoing';
  else if (alreadyKept) undoTitle = 'A kept execution cannot be undone';
  else if (alreadyReverted) undoTitle = 'Changes already reverted';

  let keepTitle = 'Keep completed workflow output';
  if (alreadyKept) keepTitle = 'Output already kept';
  else if (alreadyReverted) keepTitle = 'Reverted execution cannot be kept';
  else if (task.status !== 'completed') keepTitle = 'Keep is available once execution completes';

  return {
    canUndo,
    undoTitle,
    undoLabel: task.reviewDecision === 'undo_partial' ? 'Retry Undo' : alreadyReverted ? 'Undone' : 'Undo All',
    canKeep,
    keepTitle,
    keepLabel: alreadyKept ? 'Kept' : 'Keep'
  };
}

export function renderAuditLogPanel(container, state) {
  if (!container) return;

  const task = state.activeTask;
  const events = Array.isArray(task?.timeline) ? task.timeline : [];
  const feedEl = container.querySelector('.audit-feed-box');
  const wasNearBottom = !feedEl || (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 48);
  const prevScrollTop = feedEl ? feedEl.scrollTop : 0;

  const btnState = getReviewButtonStates(task, state.isReviewActionBusy);
  const knownIds = state.knownAuditIds instanceof Set ? state.knownAuditIds : new Set();

  container.classList.toggle('mobile-open', Boolean(state.mobileAuditOpen));

  let reviewBanner = '';
  if (task?.reviewDecision === 'kept' || task?.organizationExecution?.keepStatus === 'kept') {
    reviewBanner = `<div class="audit-review-banner kept">Output verified and kept in history.</div>`;
  } else if (task?.reviewDecision === 'reverted' || task?.organizationExecution?.undoStatus === 'undone') {
    reviewBanner = `<div class="audit-review-banner reverted">Filesystem changes reverted safely.</div>`;
  } else if (task?.reviewDecision === 'undo_partial') {
    reviewBanner = `<div class="audit-review-banner reverted">Partial undo completed; retry remaining recovery.</div>`;
  }

  container.innerHTML = `
    <div class="audit-log-header">
      <h2 class="audit-log-title">Audit Log</h2>
      <button type="button" class="audit-log-header-icon" data-audit-action="export-audit" title="Audit activity (${events.length} events)" aria-label="Audit activity details">
        ${icons.waveform}
      </button>
    </div>

    <div class="audit-feed-box" role="log" aria-live="polite" aria-label="Chronological audit events">
      ${events.length
        ? events.map((event) => {
            const isNew = event.id && !knownIds.has(event.id);
            if (event.id) knownIds.add(event.id);
            return `
              <div class="audit-entry ${isNew ? 'anim-audit-new' : ''}">
                <div class="audit-entry-header">
                  <span class="audit-entry-title">${escHtml(formatEventTitle(event))}</span>
                  ${event.at ? `<span class="audit-entry-time">${escHtml(formatClockTime(event.at))}</span>` : ''}
                </div>
                <div class="audit-entry-en">English: ${escHtml(event.description || '')}</div>
                <div class="audit-entry-mr" lang="mr">मराठी: ${escHtml(getMarathiLine(event))}</div>
              </div>
            `;
          }).join('')
        : '<div class="audit-empty">Chronological audit events appear here in English and Marathi once execution starts.</div>'}
    </div>

    ${reviewBanner}

    <div class="audit-footer-actions">
      <button type="button" class="btn btn-outline" data-audit-action="undo-all" title="${escHtml(btnState.undoTitle)}" ${btnState.canUndo ? '' : 'disabled'}>
        ${state.isReviewActionBusy ? '<span class="spinner"></span>' : ''}
        ${escHtml(btnState.undoLabel)}
      </button>
      <button type="button" class="btn btn-solid-blue" data-audit-action="keep" title="${escHtml(btnState.keepTitle)}" ${btnState.canKeep ? '' : 'disabled'}>
        ${escHtml(btnState.keepLabel)}
      </button>
    </div>
  `;

  const newFeedEl = container.querySelector('.audit-feed-box');
  if (newFeedEl) {
    if (wasNearBottom) {
      newFeedEl.scrollTop = newFeedEl.scrollHeight;
    } else {
      newFeedEl.scrollTop = prevScrollTop;
    }
  }
}

export function bindAuditLogEvents(container, handlers) {
  if (!container || container.dataset.bound === 'true') return;
  container.dataset.bound = 'true';

  container.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-audit-action]');
    if (!btn) return;
    const action = btn.dataset.auditAction;
    if (action === 'undo-all') handlers.onUndoAll?.();
    else if (action === 'keep') handlers.onKeep?.();
    else if (action === 'export-audit') handlers.onInspectAudit?.();
  });
}
