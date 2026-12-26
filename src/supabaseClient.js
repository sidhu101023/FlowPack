const { createClient } = require('@supabase/supabase-js');

const singletonClients = new Map();

function requiredConfig(role, env = process.env) {
  const missing = [];
  if (!env.SUPABASE_URL) missing.push('SUPABASE_URL');
  const keyName = role === 'service' ? 'SUPABASE_SERVICE_ROLE_KEY' : 'SUPABASE_ANON_KEY';
  if (!env[keyName]) missing.push(keyName);
  if (missing.length) {
    const error = new Error(`Supabase is not configured. Missing environment variable(s): ${missing.join(', ')}.`);
    error.code = 'SUPABASE_CONFIG_MISSING';
    error.statusCode = 503;
    throw error;
  }
  let url;
  try { url = new URL(env.SUPABASE_URL); }
  catch {
    const error = new Error('SUPABASE_URL must be a valid HTTP or HTTPS URL.');
    error.code = 'SUPABASE_URL_INVALID'; error.statusCode = 503; throw error;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    const error = new Error('SUPABASE_URL must be a valid HTTP or HTTPS project URL.');
    error.code = 'SUPABASE_URL_INVALID'; error.statusCode = 503; throw error;
  }
  return { url: url.toString().replace(/\/$/, ''), key: env[keyName] };
}

function createSupabaseClient(role = 'anon', env = process.env, options = {}) {
  if (!['anon', 'service'].includes(role)) throw new Error('Supabase client role must be anon or service.');
  const { url, key } = requiredConfig(role, env);
  const factory = options.createClient || createClient;
  return factory(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: options.global || {}
  });
}

function getSupabaseClient(role = 'anon') {
  if (!singletonClients.has(role)) singletonClients.set(role, createSupabaseClient(role));
  return singletonClients.get(role);
}

// A user-scoped client is intentionally isolated per request so JWT headers never leak between users.
function createUserScopedClient(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    const error = new Error('A Supabase access token is required.');
    error.code = 'AUTH_REQUIRED'; error.statusCode = 401; throw error;
  }
  return createSupabaseClient('anon', process.env, { global: { headers: { Authorization: `Bearer ${accessToken}` } } });
}

async function checkSupabaseConnection(client = null) {
  try {
    const activeClient = client || getSupabaseClient('anon');
    const { error } = await activeClient.from('profiles').select('id').limit(1);
    if (!error) return { configured: true, connected: true, schemaReady: true };
    if (['42P01', 'PGRST205'].includes(String(error.code || ''))) {
      return { configured: true, connected: true, schemaReady: false, status: 'migration_required' };
    }
    if (!error.code && /fetch failed|econnrefused|timeout|network/i.test(String(error.message || ''))) {
      return { configured: true, connected: false, schemaReady: false, errorCode: 'SUPABASE_UNREACHABLE' };
    }
    return { configured: true, connected: false, schemaReady: false, errorCode: String(error.code || 'SUPABASE_QUERY_FAILED') };
  } catch (error) {
    if (error.code === 'SUPABASE_CONFIG_MISSING' || error.code === 'SUPABASE_URL_INVALID') {
      return { configured: false, connected: false, schemaReady: false, missing: error.message.match(/SUPABASE_[A-Z_]+/g) || [] };
    }
    return { configured: true, connected: false, schemaReady: false, errorCode: 'SUPABASE_UNREACHABLE' };
  }
}

function resetClientCacheForTests() { singletonClients.clear(); }

module.exports = { requiredConfig, createSupabaseClient, getSupabaseClient, createUserScopedClient, checkSupabaseConnection, resetClientCacheForTests };
