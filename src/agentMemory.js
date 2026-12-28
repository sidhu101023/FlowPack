const { getAgentTasks, saveAgentTasks } = require('./storage');

function createTask(task) {
  const tasks = getAgentTasks();
  tasks.unshift(task);
  saveAgentTasks(tasks);
  return task;
}
function updateTask(task, options = {}) {
  const tasks = getAgentTasks();
  const index = tasks.findIndex((item) => item.id === task.id);
  if (index < 0) tasks.unshift(task);
  else {
    const current = tasks[index];
    if (current.controlRequested && !task.controlRequested && !options.allowControlClear) task.controlRequested = current.controlRequested;
    tasks[index] = task;
  }
  saveAgentTasks(tasks);
  return task;
}
function getTask(id) { return getAgentTasks().find((task) => task.id === id) || null; }
function publicTask(task) {
  if (!task) return null;
  const { contents, grants, snapshotEntries, snapshotPersistedCount, pendingCalls, _inspection, ...safe } = task;
  if (safe.plan?.actions) {
    safe.plan = {
      ...safe.plan,
      actions: safe.plan.actions.map((action) => {
        const cleanParams = { ...(action.parameters || {}) };
        for (const key of Object.keys(cleanParams)) if (/content|rows|values|text|cells/i.test(key)) cleanParams[key] = '[content omitted]';
        return { ...action, parameters: cleanParams };
      })
    };
  }
  if (safe.contextSnapshot) {
    safe.contextSnapshot = { ...safe.contextSnapshot };
    delete safe.contextSnapshot.fingerprintIndex;
    safe.contextSnapshot.files = (safe.contextSnapshot.files || []).map(({ fingerprint, ...file }) => file);
  }
  if (safe.pendingApproval?.args) {
    const args = { ...safe.pendingApproval.args };
    for (const key of Object.keys(args)) if (/content|rows|values|text|cells/i.test(key)) args[key] = '[content omitted]';
    safe.pendingApproval = { ...safe.pendingApproval, args };
  }
  if (safe.failedCall?.args) {
    const args = { ...safe.failedCall.args };
    for (const key of Object.keys(args)) if (/content|rows|values|text|cells/i.test(key)) args[key] = '[content omitted]';
    safe.failedCall = { ...safe.failedCall, args };
  }
  return safe;
}
module.exports = { createTask, updateTask, getTask, publicTask };
