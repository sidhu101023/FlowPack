'use strict';

const crypto = require('crypto');
const express = require('express');
const { getSupabaseClient } = require('../supabaseClient');
const { resolveSupabaseToken } = require('../persistence/authMiddleware');
const { parseEncryptionKey } = require('./google/googleConfig');
const { cookieValue: accountCookieValue, createAccountSessionManager } = require('../auth/accountAuth');

const COOKIE_NAME = 'flowpack_integration_session';
const COOKIE_PATH = '/api/integrations';
const COOKIE_AAD = Buffer.from('flowpack:integration-session:v1', 'utf8');
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;
const inFlightRefreshes = new Map();
const accountSessionManager = createAccountSessionManager();

function cookieValue(req, name = COOKIE_NAME) {
  const header = String(req?.headers?.cookie || '');
  for (const item of header.split(';')) {
    const split = item.trim().indexOf('=');
    if (split < 0 || item.trim().slice(0, split) !== name) continue;
    try { return decodeURIComponent(item.trim().slice(split + 1)); } catch { return ''; }
  }
  return '';
}

function encryptSession(session, encryptionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  cipher.setAAD(COOKIE_AAD);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at
  }), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function decryptSession(value, encryptionKey) {
  if (typeof value !== 'string' || value.length < 40 || value.length > 8192) return null;
  try {
    const packed = Buffer.from(value, 'base64url');
    if (packed.length < 29) return null;
    const iv = packed.subarray(0, 12);
    const tag = packed.subarray(12, 28);
    const encrypted = packed.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
    decipher.setAAD(COOKIE_AAD);
    decipher.setAuthTag(tag);
    const session = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
    if (typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string') return null;
    return session;
  } catch { return null; }
}

function isSecureRequest(req) {
  return Boolean(req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
}

function setSessionCookie(req, res, session, encryptionKey) {
  res.cookie(COOKIE_NAME, encryptSession(session, encryptionKey), {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'strict',
    path: COOKIE_PATH,
    maxAge: COOKIE_MAX_AGE_MS
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'strict',
    path: COOKIE_PATH
  });
}

function sessionFromAuthResult(result) {
  if (result?.error) {
    const error = new Error('Supabase integration authentication is unavailable.');
    error.statusCode = result.error.status || 503;
    error.code = 'INTEGRATION_AUTH_FAILED';
    throw error;
  }
  const value = result?.data?.session || result?.session || result?.data;
  if (!value || typeof value.access_token !== 'string' || typeof value.refresh_token !== 'string') {
    const error = new Error('Supabase did not return an integration session. Enable anonymous sign-ins in Supabase Auth settings.');
    error.statusCode = 503;
    error.code = 'ANONYMOUS_AUTH_UNAVAILABLE';
    throw error;
  }
  const expiresAt = Number.isFinite(value.expires_at)
    ? value.expires_at
    : Math.floor(Date.now() / 1000 + (Number(value.expires_in) || 3600));
  return { access_token: value.access_token, refresh_token: value.refresh_token, expires_at: expiresAt };
}

function createIntegrationSessionManager(options = {}) {
  const env = options.env || process.env;
  const getClient = options.getClient || (() => getSupabaseClient('anon'));
  const verifyToken = options.resolveToken || resolveSupabaseToken;
  const now = options.now || Date.now;
  const accountManager = options.accountSessionManager || accountSessionManager;

  async function newSession(client) {
    try {
      const result = await client.auth.signInAnonymously();
      return sessionFromAuthResult(result);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 422) {
        error.statusCode = 503;
        error.code = 'ANONYMOUS_AUTH_UNAVAILABLE';
        error.message = 'Supabase anonymous sign-ins are unavailable. Enable anonymous sign-ins in Supabase Auth settings.';
      }
      throw error;
    }
  }

  async function refreshSession(client, session) {
    const lockKey = crypto.createHash('sha256').update(session.refresh_token).digest('hex');
    if (inFlightRefreshes.has(lockKey)) return inFlightRefreshes.get(lockKey);
    const refresh = client.auth.refreshSession({ refresh_token: session.refresh_token })
      .then(sessionFromAuthResult)
      .finally(() => inFlightRefreshes.delete(lockKey));
    inFlightRefreshes.set(lockKey, refresh);
    return refresh;
  }

  async function ensure(req, res) {
    // Registered FlowPack accounts take precedence for Google ownership. A legacy
    // anonymous integration cookie remains a separate identity until the user
    // explicitly reconnects Google while signed in; no rows are transferred here.
    if (accountCookieValue(req)) {
      const account = await accountManager.ensure(req, res);
      return { userId: account.user.id, supabaseUserClient: account.supabaseUserClient };
    }
    let encryptionKey;
    try { encryptionKey = parseEncryptionKey(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY); }
    catch {
      const error = new Error('Google integration credential encryption is not configured.');
      error.statusCode = 503;
      error.code = 'INTEGRATION_ENCRYPTION_NOT_CONFIGURED';
      throw error;
    }

    const client = getClient();
    let session = decryptSession(cookieValue(req), encryptionKey);
    let changed = false;
    let migratedLegacy = false;
    if (!session) {
      const legacyAccessToken = typeof req?.body?.legacyAccessToken === 'string'
        ? req.body.legacyAccessToken.trim()
        : '';
      if (legacyAccessToken && legacyAccessToken.length <= 8192) {
        const legacyUser = await verifyToken(`Bearer ${legacyAccessToken}`, { verifier: client });
        let expiresAt = Math.floor(now() / 1000) + 55 * 60;
        try {
          const payload = JSON.parse(Buffer.from(legacyAccessToken.split('.')[1], 'base64url').toString('utf8'));
          if (Number.isFinite(payload.exp)) expiresAt = payload.exp;
        } catch {}
        session = { access_token: legacyAccessToken, refresh_token: '', expires_at: expiresAt };
        changed = true;
        migratedLegacy = true;
        if (legacyUser?.userId) req._integrationLegacyUserId = legacyUser.userId;
      } else {
        session = await newSession(client);
        changed = true;
      }
    } else if (session.expires_at * 1000 <= now() + REFRESH_MARGIN_MS) {
      if (!session.refresh_token) {
        session = await newSession(client);
        changed = true;
      } else {
        try {
          session = await refreshSession(client, session);
          changed = true;
        } catch (error) {
          if (error.statusCode !== 400 && error.statusCode !== 401) throw error;
          clearSessionCookie(req, res);
          session = await newSession(client);
          changed = true;
        }
      }
    }

    let verified;
    try {
      verified = await verifyToken(`Bearer ${session.access_token}`, { verifier: client });
    } catch (error) {
      if (error.statusCode !== 401 || !session.refresh_token) throw error;
      try {
        session = await refreshSession(client, session);
        verified = await verifyToken(`Bearer ${session.access_token}`, { verifier: client });
        changed = true;
      } catch (refreshError) {
        if (refreshError.statusCode !== 400 && refreshError.statusCode !== 401) throw refreshError;
        clearSessionCookie(req, res);
        session = await newSession(client);
        verified = await verifyToken(`Bearer ${session.access_token}`, { verifier: client });
        changed = true;
      }
    }

    if (changed) setSessionCookie(req, res, session, encryptionKey);
    if (migratedLegacy && req._integrationLegacyUserId && req._integrationLegacyUserId !== verified.userId) {
      const error = new Error('The existing integration session could not be verified.');
      error.statusCode = 401;
      error.code = 'INTEGRATION_IDENTITY_MISMATCH';
      throw error;
    }
    return verified;
  }

  return { ensure };
}

const defaultSessionManager = createIntegrationSessionManager();

async function requireIntegrationUser(req, res, next) {
  try {
    const verified = await defaultSessionManager.ensure(req, res);
    req.authUserId = verified.userId;
    req.supabaseUserClient = verified.supabaseUserClient;
    return next();
  } catch (error) {
    const status = Number(error.statusCode) || 503;
    if (status === 401) clearSessionCookie(req, res);
    return res.status(status).json({
      ok: false,
      error: { code: error.code || 'INTEGRATION_AUTH_FAILED', message: error.message || 'Google integration authentication failed.' }
    });
  }
}

const router = express.Router();
router.post('/session', async (req, res) => {
  try {
    await defaultSessionManager.ensure(req, res);
    return res.json({ ok: true });
  } catch (error) {
    const status = Number(error.statusCode) || 503;
    if (status === 401) clearSessionCookie(req, res);
    return res.status(status).json({
      ok: false,
      error: { code: error.code || 'INTEGRATION_AUTH_FAILED', message: error.message || 'Google integration authentication failed.' }
    });
  }
});

module.exports = {
  COOKIE_NAME,
  COOKIE_PATH,
  cookieValue,
  encryptSession,
  decryptSession,
  createIntegrationSessionManager,
  requireIntegrationUser,
  router
};
