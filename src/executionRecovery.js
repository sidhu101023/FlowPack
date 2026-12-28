'use strict';

const { getAgentTasks, saveAgentTasks, appendAuditLedger } = require('./storage');

const INCOMPLETE = new Set(['pending', 'planning', 'running', 'waiting_approval', 'awaiting_action_plan', 'awaiting_clarification', 'awaiting_plan_confirmation', 'paused']);

/**
 * Startup recovery is deliberately conservative. It never replays a tool call.
 * It marks persisted work for user review so the filesystem can be inspected
 * against the last durable snapshot/action state before resumption.
 */
function recoverIncompleteExecutions() {
  const tasks = getAgentTasks();
  let recovered = 0;
  const now = new Date().toISOString();
  for (const task of tasks) {
    if (!INCOMPLETE.has(task.status) || task.recoveryRequired) continue;
    task.recoveryRequired = true;
    task.recoveryStatus = 'requires_review';
    task.recoveryReason = 'Execution was incomplete when FlowPack started; no action was replayed automatically.';
    task.updatedAt = now;
    task.timeline ||= [];
    task.timeline.push({ id: require('crypto').randomUUID(), at: now, type: 'recovery_required', description: task.recoveryReason });
    try { appendAuditLedger({ agentTaskId: task.id, workflowId: task.workflowId || null, event: 'AGENT_RECOVERY_REQUIRED', reason: task.recoveryReason }); } catch { /* preserve task state */ }
    recovered += 1;
  }
  if (recovered) saveAgentTasks(tasks);
  return { inspected: tasks.length, recoveryRequired: recovered };
}

module.exports = { recoverIncompleteExecutions, INCOMPLETE };
