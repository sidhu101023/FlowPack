module.exports = {
  profiles: require('./profilesRepository'),
  workflows: require('./workflowsRepository'),
  executions: require('./executionsRepository'),
  steps: require('./executionStepsRepository'),
  events: require('./executionEventsRepository'),
  audit: require('./auditRepository'),
  workspaces: require('./workspacesRepository'),
  snapshots: require('./snapshotsRepository')
};
