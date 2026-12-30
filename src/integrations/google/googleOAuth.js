'use strict';

const crypto = require('crypto');
const { owner } = require('../../persistence/common');
const { assertGoogleEnabledAndConfigured, getGoogleConfig, GoogleConfigError } = require('./googleConfig');

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 30 * 1000;
const DEFAULT_TOKEN_TIMEOUT_MS = 15000;
const MAX_CONSUMED_NONCES = 10000;

const DEFAULT_GOOGLE_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/userinfo.email'
]);

const ALLOWED_SCOPE_PATTERN = /^(?:openid|email|profile|https:\/\/www\.googleapis\.com\/auth\/[a-z0-9._-]+)$/i;

// In-process fallback replay cache (used when no persistent consumeNonce callback is passed).
const consumedNonces = new Map();

class GoogleOAuthError extends Error {
  constructor(message, code = 'GOOGLE_OAUTH_ERROR', statusCode = 400) {
    super(message);
    this.name = 'GoogleOAuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function pruneConsumedNonces(nowMs = Date.now()) {
  for (const [nonce, expiresAt] of consumedNonces) {
    if (expiresAt <= nowMs) consumedNonces.delete(nonce);
  }
  if (consumedNonces.size > MAX_CONSUMED_NONCES) {
    const excess = consumedNonces.size - MAX_CONSUMED_NONCES;
    let removed = 0;
    for (const nonce of consumedNonces.keys()) {
      consumedNonces.delete(nonce);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

function defaultConsumeNonce(nonce, expiresAtMs, nowMs = Date.now()) {
  pruneConsumedNonces(nowMs);
  if (consumedNonces.has(nonce)) return false;
  consumedNonces.set(nonce, expiresAtMs);
  return true;
}

function clearConsumedStatesForTests() {
  consumedNonces.clear();
}

function createPkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

function resolveStateSigningKey({ signingKey, env = process.env } = {}) {
  if (typeof signingKey === 'string' && signingKey.trim()) {
    if (Buffer.byteLength(signingKey.trim(), 'utf8') < 32) {
      throw new GoogleConfigError('GOOGLE_OAUTH_STATE_SIGNING_KEY must be at least 32 bytes.', 'GOOGLE_CONFIG_INVALID', 503);
    }
    return signingKey.trim();
  }
  const cfg = getGoogleConfig(env);
  if (!cfg.stateSigningKey) {
    throw new GoogleConfigError('GOOGLE_OAUTH_STATE_SIGNING_KEY is missing or invalid.', 'GOOGLE_CONFIG_INVALID', 503);
  }
  return cfg.stateSigningKey;
}

function signPayload(encodedPayload, signingKey) {
  return crypto
    .createHmac('sha256', signingKey)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
}

function normalizeScopes(scopes) {
  const list = Array.isArray(scopes) && scopes.length ? scopes : DEFAULT_GOOGLE_SCOPES;
  const normalized = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim() || !ALLOWED_SCOPE_PATTERN.test(item.trim())) {
      throw new GoogleOAuthError('Invalid OAuth scope requested.', 'INVALID_OAUTH_SCOPE', 400);
    }
    const clean = item.trim();
    if (!normalized.includes(clean)) normalized.push(clean);
  }
  return normalized;
}

function createOAuthState(userId, options = {}) {
  const uid = owner(userId);
  const signingKey = resolveStateSigningKey(options);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_STATE_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  const exp = nowMs + ttlMs;

  const payload = {
    v: 1,
    uid,
    nonce,
    iat: nowMs,
    exp
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = signPayload(encodedPayload, signingKey);
  return {
    state: `${encodedPayload}.${signature}`,
    nonce,
    expiresAt: new Date(exp).toISOString()
  };
}

function decodeAndCheckSignedState(stateToken, options = {}) {
  const signingKey = resolveStateSigningKey(options);
  const expectedUserId = options.expectedUserId !== undefined ? owner(options.expectedUserId) : null;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  if (typeof stateToken !== 'string' || !stateToken.trim()) {
    throw new GoogleOAuthError('OAuth state parameter is missing.', 'OAUTH_STATE_INVALID', 400);
  }
  const parts = stateToken.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new GoogleOAuthError('OAuth state format is invalid.', 'OAUTH_STATE_INVALID', 400);
  }

  const [encodedPayload, providedSig] = parts;
  const expectedSig = signPayload(encodedPayload, signingKey);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new GoogleOAuthError('OAuth state signature verification failed.', 'OAUTH_STATE_INVALID', 400);
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    throw new GoogleOAuthError('OAuth state payload could not be decoded.', 'OAUTH_STATE_INVALID', 400);
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    payload.v !== 1 ||
    typeof payload.uid !== 'string' ||
    typeof payload.nonce !== 'string' ||
    payload.nonce.length < 16 ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.exp)
  ) {
    throw new GoogleOAuthError('OAuth state payload is invalid.', 'OAUTH_STATE_INVALID', 400);
  }

  let verifiedUserId;
  try {
    verifiedUserId = owner(payload.uid);
  } catch {
    throw new GoogleOAuthError('OAuth state user binding is invalid.', 'OAUTH_STATE_INVALID', 400);
  }

  if (expectedUserId && verifiedUserId !== expectedUserId) {
    throw new GoogleOAuthError('OAuth state does not belong to the authenticated user.', 'OAUTH_STATE_USER_MISMATCH', 403);
  }
  if (payload.iat > nowMs + MAX_CLOCK_SKEW_MS) {
    throw new GoogleOAuthError('OAuth state issued-at timestamp is invalid.', 'OAUTH_STATE_INVALID', 400);
  }
  if (nowMs >= payload.exp) {
    throw new GoogleOAuthError('OAuth state has expired.', 'OAUTH_STATE_EXPIRED', 400);
  }

  return { payload, verifiedUserId, nowMs };
}

function verifyOAuthState(stateToken, options = {}) {
  const { payload, verifiedUserId, nowMs } = decodeAndCheckSignedState(stateToken, options);
  const consumeNonce = typeof options.consumeNonce === 'function' ? options.consumeNonce : defaultConsumeNonce;

  if (!options.skipConsume) {
    const fresh = consumeNonce(payload.nonce, payload.exp, nowMs);
    if (!fresh) {
      throw new GoogleOAuthError('OAuth state has already been used.', 'OAUTH_STATE_REPLAYED', 400);
    }
  }

  return {
    valid: true,
    userId: verifiedUserId,
    nonce: payload.nonce,
    issuedAt: new Date(payload.iat).toISOString(),
    expiresAt: new Date(payload.exp).toISOString()
  };
}

function buildAuthorizationUrl(options = {}) {
  const env = options.env || process.env;
  const cfg = assertGoogleEnabledAndConfigured(env);
  const userId = owner(options.userId);
  const scopes = normalizeScopes(options.scopes);

  const generated = options.state
    ? { state: options.state, nonce: options.nonce || null, expiresAt: options.expiresAt || null }
    : createOAuthState(userId, { signingKey: cfg.stateSigningKey, ttlMs: options.stateTtlMs, nowMs: options.nowMs });

  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('access_type', options.accessType === 'online' ? 'online' : 'offline');
  url.searchParams.set('prompt', typeof options.prompt === 'string' && options.prompt.trim() ? options.prompt.trim() : 'consent');
  url.searchParams.set('include_granted_scopes', options.includeGrantedScopes === false ? 'false' : 'true');
  url.searchParams.set('state', generated.state);

  if (typeof options.codeChallenge === 'string' && options.codeChallenge.trim()) {
    url.searchParams.set('code_challenge', options.codeChallenge.trim());
    url.searchParams.set('code_challenge_method', 'S256');
  }

  return {
    url: url.toString(),
    state: generated.state,
    nonce: generated.nonce,
    expiresAt: generated.expiresAt,
    scopes
  };
}

function redactTokenMaterial(text, secrets = []) {
  let output = String(text || '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      output = output.split(secret).join('[redacted]');
    }
  }
  return output.slice(0, 300);
}

async function postTokenEndpoint(params, secretsToRedact, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new GoogleOAuthError('No HTTP fetch implementation is available.', 'OAUTH_FETCH_UNAVAILABLE', 500);
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TOKEN_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: params.toString(),
      signal: controller.signal
    });

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const errorCode = typeof payload?.error === 'string' ? payload.error : '';
      const safeError = redactTokenMaterial(
        payload?.error_description || errorCode || `HTTP ${response.status}`,
        secretsToRedact
      );
      const isRevoked = options.isRefresh && errorCode === 'invalid_grant';
      throw new GoogleOAuthError(
        isRevoked ? 'Google refresh token is invalid or revoked.' : `Google token request failed: ${safeError}`,
        isRevoked
          ? 'OAUTH_REFRESH_REVOKED'
          : (response.status === 400 || response.status === 401 ? 'OAUTH_EXCHANGE_REJECTED' : 'OAUTH_EXCHANGE_FAILED'),
        isRevoked ? 401 : (response.status >= 400 && response.status < 500 ? 400 : 502)
      );
    }

    if (!payload || typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
      throw new GoogleOAuthError('Google token response did not include a valid access_token.', 'OAUTH_INVALID_RESPONSE', 502);
    }

    const expiresIn = Number(payload.expires_in);
    const expiryDate = Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : null;

    return {
      access_token: payload.access_token.trim(),
      refresh_token: typeof payload.refresh_token === 'string' && payload.refresh_token.trim() ? payload.refresh_token.trim() : null,
      token_type: typeof payload.token_type === 'string' && payload.token_type.trim() ? payload.token_type.trim() : 'Bearer',
      scope: typeof payload.scope === 'string' ? payload.scope.trim() : '',
      expires_in: Number.isFinite(expiresIn) ? expiresIn : null,
      expiry_date: expiryDate
    };
  } catch (error) {
    if (error instanceof GoogleOAuthError) throw error;
    if (error?.name === 'AbortError') {
      throw new GoogleOAuthError(`Google token request timed out after ${timeoutMs}ms.`, 'OAUTH_TIMEOUT', 504);
    }
    throw new GoogleOAuthError('Google token request failed.', 'OAUTH_NETWORK_ERROR', 502);
  } finally {
    clearTimeout(timer);
  }
}

async function exchangeCodeForTokens(options = {}) {
  const env = options.env || process.env;
  const cfg = assertGoogleEnabledAndConfigured(env);
  const code = typeof options.code === 'string' ? options.code.trim() : '';
  if (!code) {
    throw new GoogleOAuthError('Authorization code is required.', 'OAUTH_CODE_MISSING', 400);
  }

  const params = new URLSearchParams({
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri,
    grant_type: 'authorization_code'
  });
  if (typeof options.codeVerifier === 'string' && options.codeVerifier.trim()) {
    params.set('code_verifier', options.codeVerifier.trim());
  }

  return postTokenEndpoint(params, [cfg.clientSecret, code], {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    isRefresh: false
  });
}

async function refreshAccessToken(options = {}) {
  const env = options.env || process.env;
  const cfg = assertGoogleEnabledAndConfigured(env);
  const refreshToken = typeof options.refreshToken === 'string' ? options.refreshToken.trim() : '';
  if (!refreshToken) {
    throw new GoogleOAuthError('Google refresh token is missing.', 'OAUTH_REFRESH_MISSING', 401);
  }

  const params = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'refresh_token'
  });

  return postTokenEndpoint(params, [cfg.clientSecret, refreshToken], {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    isRefresh: true
  });
}

async function fetchGoogleUserInfo(options = {}) {
  const accessToken = typeof options.accessToken === 'string' ? options.accessToken.trim() : '';
  if (!accessToken) {
    throw new GoogleOAuthError('Google access token is required for identity lookup.', 'OAUTH_USERINFO_FAILED', 401);
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new GoogleOAuthError('No HTTP fetch implementation is available.', 'OAUTH_FETCH_UNAVAILABLE', 500);
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TOKEN_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new GoogleOAuthError('Failed to retrieve Google account identity.', 'OAUTH_USERINFO_FAILED', 502);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new GoogleOAuthError('Google account identity response was invalid.', 'OAUTH_USERINFO_FAILED', 502);
    }
    const id = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null;
    const email = typeof payload?.email === 'string' && payload.email.trim() ? payload.email.trim() : null;
    if (!id && !email) {
      throw new GoogleOAuthError('Google account identity response was incomplete.', 'OAUTH_USERINFO_FAILED', 502);
    }
    return { id, email };
  } catch (error) {
    if (error instanceof GoogleOAuthError) throw error;
    if (error?.name === 'AbortError') {
      throw new GoogleOAuthError(`Google account identity request timed out after ${timeoutMs}ms.`, 'OAUTH_USERINFO_TIMEOUT', 504);
    }
    throw new GoogleOAuthError('Google account identity request failed.', 'OAUTH_USERINFO_FAILED', 502);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_USERINFO_ENDPOINT,
  DEFAULT_GOOGLE_SCOPES,
  DEFAULT_STATE_TTL_MS,
  GoogleOAuthError,
  createPkcePair,
  createOAuthState,
  verifyOAuthState,
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
  fetchGoogleUserInfo,
  clearConsumedStatesForTests
};
