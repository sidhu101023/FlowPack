/**
 * Execution Timeline & Planning Card Renderer
 */
import { escHtml, formatClockTime, icons } from '../services/api.js';
import { getState } from '../core/state.js';

const STATUS_BADGE_MAP = {
  idle: ['status-badge-planning', 'Idle'],
  prompt_submitted: ['status-badge-planning', 'Submitting'],
  planning: ['status-badge-planning', 'Planning'],
  running: ['status-badge-running', 'Running'],
  stopping: ['status-badge-cancelled', 'Stopping'],
  cancelled: ['status-badge-cancelled', 'Cancelled'],
  completed: ['status-badge-completed', 'Completed'],
  failed: ['status-badge-failed', 'Failed']
};

function mapPhaseOrEventToTimelineItems(task) {
  if (!task) return [];
  const rawTimeline = Array.isArray(task.timeline) ? task.timeline : [];
  const items = [];

  for (const event of rawTimeline) {
    let status = 'completed';
    let title = 'Completed';

    if (event.type === 'failed' || event.type === 'tool_error' || event.type === 'plan_rejected' || event.type === 'limit_reached') {
      status = 'failed';
      title = event.type === 'limit_reached' ? 'Stopped at Limit' : 'Failed';
    } else if (event.type === 'cancel_requested' || event.type === 'cancelled' || event.type === 'approval_denied' || event.type === 'context_rejected' || event.type === 'action_plan_rejected' || (event.type === 'phase_changed' && event.phase === 'STOPPED')) {
      status = 'stopped';
      title = 'Stopped';
    } else if (event.type === 'approval_required' || event.type === 'action_plan_ready' || event.type === 'plan_preview_ready') {
      status = 'running';
      title = 'Awaiting Review';
    } else if (event.type === 'phase_changed') {
      const phaseLabel = String(event.phase || '').replaceAll('_', ' ').toLowerCase();
      title = phaseLabel ? phaseLabel.charAt(0).toUpperCase() + phaseLabel.slice(1) : 'Phase';
      // Mark as completed unless it's the very last item and execution is still active
      status = 'completed';
    } else if (event.type === 'context_discovered') {
      title = 'Completed';
    } else if (event.type === 'plan_validated') {
      title = 'Completed';
    } else if (event.type === 'tool_result') {
      title = 'Completed';
    } else if (event.type === 'completed' || event.type === 'verification') {
      title = 'Completed';
    } else {
      continue; // Keep timeline focused on meaningful milestones rather than noisy duplicates
    }

    items.push({
      id: event.id,
      status,
      title,
      description: event.description || event.type,
      at: event.at
    });
  }

  // If task is actively running/planning, mark the most recent active phase as running
  if (['pending', 'planning', 'running'].includes(task.status) && items.length > 0) {
    const last = items[items.length - 1];
    if (last.status === 'completed') {
      last.status = 'running';
      last.title = task.status === 'planning' ? 'Planning' : 'Running';
    }
  }

  // Ensure cancelled state always reflects a clear final stopped node if not already present
  if ((task.status === 'cancelled' || task.status === 'denied') && items.length > 0) {
    const last = items[items.length - 1];
    if (last.status !== 'stopped') {
      items.push({
        id: 'final-stopped',
        status: 'stopped',
        title: 'Stopped',
        description: task.status === 'denied' ? 'Execution stopped after user declined action.' : 'Execution halted by user request',
        at: task.completedAt || task.updatedAt
      });
    }
  }

  // Keep timeline concise and scannable while preserving milestones
  if (items.length > 12) {
    return [items[0], ...items.slice(-11)];
  }
  return items;
}

function getSummaryMessage(task, lifecycleState) {
  if (!task) return '';
  if (lifecycleState === 'stopping') return 'Cancellation requested. Finishing current safe step and preserving completed operations.';
  if (task.status === 'cancelled') return task.finalResponse || 'Execution cancelled. Completed operations were preserved.';
  if (task.status === 'awaiting_plan_confirmation') {
    return task.contextSnapshot?.summary?.scanIncomplete
      ? `Workspace scan was incomplete (${task.contextSnapshot.summary.scanCompletionReason || 'INCOMPLETE'}). Rescan required.`
      : 'Workspace scan complete. Review discovered context to proceed with planning.';
  }
  if (task.status === 'awaiting_clarification') return task.pendingClarification?.question || 'Clarification needed to map workspace folders.';
  if (task.status === 'awaiting_action_plan') return 'Action plan proposed. Review operations before executing filesystem writes.';
  if (task.status === 'waiting_approval') return task.pendingApproval?.approval?.reason || 'An operation requires explicit approval before running.';
  if (task.finalResponse) return task.finalResponse;
  if (task.error) return task.error;
  if (lifecycleState === 'planning') return 'Inspecting workspace and generating dynamic execution plan…';
  if (lifecycleState === 'running') return `Executing ${task.currentTool ? `(${task.currentTool})` : 'verified workflow operations'}…`;
  return 'Workflow execution ready.';
}

function renderGateControls(task) {
  if (!task) return '';

  if (task.status === 'awaiting_clarification' && task.pendingClarification) {
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">${icons.alertCircle} Clarification Required</div>
        <p class="gate-callout-body">${escHtml(task.pendingClarification.question || 'Which discovered folder should be used?')}</p>
        <input type="text" class="gate-input" id="gate-clarification-input" maxlength="500" placeholder="Enter folder path or answer..." />
        <div class="gate-actions">
          <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="submit-clarification">Submit Answer</button>
        </div>
      </div>
    `;
  }

  if (task.status === 'awaiting_plan_confirmation') {
    const scanIncomplete = Boolean(task.contextSnapshot?.summary?.scanIncomplete);
    const mappings = task.contextSnapshot?.summary?.mappings || [];
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">${icons.alertCircle} Context Review Required</div>
        <p class="gate-callout-body">Scanned ${Number(task.contextSnapshot?.counts?.files || 0)} file(s) and ${Number(task.contextSnapshot?.counts?.folders || 0)} folder(s).${mappings.length ? ' Uncheck/check mappings to reject any before continuing.' : ''}</p>
        ${mappings.length ? `
          <div class="gate-mappings-list">
            ${mappings.map((m) => `
              <label class="gate-mapping-item">
                <input type="checkbox" class="gate-reject-mapping" value="${escHtml(m.sourcePath)}" ${scanIncomplete ? 'disabled' : ''} />
                <span>Reject <code>${escHtml(m.sourcePath)}</code> → <code>${escHtml(m.destinationPath)}</code></span>
              </label>
            `).join('')}
          </div>
        ` : ''}
        <div class="gate-actions">
          ${scanIncomplete
            ? '<button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="rescan-context">Rescan Workspace</button>'
            : `<button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="confirm-context">Confirm Context &amp; Continue</button>
               ${task.workflowId === 'college-submission-organizer' ? '<button type="button" class="btn btn-outline btn-sm" data-exec-action="preview-org-plan">Preview Organization Plan</button>' : ''}`}
          <button type="button" class="btn btn-outline btn-sm" data-exec-action="reject-context">Reject</button>
        </div>
      </div>
    `;
  }

  if (task.status === 'awaiting_action_plan' && task.pendingActionPlan?.length) {
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">${icons.alertCircle} Proposed Write Operations (${task.pendingActionPlan.length})</div>
        <div class="gate-mappings-list">
          ${task.pendingActionPlan.slice(0, 8).map((op) => `
            <div class="gate-mapping-item">
              <span><strong>${escHtml(op.tool)}</strong> · <code>${escHtml(JSON.stringify(op.args || {}))}</code></span>
            </div>
          `).join('')}
        </div>
        <div class="gate-actions">
          <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="confirm-action-plan">Approve Operations</button>
          <button type="button" class="btn btn-outline btn-sm" data-exec-action="reject-action-plan">Deny Plan</button>
        </div>
      </div>
    `;
  }

  if (task.status === 'waiting_approval' && task.pendingApproval) {
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">${icons.alertCircle} Approval Required (${escHtml(task.pendingApproval.risk || 'action')})</div>
        <p class="gate-callout-body">${escHtml(task.pendingApproval.approval?.reason || task.pendingApproval.tool)}</p>
        <div class="gate-actions">
          <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="approve-tool">Approve</button>
          <button type="button" class="btn btn-outline btn-sm" data-exec-action="deny-tool">Deny</button>
        </div>
      </div>
    `;
  }

  if (task.organizationPlan?.validatedPlan && task.planApproval?.status === 'pending') {
    const vp = task.organizationPlan.validatedPlan;
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">${icons.alertCircle} Organization Plan Ready</div>
        <p class="gate-callout-body">Copy: ${Number(vp.counts?.copyCount || 0)}, Review: ${Number(vp.counts?.reviewCount || 0)}, Skip: ${Number(vp.counts?.skippedCount || 0)}</p>
        <div class="gate-actions">
          <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="approve-org-plan" data-plan-id="${escHtml(vp.planId || '')}" data-plan-fp="${escHtml(task.organizationPlan.planFingerprint || '')}" ${vp.canApprove ? '' : 'disabled'}>Approve Plan</button>
          <button type="button" class="btn btn-outline btn-sm" data-exec-action="reject-org-plan" data-plan-id="${escHtml(vp.planId || '')}" data-plan-fp="${escHtml(task.organizationPlan.planFingerprint || '')}">Reject Plan</button>
        </div>
      </div>
    `;
  }

  if (task.planApproval?.status === 'approved' && !task.organizationExecution) {
    return `
      <div class="gate-callout">
        <div class="gate-callout-title">Plan Approved</div>
        <p class="gate-callout-body">Ready for safe sequential copy execution.</p>
        <div class="gate-actions">
          <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="execute-org-plan">Start Execution</button>
        </div>
      </div>
    `;
  }

  if (task.status === 'paused') {
    return `
      <div class="gate-actions">
        <button type="button" class="btn btn-solid-blue btn-sm" data-exec-action="resume-exec">Resume Execution</button>
      </div>
    `;
  }

  if (task.status === 'failed' && task.failedCall) {
    return `
      <div class="gate-actions">
        <button type="button" class="btn btn-outline btn-sm" data-exec-action="retry-exec">Retry Failed Step</button>
      </div>
    `;
  }

  return '';
}

function nodeIcon(status) {
  if (status === 'completed') return icons.checkCircle;
  if (status === 'running') return '<span class="spinner" style="width:11px;height:11px;border-width:1.5px;"></span>';
  if (status === 'failed') return icons.xCircle;
  return icons.alertCircle;
}

export function renderAgenticPlanningCard(task) {
  const { lifecycleState } = getState();
  const [badgeCls, badgeLabel] = STATUS_BADGE_MAP[lifecycleState] || STATUS_BADGE_MAP.planning;
  const workspaceName = task?.contextSnapshot?.summary?.workspace
    || (task?.targetPath ? task.targetPath.split('/').filter(Boolean).pop() : '')
    || 'Authorized Workspace';
  const summaryText = getSummaryMessage(task, lifecycleState);
  const timelineItems = mapPhaseOrEventToTimelineItems(task);

  return `
    <article class="glass-panel planning-card anim-fade-in">
      <div class="planning-card-header">
        <div class="planning-title-row">
          <h2 class="text-panel-title">Agentic Planning</h2>
          ${task?.workflowName ? `<span class="text-muted">${escHtml(task.workflowName)}</span>` : ''}
        </div>
        <span class="status-badge ${badgeCls}">${escHtml(badgeLabel)}</span>
      </div>

      <div class="planning-workspace-line">Workspace: ${escHtml(workspaceName)}</div>

      <p class="planning-summary-text">${escHtml(summaryText)}</p>

      ${renderGateControls(task)}

      ${timelineItems.length ? `
        <div class="execution-timeline" aria-label="Execution Timeline">
          ${timelineItems.map((item) => `
            <div class="timeline-item">
              <div class="timeline-rail">
                <span class="timeline-node ${escHtml(item.status)}" aria-hidden="true">${nodeIcon(item.status)}</span>
                <span class="timeline-connector" aria-hidden="true"></span>
              </div>
              <div class="timeline-content">
                <div class="timeline-head">
                  <span class="timeline-title">${escHtml(item.title)}</span>
                  ${item.at ? `<span class="timeline-ts">${escHtml(formatClockTime(item.at))}</span>` : ''}
                </div>
                <div class="timeline-desc">${escHtml(item.description)}</div>
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </article>
  `;
}
