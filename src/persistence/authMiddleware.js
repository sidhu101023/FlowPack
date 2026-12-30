const { getSupabaseClient, createUserScopedClient } = require('../supabaseClient');

async function resolveSupabaseToken(header, deps = {}) {
  const match = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!match) {
    const err = new Error('A valid Supabase bearer token is required.');
    err.statusCode = 401;
    throw err;
  }
  const token = match[1].trim();
  if (!token) {
    const err = new Error('A valid Supabase bearer token is required.');
    err.statusCode = 401;
    throw err;
  }
  try {
    const verifier = deps.verifier || getSupabaseClient('anon');
    const { data, error } = await verifier.auth.getUser(token);
    if (error || !data?.user?.id) {
      const err = new Error('Authentication failed.');
      err.statusCode = 401;
      throw err;
    }
    const clientFactory = deps.createUserScopedClient || createUserScopedClient;
    return {
      userId: data.user.id,
      supabaseUserClient: clientFactory(token)
    };
  } catch (error) {
    if (error.statusCode === 401) throw error;
    const statusCode = error.statusCode || 503;
    const wrapped = new Error(statusCode === 401 ? error.message : 'Supabase authentication is unavailable.');
    wrapped.statusCode = statusCode;
    throw wrapped;
  }
}

async function requireSupabaseUser(req, res, next) {
  try {
    const { userId, supabaseUserClient } = await resolveSupabaseToken(req.get('authorization') || '');
    req.authUserId = userId;
    req.supabaseUserClient = supabaseUserClient;
    return next();
  } catch (error) {
    return res.status(error.statusCode || 503).json({ ok: false, error: error.message });
  }
}

function createOptionalSupabaseMiddleware(deps = {}) {
  return async function optionalSupabaseUser(req, res, next) {
    const header = req.get('authorization');
    if (!header) {
      req.authUserId = null;
      req.supabaseUserClient = null;
      return next();
    }
    try {
      const { userId, supabaseUserClient } = await resolveSupabaseToken(header, deps);
      req.authUserId = userId;
      req.supabaseUserClient = supabaseUserClient;
      return next();
    } catch (error) {
      return res.status(error.statusCode || 503).json({ ok: false, error: error.message });
    }
  };
}

const optionalSupabaseUser = createOptionalSupabaseMiddleware();

module.exports = {
  resolveSupabaseToken,
  requireSupabaseUser,
  optionalSupabaseUser,
  createOptionalSupabaseMiddleware
};
