const { z } = require('zod');

const UUID = z.string().uuid();
const STATUS = z.enum(['pending', 'planning', 'awaiting_approval', 'running', 'paused', 'retrying', 'completed', 'failed', 'cancelled']);
const PAGE = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).max(100000).default(0) }).strict();

class PersistenceError extends Error {
  constructor(message, statusCode = 500, code = 'PERSISTENCE_ERROR') {
    super(message); this.name = 'PersistenceError'; this.statusCode = statusCode; this.code = code;
  }
}

function parse(schema, value, label = 'Request') {
  const result = schema.safeParse(value);
  if (!result.success) throw new PersistenceError(`${label} validation failed.`, 400, 'VALIDATION_ERROR');
  return result.data;
}

function owner(userId) {
  const result = UUID.safeParse(userId);
  if (!result.success) throw new PersistenceError('Authenticated user identity is invalid.', 401, 'AUTH_REQUIRED');
  return result.data;
}

function assertSafeMetadata(value, depth = 0) {
  if (depth > 8) throw new PersistenceError('Metadata nesting exceeds the allowed depth.', 400, 'UNSAFE_METADATA');
  if (typeof value === 'string' && value.length > 4000) throw new PersistenceError('Metadata string exceeds the allowed size.', 400, 'UNSAFE_METADATA');
  if (Array.isArray(value)) {
    if (value.length > 100) throw new PersistenceError('Metadata array exceeds the allowed size.', 400, 'UNSAFE_METADATA');
    value.forEach((entry) => assertSafeMetadata(entry, depth + 1));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (/(^|[_-])(content|document_content|raw_text|text_body|bytes|base64|token|secret|password|api_key)([_-]|$)|access.?token|refresh.?token|document.?content|file.?bytes/i.test(key)) {
        throw new PersistenceError('Sensitive content or credentials cannot be stored in execution metadata.', 400, 'SENSITIVE_METADATA');
      }
      assertSafeMetadata(child, depth + 1);
    }
  }
  return value;
}

function safeTargetPath(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 1024 || !value.trim() || value.includes('\0') || value.includes('..') || /^[a-z]:/i.test(value) || value.startsWith('\\\\') || value.startsWith('//') || value.startsWith('/')) {
    throw new PersistenceError('target_path must be a workspace-relative identifier, not an absolute local path.', 400, 'INVALID_TARGET_PATH');
  }
  return value.trim();
}

function dbError(error, operation) {
  const code = String(error?.code || 'DATABASE_ERROR');
  const status = code === '23505' ? 409 : code === '23503' ? 400 : code.startsWith('PGRST116') ? 404 : 503;
  return new PersistenceError(`Supabase ${operation} failed (${code}).`, status, code);
}

async function runQuery(query, operation) {
  let result;
  try { result = await query; }
  catch { throw new PersistenceError(`Supabase ${operation} is unavailable.`, 503, 'SUPABASE_UNAVAILABLE'); }
  const { data, error, count } = result;
  if (error) throw dbError(error, operation);
  return { data, count };
}

function assertClient(client) {
  if (!client || typeof client.from !== 'function') throw new PersistenceError('An authenticated Supabase client is required.', 401, 'AUTH_REQUIRED');
}

module.exports = { UUID, STATUS, PAGE, PersistenceError, parse, owner, assertSafeMetadata, safeTargetPath, dbError, runQuery, assertClient };
