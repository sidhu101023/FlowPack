const { getSupabaseClient, createUserScopedClient } = require('../supabaseClient');

async function requireSupabaseUser(req, res, next) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return res.status(401).json({ ok: false, error: 'A valid Supabase bearer token is required.' });
  try {
    const verifier = getSupabaseClient('anon');
    const { data, error } = await verifier.auth.getUser(match[1]);
    if (error || !data?.user?.id) return res.status(401).json({ ok: false, error: 'Authentication failed.' });
    req.authUserId = data.user.id;
    req.supabaseUserClient = createUserScopedClient(match[1]);
    return next();
  } catch (error) {
    const statusCode = error.statusCode || 503;
    return res.status(statusCode).json({ ok: false, error: statusCode === 401 ? error.message : 'Supabase authentication is unavailable.' });
  }
}

module.exports = { requireSupabaseUser };
