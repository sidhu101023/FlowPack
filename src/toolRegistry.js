class ToolRegistry {
  constructor() { this.tools = new Map(); }
  register(definition) {
    if (!definition || typeof definition.name !== 'string' || this.tools.has(definition.name)) throw new Error('Tool name must be unique.');
    if (!definition.schema || typeof definition.handler !== 'function') throw new Error(`Tool ${definition.name} needs a schema and handler.`);
    this.tools.set(definition.name, Object.freeze({ timeoutMs: 30000, executionLimit: 40, risk: 'low', approvalRequired: false, reversible: false, permissions: [], ...definition }));
    return this;
  }
  get(name) { return this.tools.get(name) || null; }
  list() { return [...this.tools.values()].map(({ handler, schema, ...metadata }) => metadata); }
  async execute(name, args, context = {}) {
    const tool = this.get(name);
    if (!tool) return { success: false, tool: String(name || 'unknown'), data: null, error: { code: 'UNKNOWN_TOOL', message: 'Tool is not registered.' }, metadata: {} };
    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) return { success: false, tool: name, data: null, error: { code: 'INVALID_ARGUMENTS', message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') }, metadata: {} };
    if (typeof context.checkPermission !== 'function') return { success: false, tool: name, data: null, error: { code: 'PERMISSION_CHECK_REQUIRED', message: 'Tool execution requires backend authorization.' }, metadata: {} };
    const permission = await context.checkPermission(tool.permissions, parsed.data);
    if (!permission?.allowed) return { success: false, tool: name, data: null, error: { code: 'PERMISSION_DENIED', message: permission?.message || permission?.reason || 'Permission denied.' }, metadata: {} };
    const risk = ['low', 'medium', 'high', 'critical'].includes(context.risk) ? context.risk : tool.risk;
    if ((tool.approvalRequired || context.requiresApproval || risk === 'high' || risk === 'critical') && context.approved !== true) {
      return { success: true, tool: name, data: { approval: { operation: name, reason: `This operation is classified as ${risk} risk.`, risk, affectedCount: context.affectedCount || 0, totalBytes: context.totalBytes || 0, paths: context.paths || [] } }, error: null, metadata: { risk, approvalRequired: true } };
    }
    const started = Date.now();
    try {
      let timer;
      let data;
      try {
        data = await Promise.race([
          Promise.resolve().then(() => tool.handler(parsed.data, context)),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Tool execution timed out.'), { code: 'TOOL_TIMEOUT' })), tool.timeoutMs); })
        ]);
      } finally { clearTimeout(timer); }
      let serialized;
      try { serialized = JSON.stringify(data); } catch { return { success: false, tool: name, data: null, error: { code: 'INVALID_TOOL_RESULT', message: 'Tool returned a non-serializable result.' }, metadata: { durationMs: Date.now() - started, risk } }; }
      if (Buffer.byteLength(serialized || '') > 2 * 1024 * 1024) return { success: false, tool: name, data: null, error: { code: 'TOOL_RESULT_TOO_LARGE', message: 'Tool result exceeded the response limit.' }, metadata: { durationMs: Date.now() - started, risk } };
      return { success: true, tool: name, data, error: null, metadata: { durationMs: Date.now() - started, risk } };
    } catch (error) {
      return { success: false, tool: name, data: null, error: { code: error.code || 'TOOL_FAILED', message: String(error.message || 'Tool operation failed.').slice(0, 500) }, metadata: { durationMs: Date.now() - started, risk } };
    }
  }
}

module.exports = { ToolRegistry };
