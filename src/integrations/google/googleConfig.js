'use strict';

const MIN_STATE_SIGNING_KEY_LENGTH = 32;
const REQUIRED_ENCRYPTION_KEY_BYTES = 32;

const PLACEHOLDER_PATTERNS = [
  /^replace_me$/i,
  /^changeme$/i,
  /^change[_-]?me$/i,
  /^placeholder$/i,
  /^todo$/i,
  /^example$/i,
  /^your[_-]/i,
  /^<[^>]+>$/
];

class GoogleConfigError extends Error {
  constructor(message, code = 'GOOGLE_CONFIG_INVALID', statusCode = 503) {
    super(message);
    this.name = 'GoogleConfigError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function isPlaceholder(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function validateHttpUrl(rawUrl, label, { allowPath = true, allowQuery = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, value: null, error: `${label} is missing.` };
  }
  const trimmed = rawUrl.trim();
  if (isPlaceholder(trimmed)) {
    return { valid: false, value: null, error: `${label} must not be a placeholder value.` };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, value: null, error: `${label} must be a valid URL.` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, value: null, error: `${label} must use http or https.` };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, value: null, error: `${label} must not embed credentials.` };
  }
  if (parsed.hash) {
    return { valid: false, value: null, error: `${label} must not contain URL fragments.` };
  }
  if (!allowQuery && parsed.search) {
    return { valid: false, value: null, error: `${label} must not contain query parameters.` };
  }
  if (!allowPath && parsed.pathname !== '/' && parsed.pathname !== '') {
    return { valid: false, value: null, error: `${label} must not contain a path.` };
  }
  return { valid: true, value: parsed.toString(), origin: parsed.origin, error: null };
}

function parseEncryptionKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new GoogleConfigError(
      'CONNECTOR_CREDENTIAL_ENCRYPTION_KEY is missing.',
      'GOOGLE_ENCRYPTION_KEY_MISSING',
      503
    );
  }
  const trimmed = rawKey.trim();
  if (isPlaceholder(trimmed)) {
    throw new GoogleConfigError(
      'CONNECTOR_CREDENTIAL_ENCRYPTION_KEY must not be a placeholder value.',
      'GOOGLE_ENCRYPTION_KEY_INVALID',
      503
    );
  }

  let keyBuffer = null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, 'hex');
  } else if (/^[A-Za-z0-9+/_-]+=*$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const candidate = Buffer.from(normalized, 'base64');
    if (candidate.length === REQUIRED_ENCRYPTION_KEY_BYTES) {
      // Reject non-canonical strings with trailing garbage characters.
      const reEncoded = candidate.toString('base64').replace(/=+$/, '');
      if (reEncoded === normalized.replace(/=+$/, '')) {
        keyBuffer = candidate;
      }
    }
  }

  if (!keyBuffer || keyBuffer.length !== REQUIRED_ENCRYPTION_KEY_BYTES) {
    throw new GoogleConfigError(
      'CONNECTOR_CREDENTIAL_ENCRYPTION_KEY must be a valid 32-byte key encoded as 64 hex characters or base64/base64url.',
      'GOOGLE_ENCRYPTION_KEY_INVALID',
      503
    );
  }
  return keyBuffer;
}

function validateStateSigningKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return { valid: false, value: null, error: 'GOOGLE_OAUTH_STATE_SIGNING_KEY is missing.' };
  }
  const trimmed = rawKey.trim();
  if (isPlaceholder(trimmed)) {
    return { valid: false, value: null, error: 'GOOGLE_OAUTH_STATE_SIGNING_KEY must not be a placeholder value.' };
  }
  if (Buffer.byteLength(trimmed, 'utf8') < MIN_STATE_SIGNING_KEY_LENGTH) {
    return {
      valid: false,
      value: null,
      error: `GOOGLE_OAUTH_STATE_SIGNING_KEY must be at least ${MIN_STATE_SIGNING_KEY_LENGTH} bytes.`
    };
  }
  return { valid: true, value: trimmed, error: null };
}

function validateNonEmptySecret(rawValue, label) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return { valid: false, value: null, error: `${label} is missing.` };
  }
  const trimmed = rawValue.trim();
  if (isPlaceholder(trimmed)) {
    return { valid: false, value: null, error: `${label} must not be a placeholder value.` };
  }
  return { valid: true, value: trimmed, error: null };
}

function isEnabledFlag(raw) {
  return String(raw || '').trim().toLowerCase() === 'true';
}

function getGoogleConfig(env = process.env) {
  const enabled = isEnabledFlag(env.GOOGLE_INTEGRATIONS_ENABLED);
  const errors = [];
  const missing = [];

  const clientIdCheck = validateNonEmptySecret(env.GOOGLE_OAUTH_CLIENT_ID, 'GOOGLE_OAUTH_CLIENT_ID');
  if (!clientIdCheck.valid) {
    errors.push(clientIdCheck.error);
    if (!String(env.GOOGLE_OAUTH_CLIENT_ID || '').trim()) missing.push('GOOGLE_OAUTH_CLIENT_ID');
  }

  const clientSecretCheck = validateNonEmptySecret(env.GOOGLE_OAUTH_CLIENT_SECRET, 'GOOGLE_OAUTH_CLIENT_SECRET');
  if (!clientSecretCheck.valid) {
    errors.push(clientSecretCheck.error);
    if (!String(env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim()) missing.push('GOOGLE_OAUTH_CLIENT_SECRET');
  }

  const redirectCheck = validateHttpUrl(env.GOOGLE_OAUTH_REDIRECT_URI, 'GOOGLE_OAUTH_REDIRECT_URI', { allowPath: true, allowQuery: false });
  if (!redirectCheck.valid) {
    errors.push(redirectCheck.error);
    if (!String(env.GOOGLE_OAUTH_REDIRECT_URI || '').trim()) missing.push('GOOGLE_OAUTH_REDIRECT_URI');
  }

  const stateKeyCheck = validateStateSigningKey(env.GOOGLE_OAUTH_STATE_SIGNING_KEY);
  if (!stateKeyCheck.valid) {
    errors.push(stateKeyCheck.error);
    if (!String(env.GOOGLE_OAUTH_STATE_SIGNING_KEY || '').trim()) missing.push('GOOGLE_OAUTH_STATE_SIGNING_KEY');
  }

  let encryptionKeyValid = false;
  try {
    parseEncryptionKey(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY);
    encryptionKeyValid = true;
  } catch (err) {
    errors.push(err.message);
    if (!String(env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY || '').trim()) missing.push('CONNECTOR_CREDENTIAL_ENCRYPTION_KEY');
  }

  const frontendCheck = validateHttpUrl(env.INTEGRATION_FRONTEND_URL, 'INTEGRATION_FRONTEND_URL', { allowPath: true, allowQuery: false });
  if (!frontendCheck.valid) {
    errors.push(frontendCheck.error);
    if (!String(env.INTEGRATION_FRONTEND_URL || '').trim()) missing.push('INTEGRATION_FRONTEND_URL');
  }

  const configured = errors.length === 0;

  return {
    enabled,
    configured,
    clientId: clientIdCheck.value,
    clientSecret: clientSecretCheck.value,
    redirectUri: redirectCheck.value,
    stateSigningKey: stateKeyCheck.value,
    encryptionKeyValid,
    frontendUrl: frontendCheck.value,
    missing,
    errors
  };
}

function getPublicGoogleStatus(env = process.env) {
  const cfg = getGoogleConfig(env);
  return {
    enabled: cfg.enabled,
    configured: cfg.configured,
    ready: Boolean(cfg.enabled && cfg.configured),
    clientIdConfigured: Boolean(cfg.clientId),
    clientSecretConfigured: Boolean(cfg.clientSecret),
    redirectUri: cfg.redirectUri,
    frontendUrl: cfg.frontendUrl,
    stateSigningKeyConfigured: Boolean(cfg.stateSigningKey),
    encryptionKeyConfigured: cfg.encryptionKeyValid,
    missing: cfg.missing,
    errors: cfg.errors
  };
}

function assertGoogleEnabledAndConfigured(env = process.env) {
  const cfg = getGoogleConfig(env);
  if (!cfg.enabled) {
    throw new GoogleConfigError(
      'Google integration is disabled. Set GOOGLE_INTEGRATIONS_ENABLED=true after configuring credentials.',
      'GOOGLE_INTEGRATION_DISABLED',
      503
    );
  }
  if (!cfg.configured) {
    throw new GoogleConfigError(
      `Google integration is not properly configured: ${cfg.errors.join(' ')}`,
      'GOOGLE_CONFIG_INVALID',
      503
    );
  }
  return cfg;
}

module.exports = {
  GoogleConfigError,
  REQUIRED_ENCRYPTION_KEY_BYTES,
  MIN_STATE_SIGNING_KEY_LENGTH,
  isPlaceholder,
  parseEncryptionKey,
  getGoogleConfig,
  getPublicGoogleStatus,
  assertGoogleEnabledAndConfigured
};
