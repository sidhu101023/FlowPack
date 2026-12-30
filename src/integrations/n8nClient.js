const fs = require('fs');
const path = require('path');
const { DATA_DIR, ensureDataDir, appendAuditLedger } = require('../storage');

const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60000;
const MAX_WORKFLOW_PAGES = 10;
const ALLOWED_WEBHOOK_METHODS = new Set(['POST', 'GET']);
const DEFAULT_CONFIG_PATH = path.join(DATA_DIR, 'n8n_config.json');

function redactSecrets(text, apiKey = '') {
  let out = String(text || '');
  if (apiKey && typeof apiKey === 'string' && apiKey.trim().length > 0) {
    out = out.split(apiKey.trim()).join('[redacted]');
  }
  return out
    .replace(/(n8n_api_[A-Za-z0-9._-]{8,})/gi, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[redacted]')
    .slice(0, 500);
}

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, value: null, error: 'N8N_BASE_URL is not configured.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, value: null, error: 'N8N_BASE_URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, value: null, error: 'N8N_BASE_URL must use http or https.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, value: null, error: 'N8N_BASE_URL must not embed credentials.' };
  }
  if (parsed.search || parsed.hash) {
    return { valid: false, value: null, error: 'N8N_BASE_URL must not contain query parameters or fragments.' };
  }
  const normalized = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  return { valid: true, value: normalized, origin: parsed.origin, error: null };
}

function getConfig(env = process.env) {
  const rawBaseUrl = env.N8N_BASE_URL || '';
  const apiKey = typeof env.N8N_API_KEY === 'string' ? env.N8N_API_KEY.trim() : '';
  const rawTimeout = Number(env.N8N_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(Math.round(rawTimeout), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;
  const baseCheck = normalizeBaseUrl(rawBaseUrl);
  return {
    baseUrl: baseCheck.valid ? baseCheck.value : null,
    origin: baseCheck.valid ? baseCheck.origin : null,
    baseUrlValid: baseCheck.valid,
    baseUrlError: baseCheck.error,
    baseUrlConfigured: Boolean(rawBaseUrl.trim()),
    apiKey,
    apiKeyConfigured: Boolean(apiKey),
    configured: Boolean(baseCheck.valid && apiKey),
    timeoutMs,
  };
}

function readWebhookStore(configPath = DEFAULT_CONFIG_PATH) {
  ensureDataDir();
  if (!fs.existsSync(configPath)) return { webhooks: {} };
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return {
      webhooks: parsed && typeof parsed.webhooks === 'object' && !Array.isArray(parsed.webhooks)
        ? parsed.webhooks
        : {},
    };
  } catch {
    return { webhooks: {} };
  }
}

function writeWebhookStore(store, configPath = DEFAULT_CONFIG_PATH) {
  ensureDataDir();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ webhooks: store.webhooks || {} }, null, 2), 'utf8');
  fs.renameSync(tmpPath, configPath);
}

function validateWorkflowId(workflowId) {
  if (typeof workflowId !== 'string' || !workflowId.trim() || workflowId.length > 128) {
    return { valid: false, error: 'Invalid workflow ID.' };
  }
  const trimmed = workflowId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed) || trimmed.includes('..')) {
    return { valid: false, error: 'Workflow ID contains unsupported characters.' };
  }
  return { valid: true, value: trimmed };
}

function validateWebhookPath(rawInput, baseConfig) {
  if (typeof rawInput !== 'string' || !rawInput.trim() || rawInput.length > 512) {
    return { valid: false, error: 'Webhook path must be a non-empty string (max 512 chars).' };
  }
  const trimmed = rawInput.trim();
  if (/[\x00-\x1f\s\\]/.test(trimmed)) {
    return { valid: false, error: 'Webhook path must not contain whitespace, backslashes, or control characters.' };
  }
  if (trimmed.includes('..')) {
    return { valid: false, error: 'Webhook path must not contain traversal segments.' };
  }

  // If a full URL is provided, only accept it when its exact origin matches N8N_BASE_URL.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    if (!baseConfig.baseUrlValid) {
      return { valid: false, error: baseConfig.baseUrlError || 'Configure N8N_BASE_URL before setting webhook URLs.' };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { valid: false, error: 'Webhook URL is invalid.' };
    }
    if (parsed.origin !== baseConfig.origin) {
      return { valid: false, error: 'Webhook URL origin must match configured N8N_BASE_URL.' };
    }
    if (parsed.username || parsed.password || parsed.hash) {
      return { valid: false, error: 'Webhook URL must not contain embedded credentials or fragments.' };
    }
    const rel = parsed.pathname.replace(/^\/+/, '') + (parsed.search || '');
    if (!rel) return { valid: false, error: 'Webhook URL must include a path.' };
    return { valid: true, value: rel };
  }

  if (trimmed.startsWith('//')) {
    return { valid: false, error: 'Protocol-relative webhook URLs are not allowed.' };
  }
  const cleanRel = trimmed.replace(/^\/+/, '');
  if (!cleanRel) return { valid: false, error: 'Webhook path cannot be empty.' };
  return { valid: true, value: cleanRel };
}

function getPublicStatus(options = {}) {
  const cfg = getConfig(options.env || process.env);
  const store = readWebhookStore(options.configPath || DEFAULT_CONFIG_PATH);
  return {
    configured: cfg.configured,
    baseUrlConfigured: cfg.baseUrlConfigured,
    baseUrlValid: cfg.baseUrlValid,
    baseUrlError: cfg.baseUrlConfigured && !cfg.baseUrlValid ? cfg.baseUrlError : null,
    baseUrlOrigin: cfg.origin,
    apiKeyConfigured: cfg.apiKeyConfigured,
    timeoutMs: cfg.timeoutMs,
    configuredWebhookCount: Object.keys(store.webhooks).length,
  };
}

function classifyFetchError(err, cfg) {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
    return {
      code: 'N8N_TIMEOUT',
      status: 504,
      message: `n8n request timed out after ${cfg.timeoutMs} ms.`,
    };
  }
  const causeCode = err?.cause?.code || err?.code || '';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(causeCode) || /fetch failed/i.test(err?.message || '')) {
    return {
      code: 'N8N_UNREACHABLE',
      status: 502,
      message: 'Could not reach the configured n8n instance.',
    };
  }
  return {
    code: 'N8N_REQUEST_FAILED',
    status: 502,
    message: redactSecrets(err?.message || 'n8n request failed.', cfg.apiKey),
  };
}

async function fetchWithTimeout(url, fetchOptions, timeoutMs, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...fetchOptions, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readSafeBody(response, apiKey) {
  const text = await response.text();
  const trimmed = text.trim();
  if (!trimmed) return { isJson: false, json: null, text: '' };
  try {
    return { isJson: true, json: JSON.parse(trimmed), text: redactSecrets(trimmed, apiKey) };
  } catch {
    return { isJson: false, json: null, text: redactSecrets(trimmed, apiKey) };
  }
}

function sanitizeJsonResponse(value, apiKey, depth = 0) {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return redactSecrets(value, apiKey);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeJsonResponse(item, apiKey, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(api[_-]?key|authorization|token|secret|password|x-n8n-api-key)$/i.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = sanitizeJsonResponse(v, apiKey, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function ensureConfigured(cfg) {
  if (!cfg.baseUrlValid) {
    return {
      ok: false,
      code: 'N8N_NOT_CONFIGURED',
      status: 503,
      message: cfg.baseUrlError || 'N8N_BASE_URL is not configured.',
    };
  }
  if (!cfg.apiKeyConfigured) {
    return {
      ok: false,
      code: 'N8N_NOT_CONFIGURED',
      status: 503,
      message: 'N8N_API_KEY is not configured in backend environment variables.',
    };
  }
  return null;
}

async function n8nApiGet(endpointPath, cfg, fetchImpl = fetch) {
  const url = `${cfg.baseUrl}${endpointPath}`;
  let response;
  try {
    response = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-N8N-API-KEY': cfg.apiKey,
        },
      },
      cfg.timeoutMs,
      fetchImpl,
    );
  } catch (err) {
    const mapped = classifyFetchError(err, cfg);
    return { ok: false, ...mapped };
  }

  const body = await readSafeBody(response, cfg.apiKey);
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'N8N_AUTH_FAILED',
      status: 401,
      message: 'n8n rejected the configured API key.',
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'N8N_API_ERROR',
      status: response.status >= 400 && response.status < 600 ? response.status : 502,
      message: body.json?.message
        ? redactSecrets(body.json.message, cfg.apiKey)
        : `n8n API returned HTTP ${response.status}.`,
    };
  }
  if (!body.isJson || !body.json || typeof body.json !== 'object') {
    return {
      ok: false,
      code: 'N8N_INVALID_RESPONSE',
      status: 502,
      message: 'n8n API returned a non-JSON response.',
    };
  }
  return { ok: true, status: response.status, data: body.json };
}

async function testConnection(options = {}) {
  const cfg = getConfig(options.env || process.env);
  const notReady = ensureConfigured(cfg);
  if (notReady) return { ...notReady, connected: false };

  const startedAt = Date.now();
  const res = await n8nApiGet('/api/v1/workflows?limit=1', cfg, options.fetchImpl || fetch);
  const latencyMs = Date.now() - startedAt;
  if (!res.ok) {
    return { ...res, connected: false, latencyMs };
  }
  const list = Array.isArray(res.data.data) ? res.data.data : [];
  return {
    ok: true,
    connected: true,
    status: res.status,
    latencyMs,
    baseUrlOrigin: cfg.origin,
    workflowSampleCount: list.length,
    message: 'Connected to n8n instance.',
  };
}

async function listWorkflows(options = {}) {
  const cfg = getConfig(options.env || process.env);
  const notReady = ensureConfigured(cfg);
  if (notReady) return { ...notReady, workflows: [] };

  const store = readWebhookStore(options.configPath || DEFAULT_CONFIG_PATH);
  const fetchImpl = options.fetchImpl || fetch;
  const collected = [];
  let cursor = null;

  for (let page = 0; page < MAX_WORKFLOW_PAGES; page += 1) {
    const query = cursor
      ? `/api/v1/workflows?limit=100&cursor=${encodeURIComponent(cursor)}`
      : '/api/v1/workflows?limit=100';
    const res = await n8nApiGet(query, cfg, fetchImpl);
    if (!res.ok) return { ...res, workflows: [] };

    const items = Array.isArray(res.data.data) ? res.data.data : [];
    for (const item of items) {
      const id = item?.id !== undefined && item?.id !== null ? String(item.id) : '';
      if (!id) continue;
      const hook = store.webhooks[id] || null;
      collected.push({
        id,
        name: String(item.name || 'Untitled workflow'),
        active: Boolean(item.active),
        createdAt: item.createdAt || null,
        updatedAt: item.updatedAt || null,
        webhookConfigured: Boolean(hook),
        webhookPath: hook ? hook.webhookPath : null,
        webhookMethod: hook ? hook.method : 'POST',
      });
    }

    cursor = typeof res.data.nextCursor === 'string' && res.data.nextCursor ? res.data.nextCursor : null;
    if (!cursor) break;
  }

  return {
    ok: true,
    workflows: collected,
    truncated: Boolean(cursor),
    count: collected.length,
  };
}

function configureWorkflowWebhook(workflowId, input = {}, options = {}) {
  const idCheck = validateWorkflowId(workflowId);
  if (!idCheck.valid) return { ok: false, code: 'INVALID_WORKFLOW_ID', status: 400, message: idCheck.error };

  const cfg = getConfig(options.env || process.env);
  const pathCheck = validateWebhookPath(input.webhookPath, cfg);
  if (!pathCheck.valid) return { ok: false, code: 'INVALID_WEBHOOK_PATH', status: 400, message: pathCheck.error };

  const method = String(input.method || 'POST').trim().toUpperCase();
  if (!ALLOWED_WEBHOOK_METHODS.has(method)) {
    return { ok: false, code: 'INVALID_WEBHOOK_METHOD', status: 400, message: 'Webhook method must be POST or GET.' };
  }

  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const store = readWebhookStore(configPath);
  const entry = {
    workflowId: idCheck.value,
    workflowName: typeof input.workflowName === 'string' ? input.workflowName.trim().slice(0, 160) : '',
    webhookPath: pathCheck.value,
    method,
    configuredAt: new Date().toISOString(),
  };
  store.webhooks[idCheck.value] = entry;
  writeWebhookStore(store, configPath);

  if (options.audit !== false) {
    appendAuditLedger({
      event: 'N8N_WEBHOOK_CONFIGURED',
      workflowId: idCheck.value,
      webhookPath: entry.webhookPath,
      method: entry.method,
    });
  }
  return { ok: true, webhook: entry };
}

function removeWorkflowWebhook(workflowId, options = {}) {
  const idCheck = validateWorkflowId(workflowId);
  if (!idCheck.valid) return { ok: false, code: 'INVALID_WORKFLOW_ID', status: 400, message: idCheck.error };
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const store = readWebhookStore(configPath);
  const existed = Boolean(store.webhooks[idCheck.value]);
  delete store.webhooks[idCheck.value];
  writeWebhookStore(store, configPath);
  return { ok: true, removed: existed, workflowId: idCheck.value };
}

function executionRecordOutcome(record) {
  if (!record || typeof record !== 'object') return null;
  const status = String(record.status || '').toLowerCase();
  if (status === 'success' && record.finished === true) {
    return { executionStatus: 'completed', executionCompleted: true };
  }
  if (['error', 'crashed', 'canceled', 'cancelled'].includes(status)) {
    return { executionStatus: 'failed', executionCompleted: false };
  }
  if (['new', 'running', 'waiting'].includes(status) || record.finished === false) {
    return { executionStatus: 'accepted', executionCompleted: false };
  }
  return { executionStatus: 'unknown', executionCompleted: false };
}

function selectWebhookExecution(records, { workflowId, responseExecutionId, triggerStartedAt, lookupAt }) {
  if (!Array.isArray(records)) return null;
  const expectedId = responseExecutionId ? String(responseExecutionId) : '';
  if (expectedId) {
    const exact = records.find((record) => String(record?.id || '') === expectedId);
    if (exact && (!exact.workflowId || String(exact.workflowId) === workflowId)) return exact;
  }

  const minStartedAt = triggerStartedAt - 2000;
  const maxStartedAt = lookupAt + 2000;
  const candidates = records.filter((record) => {
    if (!record || (record.workflowId && String(record.workflowId) !== workflowId)) return false;
    if (record.mode && String(record.mode).toLowerCase() !== 'webhook') return false;
    const startedAt = Date.parse(record.startedAt || '');
    return Number.isFinite(startedAt) && startedAt >= minStartedAt && startedAt <= maxStartedAt;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

async function findWebhookExecution(workflowId, responseExecutionId, triggerStartedAt, cfg, fetchImpl = fetch) {
  if (!cfg.apiKeyConfigured) return null;
  const endpoint = `/api/v1/executions?workflowId=${encodeURIComponent(workflowId)}&limit=100`;
  // n8n may persist the execution record just after returning the webhook response.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lookupAt = Date.now();
    const result = await n8nApiGet(endpoint, cfg, fetchImpl);
    if (!result.ok) return null;
    const record = selectWebhookExecution(result.data.data, {
      workflowId,
      responseExecutionId,
      triggerStartedAt,
      lookupAt,
    });
    if (record) return record;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function classifyWebhookExecutionOutcome(httpStatus, executionRecord = null) {
  const requestStatus = httpStatus === 202
    ? 'accepted'
    : (httpStatus >= 200 && httpStatus < 300 ? 'response_received' : 'http_error');
  const verified = executionRecordOutcome(executionRecord);
  if (verified) {
    return {
      ...verified,
      requestStatus,
      executionVerified: verified.executionStatus !== 'unknown',
      summary: verified.executionStatus === 'completed'
        ? 'n8n execution history confirms successful completion.'
        : (verified.executionStatus === 'failed'
          ? 'n8n execution history confirms that the workflow failed.'
          : 'n8n execution is still running or its final status is not available.'),
    };
  }
  if (httpStatus === 202) {
    return {
      requestStatus,
      executionStatus: 'accepted',
      executionCompleted: false,
      executionVerified: false,
      summary: 'Webhook request accepted by n8n; execution completion is not verified.',
    };
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    return {
      requestStatus,
      executionStatus: 'unknown',
      executionCompleted: false,
      executionVerified: false,
      summary: `Webhook responded with HTTP ${httpStatus}; n8n execution completion could not be verified.`,
    };
  }
  return {
    requestStatus,
    executionStatus: 'unknown',
    executionCompleted: false,
    executionVerified: false,
    summary: `Webhook returned HTTP ${httpStatus}; workflow execution status is unverified.`,
  };
}

async function triggerWorkflowWebhook(workflowId, { confirmed = false, payload = {} } = {}, options = {}) {
  const idCheck = validateWorkflowId(workflowId);
  if (!idCheck.valid) return { ok: false, code: 'INVALID_WORKFLOW_ID', status: 400, message: idCheck.error };

  if (confirmed !== true) {
    return {
      ok: false,
      code: 'CONFIRMATION_REQUIRED',
      status: 400,
      message: 'Explicit user confirmation (confirmed: true) is required before triggering an n8n workflow.',
    };
  }

  const cfg = getConfig(options.env || process.env);
  if (!cfg.baseUrlValid) {
    return {
      ok: false,
      code: 'N8N_NOT_CONFIGURED',
      status: 503,
      message: cfg.baseUrlError || 'N8N_BASE_URL is not configured.',
    };
  }

  const store = readWebhookStore(options.configPath || DEFAULT_CONFIG_PATH);
  const hook = store.webhooks[idCheck.value];
  if (!hook) {
    return {
      ok: false,
      code: 'WEBHOOK_NOT_CONFIGURED',
      status: 404,
      message: `No webhook trigger is configured for workflow "${idCheck.value}". Configure a webhook path first.`,
    };
  }

  const recheck = validateWebhookPath(hook.webhookPath, cfg);
  if (!recheck.valid) {
    return {
      ok: false,
      code: 'INVALID_WEBHOOK_PATH',
      status: 400,
      message: recheck.error,
    };
  }

  let validatedPayload = {};
  if (payload !== undefined && payload !== null) {
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        status: 400,
        message: 'Webhook trigger payload must be a JSON object.',
      };
    }
    validatedPayload = payload;
  }

  const targetUrl = `${cfg.baseUrl}/${recheck.value}`;
  const method = ALLOWED_WEBHOOK_METHODS.has(hook.method) ? hook.method : 'POST';
  const fetchImpl = options.fetchImpl || fetch;
  const startedAt = Date.now();

  let response;
  try {
    // Deliberately do NOT attach X-N8N-API-KEY to webhook triggers.
    const fetchOpts = method === 'GET'
      ? { method: 'GET', headers: { Accept: 'application/json' } }
      : {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(validatedPayload),
        };
    response = await fetchWithTimeout(targetUrl, fetchOpts, cfg.timeoutMs, fetchImpl);
  } catch (err) {
    const mapped = classifyFetchError(err, cfg);
    const executionRecord = await findWebhookExecution(idCheck.value, null, startedAt, cfg, fetchImpl);
    const outcome = classifyWebhookExecutionOutcome(0, executionRecord);
    if (options.audit !== false) {
      appendAuditLedger({
        event: 'N8N_WEBHOOK_FAILED',
        workflowId: idCheck.value,
        code: mapped.code,
        requestStatus: 'timed_out',
        executionStatus: outcome.executionStatus,
        executionCompleted: outcome.executionCompleted,
        executionId: executionRecord?.id ? String(executionRecord.id) : null,
        durationMs: Date.now() - startedAt,
      });
    }
    return {
      ok: false,
      requestStatus: 'timed_out',
      executionStatus: outcome.executionStatus,
      executionCompleted: outcome.executionCompleted,
      executionVerified: outcome.executionVerified,
      workflowId: idCheck.value,
      executionId: executionRecord?.id ? String(executionRecord.id) : null,
      ...mapped,
      durationMs: Date.now() - startedAt,
    };
  }

  const durationMs = Date.now() - startedAt;
  const parsedBody = await readSafeBody(response, cfg.apiKey);
  const safeResponse = parsedBody.isJson
    ? sanitizeJsonResponse(parsedBody.json, cfg.apiKey)
    : parsedBody.text;

  const responseExecutionId = typeof parsedBody.json?.executionId === 'string'
    || typeof parsedBody.json?.executionId === 'number'
    ? String(parsedBody.json.executionId)
    : null;
  const executionRecord = await findWebhookExecution(idCheck.value, responseExecutionId, startedAt, cfg, fetchImpl);
  const outcome = classifyWebhookExecutionOutcome(response.status, executionRecord);
  const executionId = executionRecord?.id
    ? String(executionRecord.id)
    : (responseExecutionId || (parsedBody.json?.id !== undefined ? String(parsedBody.json.id) : null));

  if (!response.ok) {
    if (options.audit !== false) {
      appendAuditLedger({
        event: 'N8N_WEBHOOK_FAILED',
        workflowId: idCheck.value,
        httpStatus: response.status,
        requestStatus: outcome.requestStatus,
        executionStatus: outcome.executionStatus,
        executionCompleted: outcome.executionCompleted,
        executionId,
        durationMs,
      });
    }
    return {
      ok: false,
      code: 'N8N_WEBHOOK_HTTP_ERROR',
      status: response.status >= 400 && response.status < 600 ? response.status : 502,
      requestStatus: outcome.requestStatus,
      executionStatus: outcome.executionStatus,
      executionCompleted: outcome.executionCompleted,
      executionVerified: outcome.executionVerified,
      workflowId: idCheck.value,
      executionId,
      httpStatus: response.status,
      durationMs,
      message: outcome.summary,
      response: safeResponse,
    };
  }

  if (options.audit !== false) {
    appendAuditLedger({
      event: outcome.executionStatus === 'failed' ? 'N8N_WEBHOOK_FAILED' : 'N8N_WEBHOOK_TRIGGERED',
      workflowId: idCheck.value,
      httpStatus: response.status,
      requestStatus: outcome.requestStatus,
      executionStatus: outcome.executionStatus,
      executionCompleted: outcome.executionCompleted,
      executionVerified: outcome.executionVerified,
      executionId: executionId ? String(executionId) : null,
      durationMs,
    });
  }

  return {
    ok: response.ok && outcome.executionStatus !== 'failed',
    workflowId: idCheck.value,
    httpStatus: response.status,
    durationMs,
    requestStatus: outcome.requestStatus,
    executionStatus: outcome.executionStatus,
    executionCompleted: outcome.executionCompleted,
    executionVerified: outcome.executionVerified,
    executionId: executionId ? String(executionId) : null,
    message: outcome.summary,
    response: safeResponse,
    triggeredAt: new Date().toISOString(),
  };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  getConfig,
  getPublicStatus,
  testConnection,
  listWorkflows,
  configureWorkflowWebhook,
  removeWorkflowWebhook,
  triggerWorkflowWebhook,
  normalizeBaseUrl,
  validateWebhookPath,
  redactSecrets,
};
