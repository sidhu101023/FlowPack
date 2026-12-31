'use strict';

const crypto = require('crypto');
const express = require('express');
const { getSupabaseClient, createUserScopedClient } = require('../supabaseClient');
const { parseEncryptionKey } = require('../integrations/google/googleConfig');

const ACCOUNT_COOKIE = 'flowpack_account_session';
const ACCOUNT_COOKIE_PATH = '/api';
const ACCOUNT_AAD = Buffer.from('flowpack:account-session:v1', 'utf8');
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;
const inFlightRefreshes = new Map();

class AccountAuthError extends Error {
  constructor(message, statusCode = 400, code = 'AUTH_REQUEST_FAILED') {
    super(message);
    this.name = 'AccountAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function cookieValue(req, name = ACCOUNT_COOKIE) {
  const header = String(req?.headers?.cookie || '');
  for (const item of header.split(';')) {
    const part = item.trim();
    const split = part.indexOf('=');
    if (split < 0 || part.slice(0, split) !== name) continue;
    try { return decodeURIComponent(part.slice(split + 1)); } catch { return ''; }
  }
  return '';
}

function encryptSession(session, encryptionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  cipher.setAAD(ACCOUNT_AAD);
  const payload = JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at
  });
  const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

function decryptSession(value, encryptionKey) {
  if (typeof value !== 'string' || value.length < 40 || value.length > 8192) return null;
  try {
    const packed = Buffer.from(value, 'base64url');
    if (packed.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, packed.subarray(0, 12));
    decipher.setAAD(ACCOUNT_AAD);
    decipher.setAuthTag(packed.subarray(12, 28));
    const session = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8'));
    if (typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string' || !Number.isFinite(session.expires_at)) return null;
    return session;
  } catch { return null; }
}

function isSecureRequest(req) {
  return Boolean(req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
}

function setAccountCookie(req, res, session, key, { rememberMe = true } = {}) {
  const options = {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'strict',
    path: ACCOUNT_COOKIE_PATH
  };
  if (rememberMe !== false) {
    options.maxAge = COOKIE_MAX_AGE_MS;
  }
  res.cookie(ACCOUNT_COOKIE, encryptSession(session, key), options);
}

function clearAccountCookie(req, res) {
  res.clearCookie(ACCOUNT_COOKIE, {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'strict',
    path: ACCOUNT_COOKIE_PATH
  });
}

function clearIntegrationCookie(req, res) {
  res.clearCookie('flowpack_integration_session', {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'strict',
    path: '/api/integrations'
  });
}

function safeUser(user) {
  if (!user || typeof user.id !== 'string') return null;
  const metadata = user.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : {};
  return {
    id: user.id,
    email: typeof user.email === 'string' ? user.email : null,
    full_name: typeof metadata.full_name === 'string' ? metadata.full_name : null,
    email_confirmed_at: user.email_confirmed_at || user.confirmed_at || null,
    created_at: user.created_at || null,
    last_sign_in_at: user.last_sign_in_at || null,
    is_anonymous: user.is_anonymous === true
  };
}

function sessionFromPayload(payload) {
  const value = payload?.session || payload;
  if (!value || typeof value.access_token !== 'string' || typeof value.refresh_token !== 'string') return null;
  const expiresAt = Number.isFinite(value.expires_at)
    ? value.expires_at
    : Math.floor(Date.now() / 1000 + (Number(value.expires_in) || 3600));
  return { access_token: value.access_token, refresh_token: value.refresh_token, expires_at: expiresAt };
}

function validateEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AccountAuthError('Enter a valid email address.', 400, 'INVALID_EMAIL');
  }
  return email;
}

function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 256 || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
    throw new AccountAuthError('Use at least 12 characters with a letter and a number.', 400, 'WEAK_PASSWORD');
  }
  return value;
}

function normalizeAuthError(status, payload, operation) {
  const upstream = String(payload?.msg || payload?.message || payload?.error_description || '').toLowerCase();
  if (operation === 'signup' && /already|registered|exists/.test(upstream)) {
    return new AccountAuthError('An account with this email may already exist. Try signing in or resetting the password.', 409, 'ACCOUNT_EXISTS');
  }
  if (operation === 'login') return new AccountAuthError('Email or password is incorrect, or email verification is still required.', 401, 'LOGIN_FAILED');
  if (status === 429) return new AccountAuthError('Too many attempts. Wait a moment and try again.', 429, 'RATE_LIMITED');
  if (operation === 'verify' || operation === 'password') return new AccountAuthError('The link may be expired, or this request could not be completed.', 400, 'AUTH_LINK_INVALID');
  if (operation === 'signup') return new AccountAuthError('The account could not be created. Check the details and try again.', 400, 'SIGNUP_FAILED');
  return new AccountAuthError('Authentication service is temporarily unavailable.', status >= 500 ? 503 : 400, 'AUTH_SERVICE_ERROR');
}

function createAccountSessionManager(options = {}) {
  const env = options.env || process.env;
  const getClient = options.getClient || (() => getSupabaseClient('anon'));
  const makeUserClient = options.createUserScopedClient || createUserScopedClient;
  const now = options.now || Date.now;

  async function refresh(client, session) {
    const lock = crypto.createHash('sha256').update(session.refresh_token).digest('hex');
    if (inFlightRefreshes.has(lock)) return inFlightRefreshes.get(lock);
    const pending = client.auth.refreshSession({ refresh_token: session.refresh_token })
      .then(({ data, error }) => {
        if (error) throw new AccountAuthError('Your session expired. Sign in again.', 401, 'SESSION_EXPIRED');
        const updated = sessionFromPayload(data);
        if (!updated) throw new AccountAuthError('Your session expired. Sign in again.', 401, 'SESSION_EXPIRED');
        return updated;
      })
      .finally(() => inFlightRefreshes.delete(lock));
    inFlightRefreshes.set(lock, pending);
    return pending;
  }

  async function ensure(req, res, { optional = false } = {}) {
    const raw = cookieValue(req);
    if (!raw) return optional ? null : (() => { throw new AccountAuthError('Sign in is required.', 401, 'AUTH_REQUIRED'); })();
    let key;
    try { key = parseEncryptionKey(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY); }
    catch { throw new AccountAuthError('Account sessions are not configured on this server.', 503, 'AUTH_CONFIG_UNAVAILABLE'); }
    let session = decryptSession(raw, key);
    if (!session) {
      clearAccountCookie(req, res);
      throw new AccountAuthError('Your session is no longer valid. Sign in again.', 401, 'SESSION_EXPIRED');
    }
    const client = getClient();
    if (session.expires_at * 1000 <= now() + REFRESH_MARGIN_MS) {
      try { session = await refresh(client, session); }
      catch (error) { clearAccountCookie(req, res); throw error; }
      setAccountCookie(req, res, session, key);
    }
    let data;
    try { data = await client.auth.getUser(session.access_token); }
    catch { throw new AccountAuthError('Authentication service is temporarily unavailable.', 503, 'AUTH_SERVICE_UNAVAILABLE'); }
    if (data?.error && Number(data.error.status || data.error.statusCode) === 401) {
      try {
        session = await refresh(client, session);
        data = await client.auth.getUser(session.access_token);
        setAccountCookie(req, res, session, key);
      } catch {
        clearAccountCookie(req, res);
        throw new AccountAuthError('Your session expired. Sign in again.', 401, 'SESSION_EXPIRED');
      }
    }
    if (data?.error || !data?.data?.user?.id) {
      if (!data?.error || Number(data.error.status || data.error.statusCode) === 401) clearAccountCookie(req, res);
      if (data?.error && Number(data.error.status || data.error.statusCode) !== 401) {
        throw new AccountAuthError('Authentication service is temporarily unavailable.', 503, 'AUTH_SERVICE_UNAVAILABLE');
      }
      throw new AccountAuthError('Your session expired. Sign in again.', 401, 'SESSION_EXPIRED');
    }
    const user = safeUser(data.data.user);
    if (!user || user.is_anonymous) {
      clearAccountCookie(req, res);
      throw new AccountAuthError('Sign in with an email account to continue.', 401, 'ACCOUNT_REQUIRED');
    }
    return { user, session, supabaseUserClient: makeUserClient(session.access_token) };
  }

  function acceptSession(req, res, session, options = {}) {
    if (!session) return false;
    const key = parseEncryptionKey(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY);
    setAccountCookie(req, res, session, key, options);
    return true;
  }

  return { ensure, acceptSession };
}

function expectedOrigin(env) {
  try { return new URL(env.INTEGRATION_FRONTEND_URL).origin; } catch { return null; }
}

function createAccountRouter(options = {}) {
  const router = express.Router();
  const env = options.env || process.env;
  const fetchImpl = options.fetch || globalThis.fetch;
  const getClient = options.getClient || (() => getSupabaseClient('anon'));
  const manager = options.sessionManager || createAccountSessionManager({ env, getClient, now: options.now, createUserScopedClient: options.createUserScopedClient });
  const rateWindows = new Map();

  function limitAttempts(limit) {
    return (req, res, next) => {
      const now = Date.now();
      const key = `${req.ip || 'local'}:${req.path}`;
      const current = rateWindows.get(key);
      const bucket = !current || now - current.startedAt >= 60_000 ? { startedAt: now, count: 0 } : current;
      bucket.count += 1;
      rateWindows.set(key, bucket);
      if (rateWindows.size > 2000) for (const [entry, value] of rateWindows) if (now - value.startedAt >= 60_000) rateWindows.delete(entry);
      if (bucket.count > limit) return res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Wait a moment and try again.' } });
      return next();
    };
  }

  function requireSameOrigin(req, res, next) {
    const origin = req.get('origin');
    const expected = expectedOrigin(env);
    if (!expected || !origin || origin !== expected) {
      return res.status(403).json({ ok: false, error: { code: 'ORIGIN_REJECTED', message: 'This request origin is not allowed.' } });
    }
    return next();
  }

  async function authRequest(path, { method = 'POST', body, accessToken } = {}) {
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) throw new AccountAuthError('Supabase account authentication is not configured.', 503, 'AUTH_CONFIG_UNAVAILABLE');
    let base;
    try { base = new URL(env.SUPABASE_URL); } catch { throw new AccountAuthError('Supabase account authentication is not configured.', 503, 'AUTH_CONFIG_UNAVAILABLE'); }
    if (!['https:', 'http:'].includes(base.protocol)) throw new AccountAuthError('Supabase account authentication is not configured.', 503, 'AUTH_CONFIG_UNAVAILABLE');
    const response = await fetchImpl(`${base.toString().replace(/\/$/, '')}/auth/v1${path}`, {
      method,
      headers: {
        apikey: env.SUPABASE_ANON_KEY,
        'content-type': 'application/json',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000)
    }).catch(() => { throw new AccountAuthError('Authentication service is temporarily unavailable.', 503, 'AUTH_SERVICE_UNAVAILABLE'); });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok) throw normalizeAuthError(response.status, payload, path.includes('token?grant_type=password') ? 'login' : path.includes('/signup') ? 'signup' : path.includes('/verify') ? 'verify' : path.includes('/user') ? 'password' : 'generic');
    return payload;
  }

  function sendError(res, error) {
    const status = Number(error?.statusCode) || 503;
    return res.status(status).json({ ok: false, error: { code: error?.code || 'AUTH_REQUEST_FAILED', message: error?.message || 'Authentication request failed.' } });
  }

  router.get('/session', async (req, res) => {
    try {
      const auth = await manager.ensure(req, res, { optional: true });
      if (!auth) return res.json({ ok: true, authenticated: false, user: null });
      return res.json({ ok: true, authenticated: true, user: auth.user });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/signup', requireSameOrigin, limitAttempts(6), async (req, res) => {
    try {
      const email = validateEmail(req.body?.email);
      const password = validatePassword(req.body?.password);
      const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim() : '';
      if (fullName.length > 160) throw new AccountAuthError('Name must be 160 characters or fewer.', 400, 'INVALID_NAME');
      let redirectTo;
      try { redirectTo = new URL('/login?verified=1', env.INTEGRATION_FRONTEND_URL).toString(); }
      catch { throw new AccountAuthError('Account registration is not configured on this server.', 503, 'AUTH_CONFIG_UNAVAILABLE'); }
      const payload = await authRequest(`/signup?redirect_to=${encodeURIComponent(redirectTo)}`, { body: { email, password, data: fullName ? { full_name: fullName } : {} } });
      const session = sessionFromPayload(payload);
      if (session) manager.acceptSession(req, res, session);
      return res.status(session ? 201 : 202).json({ ok: true, confirmationRequired: !session, user: safeUser(payload.user) });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/login', requireSameOrigin, limitAttempts(12), async (req, res) => {
    try {
      const email = validateEmail(req.body?.email);
      if (typeof req.body?.password !== 'string' || !req.body.password) throw new AccountAuthError('Enter your password.', 400, 'INVALID_PASSWORD');
      const payload = await authRequest('/token?grant_type=password', { body: { email, password: req.body.password } });
      const session = sessionFromPayload(payload);
      if (!session) throw new AccountAuthError('Sign in did not return a session. Verify your email and try again.', 401, 'LOGIN_FAILED');
      manager.acceptSession(req, res, session, { rememberMe: req.body?.rememberMe !== false });
      return res.json({ ok: true, user: safeUser(payload.user) });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/logout', requireSameOrigin, async (req, res) => {
    const raw = cookieValue(req);
    try {
      if (raw) {
        const key = parseEncryptionKey(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY);
        const session = decryptSession(raw, key);
        if (session?.access_token) await authRequest('/logout', { accessToken: session.access_token }).catch(() => {});
      }
    } catch {}
    clearAccountCookie(req, res);
    clearIntegrationCookie(req, res);
    return res.json({ ok: true });
  });

  router.post('/recover', requireSameOrigin, limitAttempts(5), async (req, res) => {
    let email;
    try {
      email = validateEmail(req.body?.email);
    } catch (error) { return sendError(res, error); }
    try {
      let redirectTo;
      try { redirectTo = new URL('/reset-password', env.INTEGRATION_FRONTEND_URL).toString(); }
      catch { throw new AccountAuthError('Password recovery is not configured on this server.', 503, 'AUTH_CONFIG_UNAVAILABLE'); }
      await authRequest(`/recover?redirect_to=${encodeURIComponent(redirectTo)}`, { body: { email } });
      return res.status(202).json({ ok: true, message: 'If an account matches that email, a recovery link will arrive shortly.' });
    } catch (error) {
      if (Number(error?.statusCode) >= 500 || error.code === 'RATE_LIMITED') return sendError(res, error);
      return res.status(202).json({ ok: true, message: 'If an account matches that email, a recovery link will arrive shortly.' });
    }
  });

  router.post('/verify', requireSameOrigin, limitAttempts(10), async (req, res) => {
    try {
      const tokenHash = typeof req.body?.token_hash === 'string' ? req.body.token_hash.trim() : '';
      const type = req.body?.type;
      if (!tokenHash || tokenHash.length > 2048 || !['recovery', 'signup', 'email'].includes(type)) throw new AccountAuthError('This verification link is invalid or expired.', 400, 'AUTH_LINK_INVALID');
      const payload = await authRequest('/verify', { body: { token_hash: tokenHash, type } });
      const session = sessionFromPayload(payload);
      if (!session) throw new AccountAuthError('This verification link is invalid or expired.', 400, 'AUTH_LINK_INVALID');
      manager.acceptSession(req, res, session);
      return res.json({ ok: true, user: safeUser(payload.user) });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/password', requireSameOrigin, limitAttempts(8), async (req, res) => {
    try {
      const password = validatePassword(req.body?.password);
      const auth = await manager.ensure(req, res);
      await authRequest('/user', { method: 'PUT', body: { password }, accessToken: auth.session.access_token });
      return res.json({ ok: true, user: auth.user });
    } catch (error) { return sendError(res, error); }
  });

  router.patch('/profile', requireSameOrigin, async (req, res) => {
    try {
      const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim() : '';
      if (!fullName || fullName.length > 160) throw new AccountAuthError('Enter a name up to 160 characters.', 400, 'INVALID_NAME');
      const auth = await manager.ensure(req, res);
      const payload = await authRequest('/user', { method: 'PUT', body: { data: { full_name: fullName } }, accessToken: auth.session.access_token });
      return res.json({ ok: true, user: safeUser(payload.user || payload) });
    } catch (error) { return sendError(res, error); }
  });

  return router;
}

const router = createAccountRouter();

module.exports = {
  ACCOUNT_COOKIE,
  ACCOUNT_COOKIE_PATH,
  AccountAuthError,
  cookieValue,
  encryptSession,
  decryptSession,
  safeUser,
  sessionFromPayload,
  validateEmail,
  validatePassword,
  createAccountSessionManager,
  createAccountRouter,
  router,
  clearAccountCookie,
  clearIntegrationCookie
};
