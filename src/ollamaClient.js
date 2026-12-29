const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_RETRIES = 1;

const SCHEMA_TYPE_MAP = Object.freeze({
  STRING: 'string',
  NUMBER: 'number',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
  NULL: 'null'
});

function positiveIntOrFallback(value, fallback, min = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function convertSchema(schema) {
  if (!isPlainObject(schema)) return schema;
  const converted = {};
  if (typeof schema.type === 'string') {
    const upper = schema.type.toUpperCase();
    converted.type = SCHEMA_TYPE_MAP[upper] || schema.type.toLowerCase();
  }
  if (typeof schema.description === 'string') converted.description = schema.description;
  if (Array.isArray(schema.enum)) converted.enum = schema.enum.slice();
  if (isPlainObject(schema.properties)) {
    converted.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, prop]) => [key, convertSchema(prop)])
    );
  }
  if (Array.isArray(schema.required)) {
    converted.required = schema.required.filter((item) => typeof item === 'string');
  }
  if (schema.items !== undefined) {
    converted.items = convertSchema(schema.items);
  }
  if (schema.nullable === true && typeof converted.type === 'string') {
    converted.type = [converted.type, 'null'];
  }
  return converted;
}

function convertToolDeclarations(tools) {
  if (!Array.isArray(tools) || !tools.length) return [];
  return tools.map((tool) => {
    if (tool?.type === 'function' && isPlainObject(tool.function) && typeof tool.function.name === 'string') {
      return {
        type: 'function',
        function: {
          name: tool.function.name,
          description: typeof tool.function.description === 'string' ? tool.function.description : '',
          parameters: tool.function.parameters ? convertSchema(tool.function.parameters) : { type: 'object', properties: {} }
        }
      };
    }
    if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
      throw new Error('Tool declaration must include a non-empty name.');
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters ? convertSchema(tool.parameters) : { type: 'object', properties: {} }
      }
    };
  });
}

function parseToolArguments(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Ollama returned invalid JSON tool call arguments.');
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Ollama tool call arguments must decode to a JSON object.');
    }
    return parsed;
  }
  if (isPlainObject(rawArgs)) return rawArgs;
  throw new Error('Ollama returned invalid tool call arguments.');
}

function serializeToolResponse(response) {
  if (typeof response === 'string') return response;
  try {
    return JSON.stringify(response ?? {});
  } catch {
    throw new Error('Tool response could not be serialized for Ollama.');
  }
}

function convertContentsToMessages(contents) {
  if (typeof contents === 'string') {
    return [{ role: 'user', content: contents }];
  }
  if (!Array.isArray(contents)) {
    throw new Error('Conversation contents must be an array.');
  }
  const messages = [];
  const pendingCallIds = new Map();
  for (const entry of contents) {
    if (!entry || typeof entry !== 'object') continue;
    const role = entry.role === 'model' ? 'assistant' : entry.role === 'system' ? 'system' : 'user';
    const parts = Array.isArray(entry.parts) ? entry.parts : [];
    const textParts = [];
    const toolCalls = [];
    const toolResponses = [];

    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text.length > 0 && !part.thought) {
        textParts.push(part.text);
      } else if (part.functionCall && typeof part.functionCall.name === 'string') {
        const fn = {
          name: part.functionCall.name,
          arguments: parseToolArguments(part.functionCall.args)
        };
        const call = { function: fn };
        if (typeof part.functionCall.id === 'string' && part.functionCall.id) {
          call.id = part.functionCall.id;
          const ids = pendingCallIds.get(fn.name) || [];
          ids.push(call.id);
          pendingCallIds.set(fn.name, ids);
        }
        toolCalls.push(call);
      } else if (part.functionResponse && typeof part.functionResponse.name === 'string') {
        const responseName = part.functionResponse.name;
        const ids = pendingCallIds.get(responseName) || [];
        const callId = typeof part.functionResponse.id === 'string' ? part.functionResponse.id : ids.shift();
        if (ids.length) pendingCallIds.set(responseName, ids); else pendingCallIds.delete(responseName);
        const toolMessage = {
          role: 'tool',
          name: responseName,
          tool_name: responseName,
          content: serializeToolResponse(part.functionResponse.response)
        };
        if (callId) toolMessage.tool_call_id = callId;
        toolResponses.push(toolMessage);
      }
    }

    if (toolResponses.length) {
      messages.push(...toolResponses);
    }

    if (toolCalls.length) {
      messages.push({
        role: 'assistant',
        content: textParts.join('\n'),
        tool_calls: toolCalls
      });
    } else if (textParts.length) {
      messages.push({
        role,
        content: textParts.join('\n')
      });
    }
  }
  return messages;
}

function normalizeOllamaResponse(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Ollama returned an empty or invalid response.');
  }
  if (payload.error) {
    throw new Error(String(payload.error));
  }
  const message = payload.message;
  if (!message || typeof message !== 'object') {
    throw new Error('Ollama returned an empty or invalid /api/chat response.');
  }
  const text = typeof message.content === 'string' ? message.content : '';
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const functionCalls = [];
  const parts = [];

  if (text) {
    parts.push({ text });
  }

  for (const rawCall of rawCalls) {
    const fn = rawCall?.function;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name) {
      throw new Error('Ollama returned a tool call without a valid function name.');
    }
    const args = parseToolArguments(fn.arguments);
    const call = { name, args };
    if (typeof rawCall?.id === 'string' && rawCall.id) {
      call.id = rawCall.id;
    }
    functionCalls.push(call);
    const functionCallPart = { name, args };
    if (call.id) functionCallPart.id = call.id;
    parts.push({ functionCall: functionCallPart });
  }

  if (!parts.length) {
    parts.push({ text: '' });
  }

  return {
    content: { role: 'model', parts },
    text,
    functionCalls,
    usage: {
      promptTokens: Number.isFinite(payload.prompt_eval_count) ? payload.prompt_eval_count : null,
      completionTokens: Number.isFinite(payload.eval_count) ? payload.eval_count : null,
      totalDuration: Number.isFinite(payload.total_duration) ? payload.total_duration : null
    }
  };
}

class OllamaClient {
  constructor(options = {}) {
    this.provider = 'ollama';
    this.providerLabel = 'Local Ollama';
    this.baseUrl = String(options.baseUrl ?? process.env.OLLAMA_URL ?? '').trim().replace(/\/+$/, '');
    this.model = String(options.model ?? process.env.OLLAMA_MODEL ?? '').trim();
    this.timeoutMs = positiveIntOrFallback(options.timeoutMs ?? process.env.OLLAMA_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1);
    this.retries = positiveIntOrFallback(options.retries ?? process.env.OLLAMA_RETRIES, DEFAULT_RETRIES, 0);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  assertConfigured() {
    if (!this.baseUrl) {
      throw new Error('Ollama base URL is missing. Set OLLAMA_URL in your .env file (e.g. http://localhost:11434) and restart FlowPack.');
    }
    let parsed;
    try {
      parsed = new URL(this.baseUrl);
    } catch {
      throw new Error(`Invalid OLLAMA_URL "${this.baseUrl}". Use a valid http:// or https:// URL.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported OLLAMA_URL protocol "${parsed.protocol}". Use http:// or https://.`);
    }
    if (!this.model) {
      throw new Error('Ollama model is not configured. Set OLLAMA_MODEL in your .env file (e.g. qwen3:8b) and restart FlowPack.');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('No HTTP fetch implementation is available for OllamaClient.');
    }
  }

  async generate(contents, tools = [], options = {}) {
    this.assertConfigured();
    const messages = convertContentsToMessages(contents);
    const ollamaTools = convertToolDeclarations(tools);
    const requestBody = {
      model: this.model,
      messages,
      stream: false
    };
    if (ollamaTools.length) {
      requestBody.tools = ollamaTools;
    }
    requestBody.options = {};
    if (Number.isFinite(options.temperature)) requestBody.options.temperature = options.temperature;
    if (Number.isInteger(options.maxTokens) && options.maxTokens > 0) requestBody.options.num_predict = options.maxTokens;

    const endpoint = `${this.baseUrl}/api/chat`;
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
          signal: controller.signal
        });
        if (!response.ok) {
          let detail = '';
          try {
            detail = (await response.text()).slice(0, 300);
          } catch {}
          const httpError = new Error(`Ollama API returned HTTP ${response.status}${detail ? `: ${detail}` : '.'}`);
          httpError.status = response.status;
          throw httpError;
        }
        let payload;
        try {
          payload = await response.json();
        } catch {
          throw new Error('Ollama returned invalid JSON from /api/chat.');
        }
        return normalizeOllamaResponse(payload);
      } catch (error) {
        if (error?.name === 'AbortError') {
          const timeoutError = new Error(`Ollama request timed out after ${this.timeoutMs}ms.`);
          timeoutError.code = 'OLLAMA_TIMEOUT';
          lastError = timeoutError;
        } else {
          lastError = error;
        }
        const status = Number(lastError?.status || lastError?.statusCode || 0);
        const retryable = status === 429 || status >= 500 || lastError?.code === 'OLLAMA_TIMEOUT' || /timeout|timed out|fetch failed|econnreset/i.test(lastError?.message || '');
        if (!retryable || attempt >= this.retries) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * (2 ** attempt), 4000)));
      } finally {
        clearTimeout(timer);
      }
    }

    const finalError = new Error(`Ollama request failed: ${lastError?.message || 'Unknown Ollama API error.'}`);
    if (lastError?.code === 'OLLAMA_TIMEOUT' || lastError?.code === 'TIMEOUT') finalError.code = 'TIMEOUT';
    else if (lastError?.code) finalError.code = lastError.code;
    if (lastError?.status) finalError.status = lastError.status;
    throw finalError;
  }
}

module.exports = {
  OllamaClient,
  convertSchema,
  convertToolDeclarations,
  convertContentsToMessages,
  normalizeOllamaResponse,
  parseToolArguments
};
