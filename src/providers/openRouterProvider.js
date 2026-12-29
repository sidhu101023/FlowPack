class OpenRouterProvider {
  constructor(options = {}) { this.fetch = options.fetch || globalThis.fetch; this.apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY ?? ''; this.timeoutMs = Number(options.timeoutMs || process.env.OPENROUTER_TIMEOUT_MS || 120000); }
  resolveApiKey(model) { return model.apiKeyEnv ? (model.apiKey || process.env[model.apiKeyEnv] || '') : (model.apiKey || this.apiKey || ''); }
  safeValue(value, apiKey, depth = 0, includeReasoning = false) {
    if (depth > 5 || value === null || value === undefined) return value ?? null;
    if (typeof value === 'string') return value.replaceAll(apiKey, '[redacted]').replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [redacted]').slice(0, 4000);
    if (Array.isArray(value)) return value.slice(0, 30).map((item) => this.safeValue(item, apiKey, depth + 1, includeReasoning));
    if (typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([key]) => !/(?:api.?key|authorization|token|secret|credential)/i.test(key) && (includeReasoning || !/(?:reasoning|thought)/i.test(key))).slice(0, 50).map(([key, item]) => [key, this.safeValue(item, apiKey, depth + 1, includeReasoning)]));
    }
    return value;
  }
  responseHeaders(response) {
    const names = ['retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-openrouter-provider', 'x-openrouter-model', 'x-request-id'];
    return Object.fromEntries(names.map((name) => [name, response.headers?.get?.(name) || null]).filter(([, value]) => value !== null));
  }
  async readBody(response) {
    try {
      const text = await response.text();
      if (!text) return null;
      try { return JSON.parse(text); }
      catch { return { text }; }
    } catch {
      try { return await response.json(); }
      catch { return null; }
    }
  }
  makeHttpError(response, body, apiKey, requestDurationMs, includeReasoning = false) {
    const status = Number(response.status);
    const bodyError = body?.error && typeof body.error === 'object' ? body.error : body;
    const code = status === 401 ? 'AUTHENTICATION_FAILED' : status === 402 ? 'PAYMENT_REQUIRED' : status === 429 ? 'RATE_LIMITED' : status === 404 ? 'MODEL_NOT_FOUND' : status === 403 ? 'PROVIDER_RESTRICTION' : status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'HTTP_ERROR';
    const message = typeof bodyError?.message === 'string' ? bodyError.message : code === 'AUTHENTICATION_FAILED' ? 'OpenRouter rejected the API key.' : code === 'PAYMENT_REQUIRED' ? 'OpenRouter reports an account or credit issue.' : code === 'RATE_LIMITED' ? 'OpenRouter rate limit reached.' : `OpenRouter request failed (${status}).`;
    const headers = this.responseHeaders(response);
    const metadata = bodyError?.metadata ?? body?.metadata ?? null;
    const provider = metadata?.provider_name || metadata?.provider || body?.provider_name || headers['x-openrouter-provider'] || null;
    const error = new Error(this.safeValue(message, apiKey));
    error.code = code;
    error.status = status;
    error.details = {
      httpStatus: status,
      requestDurationMs,
      retryAfter: headers['retry-after'] || null,
      provider,
      headers,
      metadata: this.safeValue(metadata, apiKey, 0, includeReasoning),
      responseBody: this.safeValue(body, apiKey, 0, includeReasoning)
    };
    return error;
  }
  async request(model, prompt, options = {}) {
    const apiKey = this.resolveApiKey(model);
    if (!apiKey) { const error = new Error(`${model.apiKeyEnv || 'OPENROUTER_API_KEY'} is not configured.`); error.code = 'NOT_CONFIGURED'; throw error; }
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), options.timeoutMs || this.timeoutMs);
    const startedAt = Date.now();
    let response = null;
    let responseBody = null;
    const body = { model: model.modelName, messages: Array.isArray(options.messages) ? options.messages : [{ role: 'user', content: prompt }] };
    if (Number.isFinite(options.temperature)) body.temperature = options.temperature;
    if (Number.isInteger(options.maxTokens) && options.maxTokens > 0) body.max_tokens = options.maxTokens;
    if (options.reasoning && typeof options.reasoning === 'object') body.reasoning = options.reasoning;
    else if (model.id === 'cloud-nemotron-lightning') body.reasoning = { effort: 'none' };
    if (Array.isArray(options.tools) && options.tools.length) { body.tools = options.tools; body.tool_choice = 'auto'; }
    try {
      response = await this.fetch(`${model.baseUrl.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'http://localhost', 'X-Title': 'FlowPack' }, body: JSON.stringify(body), signal: controller.signal });
      responseBody = await this.readBody(response);
      if (!response.ok) {
        throw this.makeHttpError(response, responseBody, apiKey, Date.now() - startedAt, options.captureReasoning === true);
      }
      const choice = responseBody?.choices?.[0];
      const message = choice?.message;
      const content = message?.content;
      const toolCalls = (Array.isArray(message?.tool_calls) ? message.tool_calls : []).map((call) => ({
        id: typeof call?.id === 'string' ? call.id : undefined,
        name: String(call?.function?.name || ''),
        args: typeof call?.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : (call?.function?.arguments || {})
      })).filter((call) => call.name);
      const finishReason = choice?.finish_reason;
      const hasText = typeof content === 'string' && content.trim().length > 0;
      const validToolCall = toolCalls.length > 0 && finishReason === 'tool_calls';
      if ((!hasText && !validToolCall) || (!toolCalls.length && finishReason !== 'stop')) {
        const invalid = new Error('OpenRouter returned no usable final response or did not complete successfully.');
        invalid.code = 'INVALID_RESPONSE';
        invalid.status = response.status;
        invalid.details = { httpStatus: response.status, requestDurationMs: Date.now() - startedAt, finishReason: finishReason ?? null, headers: this.responseHeaders(response), provider: responseBody?.provider || response.headers?.get?.('x-openrouter-provider') || null, responseBody: this.safeValue(responseBody, apiKey, 0, options.captureReasoning === true) };
        throw invalid;
      }
      return { response: hasText ? content : '', toolCalls, message, reasoningDetails: message?.reasoning_details ?? null, finishReason, usage: responseBody.usage || null, httpStatus: response.status, provider: responseBody?.provider || response.headers?.get?.('x-openrouter-provider') || null, requestDurationMs: Date.now() - startedAt };
    } catch (error) {
      if (error?.name === 'AbortError') { const timeout = new Error(`OpenRouter request timed out after ${options.timeoutMs || this.timeoutMs}ms.`); timeout.code = 'TIMEOUT'; throw timeout; }
      if (error?.code && response) throw error;
      if (response) {
        const responseError = new Error(this.safeValue(error?.message || 'OpenRouter response parsing failed.', apiKey));
        responseError.code = 'INVALID_RESPONSE';
        responseError.status = response.status;
        responseError.details = { httpStatus: response.status, requestDurationMs: Date.now() - startedAt, headers: this.responseHeaders(response), responseBody: this.safeValue(responseBody, apiKey, 0, options.captureReasoning === true) };
        throw responseError;
      }
      const networkCode = String(error?.cause?.code || error?.code || '').trim();
      if (networkCode) {
        const networkError = new Error(`OpenRouter network request failed (${networkCode}).`);
        networkError.code = networkCode === 'UND_ERR_CONNECT_TIMEOUT' || networkCode === 'ETIMEDOUT' ? 'TIMEOUT' : 'NETWORK_ERROR';
        networkError.details = { httpStatus: null, requestDurationMs: Date.now() - startedAt, networkCode, networkErrorName: error?.name || null, networkMessage: this.safeValue(error?.cause?.message || error?.message || '', apiKey) };
        throw networkError;
      }
      const networkError = new Error(`OpenRouter provider is unavailable before an HTTP response (${error?.name || 'network error'}).`);
      networkError.code = 'NETWORK_ERROR';
      networkError.details = { httpStatus: null, requestDurationMs: Date.now() - startedAt, networkCode: null, networkErrorName: error?.name || null, networkMessage: this.safeValue(error?.cause?.message || error?.message || '', apiKey) };
      throw networkError;
    } finally { clearTimeout(timer); }
  }
  async checkKey(model) {
    const apiKey = this.resolveApiKey(model);
    if (!apiKey) return { success: false, error: { code: 'NOT_CONFIGURED', message: `${model.apiKeyEnv || 'OPENROUTER_API_KEY'} is not configured.` } };
    const controller = new AbortController(); const startedAt = Date.now(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${model.baseUrl.replace(/\/+$/, '')}/key`, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, signal: controller.signal });
      const body = await this.readBody(response);
      if (!response.ok) {
        const error = this.makeHttpError(response, body, apiKey, Date.now() - startedAt);
        return { success: false, httpStatus: response.status, latencyMs: Date.now() - startedAt, error: { code: error.code, message: error.message, details: error.details } };
      }
      const info = body?.data || body || {};
      return { success: true, httpStatus: response.status, latencyMs: Date.now() - startedAt, keyInfo: this.safeValue({ usage: info.usage, limit: info.limit, limit_remaining: info.limit_remaining, is_free_tier: info.is_free_tier, rate_limit: info.rate_limit }, apiKey) };
    } catch (error) {
      const networkCode = String(error?.cause?.code || '').trim();
      const code = error?.name === 'AbortError' ? 'TIMEOUT' : error.code || (networkCode === 'ETIMEDOUT' || networkCode === 'UND_ERR_CONNECT_TIMEOUT' ? 'TIMEOUT' : 'NETWORK_ERROR');
      return { success: false, httpStatus: null, latencyMs: Date.now() - startedAt, error: { code, message: error?.name === 'AbortError' ? `OpenRouter key check timed out after ${this.timeoutMs}ms.` : error.message, details: error.details || { httpStatus: null, requestDurationMs: Date.now() - startedAt, networkCode: networkCode || null, networkErrorName: error?.name || null } } };
    } finally { clearTimeout(timer); }
  }
  async checkAvailability(model) {
    const apiKey = this.resolveApiKey(model);
    return !apiKey ? { connectionStatus: 'not_configured', availabilityStatus: 'not_configured' } : { connectionStatus: model.modelName ? 'configured' : 'not_configured', availabilityStatus: model.modelName ? 'unknown' : 'not_configured' };
  }
  async generate(model, prompt, options) { return this.request(model, prompt, options); }
  async test(model, options = {}) { return this.generate(model, options.prompt || 'Explain what FlowPack is in two sentences.', options); }
}
module.exports = { OpenRouterProvider };
