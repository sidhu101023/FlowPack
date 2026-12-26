const express = require('express');
const { requireSupabaseUser } = require('../persistence/authMiddleware');
const repositories = require('../persistence');

const router = express.Router();
router.use(requireSupabaseUser);

function handle(handler) {
  return async (req, res) => {
    try { const data = await handler(req); return res.json({ ok: true, data }); }
    catch (error) {
      const status = Number(error.statusCode) || 503;
      return res.status(status).json({ ok: false, error: error.message || 'Persistence request failed.', code: error.code || 'PERSISTENCE_ERROR' });
    }
  };
}
function pagination(query) { return { limit: query.limit, offset: query.offset }; }

router.get('/profiles/me', handle((req) => repositories.profiles.getProfile(req.supabaseUserClient, req.authUserId)));
router.patch('/profiles/me', handle((req) => repositories.profiles.updateProfile(req.supabaseUserClient, req.authUserId, req.body)));

router.get('/workflows', handle((req) => repositories.workflows.listWorkflows(req.supabaseUserClient, req.authUserId, pagination(req.query))));
router.post('/workflows', handle((req) => repositories.workflows.createWorkflow(req.supabaseUserClient, req.authUserId, req.body)));
router.get('/workflows/:workflowId', handle((req) => repositories.workflows.getWorkflow(req.supabaseUserClient, req.authUserId, req.params.workflowId)));
router.patch('/workflows/:workflowId', handle((req) => repositories.workflows.updateWorkflow(req.supabaseUserClient, req.authUserId, req.params.workflowId, req.body)));
router.delete('/workflows/:workflowId', handle((req) => repositories.workflows.deleteWorkflow(req.supabaseUserClient, req.authUserId, req.params.workflowId)));

router.get('/executions', handle((req) => repositories.executions.listExecutions(req.supabaseUserClient, req.authUserId, pagination(req.query), req.query.status)));
router.post('/executions', handle((req) => repositories.executions.createExecution(req.supabaseUserClient, req.authUserId, req.body)));
router.get('/executions/:executionId', handle((req) => repositories.executions.getExecution(req.supabaseUserClient, req.authUserId, req.params.executionId)));
router.patch('/executions/:executionId', handle((req) => repositories.executions.updateExecution(req.supabaseUserClient, req.authUserId, req.params.executionId, req.body)));
router.get('/executions/:executionId/steps', handle((req) => repositories.steps.listSteps(req.supabaseUserClient, req.authUserId, req.params.executionId, req.query.limit)));
router.post('/executions/:executionId/steps', handle((req) => repositories.steps.createStep(req.supabaseUserClient, req.authUserId, req.params.executionId, req.body)));
router.patch('/executions/:executionId/steps/:stepId', handle((req) => repositories.steps.updateStep(req.supabaseUserClient, req.authUserId, req.params.executionId, req.params.stepId, req.body)));
router.get('/executions/:executionId/events', handle((req) => repositories.events.listEvents(req.supabaseUserClient, req.authUserId, req.params.executionId, req.query.limit)));
router.post('/executions/:executionId/events', handle((req) => repositories.events.createEvent(req.supabaseUserClient, req.authUserId, req.params.executionId, req.body)));
router.get('/executions/:executionId/snapshots', handle((req) => repositories.snapshots.listSnapshots(req.supabaseUserClient, req.authUserId, req.params.executionId, req.query.limit)));
router.post('/executions/:executionId/snapshots', handle((req) => repositories.snapshots.createSnapshot(req.supabaseUserClient, req.authUserId, req.params.executionId, req.body)));

router.get('/audit', handle((req) => repositories.audit.listAuditRecords(req.supabaseUserClient, req.authUserId, pagination(req.query))));
router.post('/audit', handle((req) => repositories.audit.appendAuditRecord(req.supabaseUserClient, req.authUserId, req.body)));
router.get('/workspaces', handle((req) => repositories.workspaces.listWorkspaces(req.supabaseUserClient, req.authUserId, pagination(req.query))));
router.post('/workspaces', handle((req) => repositories.workspaces.createWorkspace(req.supabaseUserClient, req.authUserId, req.body)));
router.get('/workspaces/:workspaceId', handle((req) => repositories.workspaces.getWorkspace(req.supabaseUserClient, req.authUserId, req.params.workspaceId)));
router.patch('/workspaces/:workspaceId', handle((req) => repositories.workspaces.updateWorkspace(req.supabaseUserClient, req.authUserId, req.params.workspaceId, req.body)));
router.delete('/workspaces/:workspaceId', handle((req) => repositories.workspaces.deleteWorkspace(req.supabaseUserClient, req.authUserId, req.params.workspaceId)));

module.exports = router;
