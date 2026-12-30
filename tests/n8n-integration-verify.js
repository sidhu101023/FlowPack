const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const app = require('../server');
const { FILES, DATA_DIR } = require('../src/storage');
const {
  testConnection,
  listWorkflows,
  configureWorkflowWebhook,
  triggerWorkflowWebhook,
  getPublicStatus,
  DEFAULT_CONFIG_PATH,
} = require('../src/integrations/n8nClient');

const FAKE_SECRET = 'n8n_api_super_secret_test_key_987654321';

async function httpReq(baseUrl, method, urlPath, body = null) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function startMockN8nServer() {
  const receivedHeaders = [];
  const executionRecords = [];
  let executionApiFails = false;
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    receivedHeaders.push({ path: parsed.pathname, headers: req.headers });

    if (parsed.pathname === '/api/v1/workflows') {
      const apiKey = req.headers['x-n8n-api-key'];
      if (apiKey !== FAKE_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: `Unauthorized key ${apiKey || ''}` }));
      }
      const cursor = parsed.searchParams.get('cursor');
      const limit = Number(parsed.searchParams.get('limit') || '100');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (limit === 1) {
        return res.end(JSON.stringify({ data: [{ id: 'wf-1', name: 'College Sync', active: true }] }));
      }
      if (!cursor) {
        return res.end(JSON.stringify({
          data: [
            { id: 'wf-1', name: 'College Sync', active: true, updatedAt: '2026-12-29T00:00:00Z' },
            { id: 'wf-2', name: 'Digest Mailer', active: false, updatedAt: '2026-12-28T00:00:00Z' },
          ],
          nextCursor: 'page-2',
        }));
      }
      return res.end(JSON.stringify({
        data: [
          { id: 'wf-3', name: 'Slow Notifier', active: true, updatedAt: '2026-12-27T00:00:00Z' },
        ],
      }));
    }

    if (parsed.pathname === '/api/v1/executions') {
      if (req.headers['x-n8n-api-key'] !== FAKE_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Unauthorized' }));
      }
      if (executionApiFails) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Execution history unavailable.' }));
      }
      const workflowId = parsed.searchParams.get('workflowId');
      const data = executionRecords.filter((record) => !workflowId || record.workflowId === workflowId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data }));
    }

    if (parsed.pathname === '/webhook/college-sync') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Workflow was started', executionId: 'exec-101', echoed: body ? JSON.parse(body) : null }));
      });
      return undefined;
    }

    if (parsed.pathname === '/webhook/complete-sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, message: 'FlowPack successfully connected to n8n!', source: 'n8n', token: FAKE_SECRET }));
    }

    if (parsed.pathname === '/webhook/explicit-marker') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'completed', finished: true }));
    }

    if (parsed.pathname === '/webhook/malformed-json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"success": true,');
    }

    if (parsed.pathname === '/webhook/fail-execution') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, detail: 'Webhook response received.' }));
    }

    if (parsed.pathname === '/webhook/fail-400') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Invalid request.' }));
    }

    if (parsed.pathname === '/webhook/plain-200') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ received: true }));
    }

    if (parsed.pathname === '/webhook/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'completed' }));
        }
      }, 2500);
      return undefined;
    }

    if (parsed.pathname === '/webhook/fail-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: `Boom ${FAKE_SECRET}` }));
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ message: 'Not found' }));
  });

  return {
    server,
    receivedHeaders,
    executionRecords,
    setExecutionApiFails(value) { executionApiFails = Boolean(value); },
  };
}

async function run() {
  const backupEnv = {
    N8N_BASE_URL: process.env.N8N_BASE_URL,
    N8N_API_KEY: process.env.N8N_API_KEY,
    N8N_TIMEOUT_MS: process.env.N8N_TIMEOUT_MS,
  };
  const backupConfig = fs.existsSync(DEFAULT_CONFIG_PATH) ? fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8') : null;
  const backupLedger = fs.existsSync(FILES.auditLedger) ? fs.readFileSync(FILES.auditLedger, 'utf8') : null;
  const tmpConfig = path.join(DATA_DIR, `_n8n_test_config_${process.pid}.json`);

  const mock = startMockN8nServer();
  const fpServer = http.createServer(app);
  try {
    await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
    await new Promise((r) => fpServer.listen(0, '127.0.0.1', r));
    const n8nUrl = `http://127.0.0.1:${mock.server.address().port}`;
    const fpUrl = `http://127.0.0.1:${fpServer.address().port}`;

    // 1. Missing credentials
    {
      const st = getPublicStatus({ env: {}, configPath: tmpConfig });
      assert.strictEqual(st.configured, false);
      assert.strictEqual(st.apiKeyConfigured, false);
      const conn = await testConnection({ env: {}, configPath: tmpConfig });
      assert.strictEqual(conn.ok, false);
      assert.strictEqual(conn.code, 'N8N_NOT_CONFIGURED');
      const wfs = await listWorkflows({ env: {}, configPath: tmpConfig });
      assert.strictEqual(wfs.ok, false);
      assert.strictEqual(wfs.code, 'N8N_NOT_CONFIGURED');
      console.log('  PASS: 1. Missing credentials fail closed');
    }

    // 2. Invalid API key (401 + secret redaction)
    {
      const badKey = 'n8n_api_wrong_key_123456789';
      const conn = await testConnection({
        env: { N8N_BASE_URL: n8nUrl, N8N_API_KEY: badKey, N8N_TIMEOUT_MS: '3000' },
        configPath: tmpConfig,
      });
      assert.strictEqual(conn.ok, false);
      assert.strictEqual(conn.code, 'N8N_AUTH_FAILED');
      assert.ok(!JSON.stringify(conn).includes(badKey), 'API key must never appear in error response');
      console.log('  PASS: 2. Invalid API key rejected cleanly with secret redaction');
    }

    // 3. Server unavailable
    {
      const deadUrl = 'http://127.0.0.1:1';
      const conn = await testConnection({
        env: { N8N_BASE_URL: deadUrl, N8N_API_KEY: FAKE_SECRET, N8N_TIMEOUT_MS: '2000' },
        configPath: tmpConfig,
      });
      assert.strictEqual(conn.ok, false);
      assert.strictEqual(conn.code, 'N8N_UNREACHABLE');
      console.log('  PASS: 3. Unreachable server handled with N8N_UNREACHABLE');
    }

    // Configure live Express server env against mock n8n
    process.env.N8N_BASE_URL = n8nUrl;
    process.env.N8N_API_KEY = FAKE_SECRET;
    process.env.N8N_TIMEOUT_MS = '1200';
    if (fs.existsSync(DEFAULT_CONFIG_PATH)) fs.unlinkSync(DEFAULT_CONFIG_PATH);

    // 4. Successful connection + secret protection on /status and /test
    {
      const statusRes = await httpReq(fpUrl, 'GET', '/api/integrations/n8n/status');
      assert.strictEqual(statusRes.status, 200);
      assert.strictEqual(statusRes.json.status.configured, true);
      assert.strictEqual(statusRes.json.status.apiKeyConfigured, true);
      assert.ok(!statusRes.text.includes(FAKE_SECRET), 'Secret must never appear in /status');

      const testRes = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/test', {});
      assert.strictEqual(testRes.status, 200);
      assert.strictEqual(testRes.json.connected, true);
      assert.ok(!testRes.text.includes(FAKE_SECRET), 'Secret must never appear in /test');
      console.log('  PASS: 4. Successful connection and secret protection');
    }

    // 5. Workflow discovery (pagination across 2 pages)
    {
      const wfRes = await httpReq(fpUrl, 'GET', '/api/integrations/n8n/workflows');
      assert.strictEqual(wfRes.status, 200);
      assert.strictEqual(wfRes.json.count, 3);
      assert.deepStrictEqual(
        wfRes.json.workflows.map((w) => ({ id: w.id, active: w.active })),
        [
          { id: 'wf-1', active: true },
          { id: 'wf-2', active: false },
          { id: 'wf-3', active: true },
        ],
      );
      assert.ok(!wfRes.text.includes(FAKE_SECRET));
      console.log('  PASS: 5. Workflow discovery with pagination verified');
    }

    // 6. Webhook configuration validation (accept relative & same-origin; reject external & traversal)
    {
      const badExt = await httpReq(fpUrl, 'PUT', '/api/integrations/n8n/workflows/wf-1/webhook', {
        webhookPath: 'https://evil.example.com/hook',
      });
      assert.strictEqual(badExt.status, 400);

      const badTrav = await httpReq(fpUrl, 'PUT', '/api/integrations/n8n/workflows/wf-1/webhook', {
        webhookPath: 'webhook/../secret',
      });
      assert.strictEqual(badTrav.status, 400);

      const badKeyInBody = await httpReq(fpUrl, 'PUT', '/api/integrations/n8n/workflows/wf-1/webhook', {
        webhookPath: 'webhook/college-sync',
        apiKey: FAKE_SECRET,
      });
      assert.strictEqual(badKeyInBody.status, 400);

      const goodRel = await httpReq(fpUrl, 'PUT', '/api/integrations/n8n/workflows/wf-1/webhook', {
        webhookPath: 'webhook/college-sync',
        method: 'POST',
        workflowName: 'College Sync',
      });
      assert.strictEqual(goodRel.status, 200);

      const goodSameOrigin = configureWorkflowWebhook(
        'wf-2',
        { webhookPath: `${n8nUrl}/webhook/complete-sync`, method: 'POST', workflowName: 'Digest Mailer' },
        { env: process.env, configPath: DEFAULT_CONFIG_PATH, audit: false },
      );
      assert.strictEqual(goodSameOrigin.ok, true);
      assert.strictEqual(goodSameOrigin.webhook.webhookPath, 'webhook/complete-sync');
      console.log('  PASS: 6. Webhook configuration validation verified');
    }

    // 7. Triggering: confirmation required, arbitrary URL rejected, accepted vs completed vs response_received, no API key leaked to webhook
    {
      const noConfirm = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-1/trigger', { payload: { a: 1 } });
      assert.strictEqual(noConfirm.status, 400);
      assert.strictEqual(noConfirm.json.code, 'CONFIRMATION_REQUIRED');

      const arbUrl = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-1/trigger', {
        confirmed: true,
        webhookUrl: 'https://evil.example.com/steal',
      });
      assert.strictEqual(arbUrl.status, 400);
      assert.strictEqual(arbUrl.json.code, 'ARBITRARY_TARGET_REJECTED');

      const noHook = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-3/trigger', { confirmed: true });
      assert.strictEqual(noHook.status, 404);
      assert.strictEqual(noHook.json.code, 'WEBHOOK_NOT_CONFIGURED');

      // 202 "Workflow was started" -> executionStatus: 'accepted', executionCompleted: false
      const trigAccepted = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-1/trigger', {
        confirmed: true,
        payload: { folder: 'college' },
      });
      assert.strictEqual(trigAccepted.status, 202);
      assert.strictEqual(trigAccepted.json.executionStatus, 'accepted');
      assert.strictEqual(trigAccepted.json.executionCompleted, false);
      assert.strictEqual(trigAccepted.json.executionId, 'exec-101');

      const webhookHeaderEntry = mock.receivedHeaders.find((h) => h.path === '/webhook/college-sync');
      assert.ok(webhookHeaderEntry && !webhookHeaderEntry.headers['x-n8n-api-key'], 'API key must NOT be sent to webhook endpoints');

      // A normal webhook response is marked complete only when the n8n execution API confirms success.
      mock.executionRecords.push({
        id: 'exec-202', workflowId: 'wf-2', mode: 'webhook', status: 'success', finished: true,
        startedAt: new Date(Date.now() - 100).toISOString(), stoppedAt: new Date().toISOString(),
      });
      const trigDone = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-2/trigger', { confirmed: true });
      assert.strictEqual(trigDone.status, 200);
      assert.strictEqual(trigDone.json.executionStatus, 'completed');
      assert.strictEqual(trigDone.json.executionCompleted, true);
      assert.strictEqual(trigDone.json.executionVerified, true);
      assert.strictEqual(trigDone.json.requestStatus, 'response_received');
      assert.strictEqual(trigDone.json.executionId, 'exec-202');
      assert.ok(!trigDone.text.includes(FAKE_SECRET), 'Secret in webhook response must be redacted');

      // Response JSON markers alone are not evidence of an n8n execution.
      configureWorkflowWebhook('wf-2', { webhookPath: 'webhook/explicit-marker', method: 'POST' }, { env: process.env, audit: false });
      mock.executionRecords.length = 0;
      const trigMarkerOnly = await triggerWorkflowWebhook('wf-2', { confirmed: true }, { env: process.env, audit: false });
      assert.strictEqual(trigMarkerOnly.executionStatus, 'unknown');
      assert.strictEqual(trigMarkerOnly.executionCompleted, false);

      // A plain successful JSON response without an execution record stays unverified.
      configureWorkflowWebhook('wf-2', { webhookPath: 'webhook/plain-200', method: 'POST' }, { env: process.env, audit: false });
      const trigPlain = await triggerWorkflowWebhook('wf-2', { confirmed: true }, { env: process.env, audit: false });
      assert.strictEqual(trigPlain.executionStatus, 'unknown');
      assert.strictEqual(trigPlain.executionCompleted, false);

      mock.setExecutionApiFails(true);
      const trigApiUnavailable = await triggerWorkflowWebhook('wf-2', { confirmed: true }, { env: process.env, audit: false });
      mock.setExecutionApiFails(false);
      assert.strictEqual(trigApiUnavailable.executionStatus, 'unknown');
      assert.strictEqual(trigApiUnavailable.executionCompleted, false);
      assert.strictEqual(trigApiUnavailable.executionVerified, false);

      // Different or malformed response JSON does not block completion when n8n confirms success.
      configureWorkflowWebhook('wf-2', { webhookPath: 'webhook/malformed-json', method: 'POST' }, { env: process.env, audit: false });
      mock.executionRecords.push({
        id: 'exec-malformed', workflowId: 'wf-2', mode: 'webhook', status: 'success', finished: true,
        startedAt: new Date(Date.now() - 100).toISOString(), stoppedAt: new Date().toISOString(),
      });
      const trigMalformed = await triggerWorkflowWebhook('wf-2', { confirmed: true }, { env: process.env, audit: false });
      assert.strictEqual(trigMalformed.executionStatus, 'completed');
      assert.strictEqual(trigMalformed.executionCompleted, true);

      // A verified n8n execution failure wins over an HTTP 200 webhook response.
      configureWorkflowWebhook('wf-2', { webhookPath: 'webhook/fail-execution', method: 'POST' }, { env: process.env, audit: false });
      mock.executionRecords.length = 0;
      mock.executionRecords.push({
        id: 'exec-failed', workflowId: 'wf-2', mode: 'webhook', status: 'error', finished: true,
        startedAt: new Date(Date.now() - 100).toISOString(), stoppedAt: new Date().toISOString(),
      });
      const trigFailed = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-2/trigger', { confirmed: true });
      assert.strictEqual(trigFailed.status, 502);
      assert.strictEqual(trigFailed.json.executionStatus, 'failed');
      assert.strictEqual(trigFailed.json.executionCompleted, false);
      assert.strictEqual(trigFailed.json.executionId, 'exec-failed');
      console.log('  PASS: 7. Webhook response and verified execution outcome remain distinct; API key stays isolated');
    }

    // 8. Timeout & failure handling
    {
      configureWorkflowWebhook('wf-3', { webhookPath: 'webhook/slow', method: 'POST' }, { env: process.env, audit: false });
      const trigTimeout = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-3/trigger', { confirmed: true });
      assert.strictEqual(trigTimeout.status, 504);
      assert.strictEqual(trigTimeout.json.code, 'N8N_TIMEOUT');
      assert.strictEqual(trigTimeout.json.requestStatus, 'timed_out');
      assert.strictEqual(trigTimeout.json.executionStatus, 'unknown');
      assert.strictEqual(trigTimeout.json.executionCompleted, false);

      configureWorkflowWebhook('wf-3', { webhookPath: 'webhook/fail-500', method: 'POST' }, { env: process.env, audit: false });
      const trig500 = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-3/trigger', { confirmed: true });
      assert.strictEqual(trig500.status, 500);
      assert.strictEqual(trig500.json.requestStatus, 'http_error');
      assert.strictEqual(trig500.json.executionStatus, 'unknown');
      assert.strictEqual(trig500.json.executionCompleted, false);
      assert.ok(!trig500.text.includes(FAKE_SECRET), 'Secret in 500 body must be redacted');

      configureWorkflowWebhook('wf-3', { webhookPath: 'webhook/fail-400', method: 'POST' }, { env: process.env, audit: false });
      const trig400 = await httpReq(fpUrl, 'POST', '/api/integrations/n8n/workflows/wf-3/trigger', { confirmed: true });
      assert.strictEqual(trig400.status, 400);
      assert.strictEqual(trig400.json.requestStatus, 'http_error');
      assert.strictEqual(trig400.json.executionStatus, 'unknown');
      assert.strictEqual(trig400.json.executionCompleted, false);
      console.log('  PASS: 8. Timeout, HTTP 400/500, and unknown execution states verified');
    }

    // 9. Frontend renderN8n() smoke check via vm
    {
      const appJs = await (await fetch(`${fpUrl}/app.js`)).text();
      const htmlMap = {};
      const sandbox = {
        document: {
          addEventListener: () => {},
          getElementById: (id) => ({
            addEventListener: () => {},
            classList: { add: () => {}, remove: () => {}, toggle: () => {} },
            set innerHTML(v) { htmlMap[id] = v; },
            get innerHTML() { return htmlMap[id] || ''; },
          }),
          querySelectorAll: () => [],
        },
        window: { confirm: () => true },
        fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
        setInterval: () => 1,
        clearInterval: () => {},
        console, Date, Math, Number, String, Array, Object, JSON, encodeURIComponent, decodeURIComponent,
      };
      vm.runInNewContext(`${appJs}\nthis.__test = { state, renderN8n };`, sandbox);
      sandbox.__test.state.n8n.status = { configured: true, baseUrlValid: true, baseUrlOrigin: n8nUrl, apiKeyConfigured: true, timeoutMs: 1200 };
      sandbox.__test.state.n8n.workflows = [{ id: 'wf-1', name: 'College Sync', active: true, webhookConfigured: true, webhookPath: 'webhook/college-sync', webhookMethod: 'POST' }];
      sandbox.__test.state.n8n.selectedWorkflowId = 'wf-1';
      sandbox.__test.state.n8n.lastTriggerResult = { ok: true, executionStatus: 'accepted', executionCompleted: false, httpStatus: 202, message: 'Accepted asynchronously.' };
      sandbox.__test.renderN8n();
      const out = htmlMap['n8n-content'] || '';
      assert.ok(out.includes('Test Connection'));
      assert.ok(out.includes('Available Workflows'));
      assert.ok(out.includes('Trigger Workflow'));
      assert.ok(out.includes('College Sync'));
      assert.ok(out.includes('Execution completion not confirmed.'));
      assert.ok(!out.includes(FAKE_SECRET));
      console.log('  PASS: 9. Frontend n8n view renders cleanly without secrets');
    }

    // 10. Audit ledger contains no raw API key
    if (fs.existsSync(FILES.auditLedger)) {
      const ledgerText = fs.readFileSync(FILES.auditLedger, 'utf8');
      assert.ok(!ledgerText.includes(FAKE_SECRET), 'Audit ledger must not contain N8N_API_KEY');
      const n8nEvents = ledgerText.trim().split(/\r?\n/).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter((event) => event?.workflowId === 'wf-2');
      assert.ok(n8nEvents.some((event) => event.event === 'N8N_WEBHOOK_TRIGGERED'
        && event.executionStatus === 'completed' && event.executionCompleted === true
        && event.executionVerified === true && event.executionId === 'exec-202'));
      assert.ok(n8nEvents.some((event) => event.event === 'N8N_WEBHOOK_FAILED'
        && event.executionStatus === 'failed' && event.executionCompleted === false
        && event.executionId === 'exec-failed'));
    }
    console.log('  PASS: 10. Audit ledger secret check passed');
    console.log('\nn8n Integration Milestone 1 verification passed (10/10 tests).');
  } finally {
    await new Promise((r) => fpServer.close(r));
    await new Promise((r) => mock.server.close(r));
    if (fs.existsSync(tmpConfig)) fs.unlinkSync(tmpConfig);
    if (backupConfig !== null) fs.writeFileSync(DEFAULT_CONFIG_PATH, backupConfig, 'utf8');
    else if (fs.existsSync(DEFAULT_CONFIG_PATH)) fs.unlinkSync(DEFAULT_CONFIG_PATH);
    if (backupLedger !== null) fs.writeFileSync(FILES.auditLedger, backupLedger, 'utf8');
    for (const [k, v] of Object.entries(backupEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

run().catch((err) => {
  console.error('n8n integration verification failed:', err);
  process.exit(1);
});
