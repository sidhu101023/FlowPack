'use strict';

const crypto = require('crypto');
const { owner, PersistenceError } = require('../../persistence/common');
const { parseEncryptionKey } = require('./googleConfig');
const defaultRepository = require('../../persistence/googleConnectionsRepository');

const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const ENCRYPTION_VERSION = 1;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

function buildAad(userId, version = ENCRYPTION_VERSION) {
  return Buffer.from(`flowpack:google_connections:v${version}:${userId}`, 'utf8');
}

function buildOAuthStateAad(userId, nonce, version = ENCRYPTION_VERSION) {
  return Buffer.from(`flowpack:google_oauth_states:v${version}:${userId}:${nonce}`, 'utf8');
}

function resolveKey({ encryptionKey, env = process.env } = {}) {
  const raw = encryptionKey !== undefined ? encryptionKey : env.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY;
  return parseEncryptionKey(raw);
}

function normalizeCredentialsPayload(credentials) {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new PersistenceError('Google credentials must be an object.', 400, 'INVALID_CREDENTIALS');
  }
  const accessToken = typeof credentials.access_token === 'string' ? credentials.access_token.trim() : '';
  if (!accessToken) {
    throw new PersistenceError('Google access_token is required.', 400, 'INVALID_CREDENTIALS');
  }
  const refreshToken = typeof credentials.refresh_token === 'string' && credentials.refresh_token.trim()
    ? credentials.refresh_token.trim()
    : null;
  const tokenType = typeof credentials.token_type === 'string' && credentials.token_type.trim()
    ? credentials.token_type.trim()
    : 'Bearer';
  const scope = typeof credentials.scope === 'string' ? credentials.scope.trim() : '';
  const expiryDate = credentials.expiry_date !== undefined && credentials.expiry_date !== null
    ? Number(credentials.expiry_date)
    : null;

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: tokenType,
    scope,
    expiry_date: Number.isFinite(expiryDate) ? expiryDate : null
  };
}

function encryptWithAad(plaintextString, aadBuffer, options = {}) {
  const key = resolveKey(options);
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES
  });
  cipher.setAAD(aadBuffer);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintextString, 'utf8')), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString('base64'),
    encryption_iv: iv.toString('base64'),
    encryption_auth_tag: authTag.toString('base64'),
    encryption_algorithm: ENCRYPTION_ALGORITHM,
    encryption_version: ENCRYPTION_VERSION
  };
}

function decryptWithAad(ciphertextB64, ivB64, authTagB64, algorithm, version, aadBuffer, options = {}) {
  const key = resolveKey(options);
  if (algorithm !== ENCRYPTION_ALGORITHM || Number(version) !== ENCRYPTION_VERSION) {
    throw new PersistenceError('Unsupported credential encryption format.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }
  if (
    typeof ciphertextB64 !== 'string' ||
    typeof ivB64 !== 'string' ||
    typeof authTagB64 !== 'string' ||
    !ciphertextB64.length ||
    !ivB64.length ||
    !authTagB64.length
  ) {
    throw new PersistenceError('Encrypted credential payload is incomplete.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }

  let iv;
  let authTag;
  let ciphertext;
  try {
    iv = Buffer.from(ivB64, 'base64');
    authTag = Buffer.from(authTagB64, 'base64');
    ciphertext = Buffer.from(ciphertextB64, 'base64');
  } catch {
    throw new PersistenceError('Encrypted credential encoding is invalid.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES || ciphertext.length === 0) {
    throw new PersistenceError('Encrypted credential parameters are invalid.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }

  try {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES
    });
    decipher.setAAD(aadBuffer);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Intentionally omit underlying crypto error details so nothing sensitive leaks.
    throw new PersistenceError('Failed to decrypt Google credentials.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }
}

function encryptCredentials(credentials, options = {}) {
  const userId = owner(options.userId);
  const payload = normalizeCredentialsPayload(credentials);
  const encrypted = encryptWithAad(JSON.stringify(payload), buildAad(userId, ENCRYPTION_VERSION), options);

  return {
    encrypted_credentials: encrypted.ciphertext,
    encryption_iv: encrypted.encryption_iv,
    encryption_auth_tag: encrypted.encryption_auth_tag,
    encryption_algorithm: encrypted.encryption_algorithm,
    encryption_version: encrypted.encryption_version
  };
}

function decryptCredentials(record, options = {}) {
  const userId = owner(options.userId);

  if (!record || typeof record !== 'object') {
    throw new PersistenceError('Encrypted credential record is missing.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }
  if (record.user_id !== undefined && record.user_id !== userId) {
    throw new PersistenceError('Credential record ownership mismatch.', 403, 'CREDENTIAL_OWNERSHIP_MISMATCH');
  }

  const plaintext = decryptWithAad(
    record.encrypted_credentials,
    record.encryption_iv,
    record.encryption_auth_tag,
    record.encryption_algorithm,
    record.encryption_version,
    buildAad(userId, Number(record.encryption_version)),
    options
  );

  try {
    return normalizeCredentialsPayload(JSON.parse(plaintext));
  } catch {
    throw new PersistenceError('Failed to decrypt Google credentials.', 500, 'CREDENTIAL_DECRYPTION_FAILED');
  }
}

function buildSafeMetadata(normalizedCreds, metadata = {}) {
  const scopeList = Array.isArray(metadata.scopes)
    ? metadata.scopes.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : (normalizedCreds.scope ? normalizedCreds.scope.split(/\s+/).filter(Boolean) : []);

  const tokenExpiresAt = metadata.token_expires_at !== undefined
    ? metadata.token_expires_at
    : (normalizedCreds.expiry_date ? new Date(normalizedCreds.expiry_date).toISOString() : null);

  return {
    status: metadata.status || 'connected',
    scopes: [...new Set(scopeList)].slice(0, 50),
    has_refresh_token: Boolean(normalizedCreds.refresh_token),
    token_expires_at: tokenExpiresAt,
    google_email: typeof metadata.google_email === 'string' ? metadata.google_email.trim() : null,
    google_account_id: typeof metadata.google_account_id === 'string' ? metadata.google_account_id.trim() : null,
    last_refreshed_at: metadata.last_refreshed_at || null
  };
}

async function saveCredentials(userId, credentials, metadata = {}, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  const normalized = normalizeCredentialsPayload(credentials);
  const encrypted = encryptCredentials(normalized, {
    userId: id,
    encryptionKey: options.encryptionKey,
    env: options.env
  });
  const safeMeta = buildSafeMetadata(normalized, metadata);
  return repository.upsertConnection(options.serviceClient, id, {
    ...encrypted,
    ...safeMeta
  });
}

async function getCredentials(userId, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  const record = await repository.getConnectionRecord(options.serviceClient, id);
  if (!record) return null;

  const credentials = decryptCredentials(record, {
    userId: id,
    encryptionKey: options.encryptionKey,
    env: options.env
  });

  const metadata = {
    user_id: record.user_id,
    status: record.status,
    scopes: Array.isArray(record.scopes) ? record.scopes : [],
    has_refresh_token: Boolean(record.has_refresh_token),
    token_expires_at: record.token_expires_at || null,
    google_email: record.google_email || null,
    google_account_id: record.google_account_id || null,
    last_refreshed_at: record.last_refreshed_at || null,
    encryption_version: record.encryption_version,
    created_at: record.created_at || null,
    updated_at: record.updated_at || null
  };

  return { userId: id, credentials, metadata };
}

async function getConnectionStatus(userId, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  return repository.getConnectionMetadata(options.serviceClient, id);
}

async function markConnectionStatus(userId, status, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  return repository.updateConnectionStatus(options.serviceClient, id, status);
}

async function deleteCredentials(userId, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  return repository.deleteConnection(options.serviceClient, id);
}

async function storeOAuthState(userId, nonce, codeVerifier, expiresAt, options = {}) {
  const id = owner(userId);
  if (typeof nonce !== 'string' || nonce.trim().length < 16) {
    throw new PersistenceError('Invalid OAuth state nonce.', 400, 'OAUTH_STATE_INVALID');
  }
  if (typeof codeVerifier !== 'string' || codeVerifier.trim().length < 43) {
    throw new PersistenceError('Invalid PKCE code verifier.', 400, 'OAUTH_PKCE_INVALID');
  }
  const repository = options.repository || defaultRepository;
  const encrypted = encryptWithAad(
    codeVerifier.trim(),
    buildOAuthStateAad(id, nonce.trim(), ENCRYPTION_VERSION),
    options
  );
  return repository.saveOAuthState(options.serviceClient, id, {
    nonce: nonce.trim(),
    encrypted_code_verifier: encrypted.ciphertext,
    encryption_iv: encrypted.encryption_iv,
    encryption_auth_tag: encrypted.encryption_auth_tag,
    encryption_algorithm: encrypted.encryption_algorithm,
    encryption_version: encrypted.encryption_version,
    expires_at: typeof expiresAt === 'string' ? expiresAt : new Date(expiresAt).toISOString()
  });
}

async function consumeOAuthState(userId, nonce, options = {}) {
  const id = owner(userId);
  const repository = options.repository || defaultRepository;
  const record = await repository.consumeOAuthState(options.serviceClient, id, nonce);
  if (!record) return null;

  if (record.user_id !== id) {
    throw new PersistenceError('OAuth state ownership mismatch.', 403, 'OAUTH_STATE_USER_MISMATCH');
  }
  const expiresAtMs = Date.parse(record.expires_at);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    return null;
  }

  const codeVerifier = decryptWithAad(
    record.encrypted_code_verifier,
    record.encryption_iv,
    record.encryption_auth_tag,
    record.encryption_algorithm,
    record.encryption_version,
    buildOAuthStateAad(id, record.nonce, Number(record.encryption_version)),
    options
  );
  return {
    nonce: record.nonce,
    userId: record.user_id,
    codeVerifier,
    expiresAt: record.expires_at
  };
}

async function cleanupExpiredOAuthStates(options = {}) {
  const repository = options.repository || defaultRepository;
  const nowIso = Number.isFinite(options.nowMs)
    ? new Date(options.nowMs).toISOString()
    : (typeof options.nowIso === 'string' ? options.nowIso : new Date().toISOString());
  return repository.deleteExpiredOAuthStates(options.serviceClient, {
    nowIso,
    limit: options.limit
  });
}

module.exports = {
  ENCRYPTION_ALGORITHM,
  ENCRYPTION_VERSION,
  IV_LENGTH_BYTES,
  AUTH_TAG_LENGTH_BYTES,
  encryptCredentials,
  decryptCredentials,
  saveCredentials,
  getCredentials,
  getConnectionStatus,
  markConnectionStatus,
  deleteCredentials,
  storeOAuthState,
  consumeOAuthState,
  cleanupExpiredOAuthStates
};
