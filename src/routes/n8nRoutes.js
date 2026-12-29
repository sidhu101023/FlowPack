const express = require('express');
const {
  getPublicStatus,
  testConnection,
  listWorkflows,
  configureWorkflowWebhook,
  removeWorkflowWebhook,
  triggerWorkflowWebhook,
} = require('../integrations/n8nClient');

const router = express.Router();

const FORBIDDEN_TRIGGER_KEYS = ['url', 'webhookUrl', 'baseUrl', 'apiKey', 'headers', 'target'];

router.get('/status', (_req, res) => {
  return res.json({ ok: true, status: getPublicStatus() });
});

router.post('/test', async (_req, res) => {
  const result = await testConnection();
  return res.status(result.ok ? 200 : (result.status || 502)).json(result);
});

router.get('/workflows', async (_req, res) => {
  const result = await listWorkflows();
  return res.status(result.ok ? 200 : (result.status || 502)).json(result);
});

router.put('/workflows/:workflowId/webhook', (req, res) => {
  const body = req.body || {};
  if (body.apiKey !== undefined || body.baseUrl !== undefined) {
    return res.status(400).json({
      ok: false,
      code: 'FORBIDDEN_FIELD',
      error: 'API keys and base URLs must be configured only in backend environment variables.',
    });
  }
  const result = configureWorkflowWebhook(req.params.workflowId, {
    webhookPath: body.webhookPath,
    method: body.method,
    workflowName: body.workflowName,
  });
  return res.status(result.ok ? 200 : (result.status || 400)).json(result);
});

router.delete('/workflows/:workflowId/webhook', (req, res) => {
  const result = removeWorkflowWebhook(req.params.workflowId);
  return res.status(result.ok ? 200 : (result.status || 400)).json(result);
});

router.post('/workflows/:workflowId/trigger', async (req, res) => {
  const body = req.body || {};
  const forbidden = FORBIDDEN_TRIGGER_KEYS.find((key) => body[key] !== undefined);
  if (forbidden) {
    return res.status(400).json({
      ok: false,
      code: 'ARBITRARY_TARGET_REJECTED',
      error: `Field "${forbidden}" is not allowed when triggering a workflow. Only explicitly configured backend webhooks may be triggered.`,
    });
  }
  const result = await triggerWorkflowWebhook(req.params.workflowId, {
    confirmed: body.confirmed,
    payload: body.payload,
  });
  return res.status(result.ok ? (result.httpStatus === 202 ? 202 : 200) : (result.status || 502)).json(result);
});

module.exports = router;
