'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const {
  parseEncryptionKey,
  getGoogleConfig,
  getPublicGoogleStatus,
  assertGoogleEnabledAndConfigured
} = require('../src/integrations/google/googleConfig');
const {
  ENCRYPTION_ALGORITHM,
  ENCRYPTION_VERSION,
  encryptCredentials,
  decryptCredentials,
  saveCredentials,
  getCredentials,
  getConnectionStatus,
  deleteCredentials,
  storeOAuthState,
  consumeOAuthState,
  cleanupExpiredOAuthStates
} = require('../src/integrations/google/googleTokenStore');
const {
  createPkcePair,
  createOAuthState,
  verifyOAuthState,
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
  fetchGoogleUserInfo,
  clearConsumedStatesForTests
} = require('../src/integrations/google/googleOAuth');
const { GoogleClient, assertGoogleApiUrl } = require('../src/integrations/google/googleClient');
const googleRepo = require('../src/persistence/googleConnectionsRepository');
const { createGoogleRouter } = require('../src/routes/googleRoutes');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const VALID_HEX_KEY = crypto.randomBytes(32).toString('hex');
const OTHER_HEX_KEY = crypto.randomBytes(32).toString('hex');
const VALID_BASE64_KEY = crypto.randomBytes(32).toString('base64');
const VALID_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

function makeValidEnv(overrides = {}) {
  return {
    GOOGLE_INTEGRATIONS_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: '1234567890-test.apps.googleusercontent.com',
    GOOGLE_OAUTH_CLIENT_SECRET: 'test-client-secret-value-not-real',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:3456/api/integrations/google/callback',
    GOOGLE_OAUTH_STATE_SIGNING_KEY: VALID_SIGNING_KEY,
    CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: VALID_HEX_KEY,
    INTEGRATION_FRONTEND_URL: 'http://localhost:3456',
    ...overrides
  };
}

function projectColumns(row, selectClause) {
  if (!row || !selectClause) return row;
  const cols = selectClause.split(',').map((c) => c.trim()).filter(Boolean);
  const out = {};
  for (const col of cols) {
    if (Object.prototype.hasOwnProperty.call(row, col)) out[col] = row[col];
  }
  return out;
}

class FakeServiceQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.mode = 'select';
    this.payload = null;
    this.selectClause = null;
    this.returnMode = 'many';
    this.max = undefined;
  }
  select(cols) {
    this.selectClause = cols;
    return this;
  }
  upsert(row, opts = {}) {
    this.mode = 'upsert';
    this.payload = row;
    this.onConflict = opts.onConflict || 'user_id';
    return this;
  }
  insert(row) {
    this.mode = 'insert';
    this.payload = row;
    return this;
  }
  update(patch) {
    this.mode = 'update';
    this.payload = patch;
    return this;
  }
  delete() {
    this.mode = 'delete';
    return this;
  }
  eq(col, val) {
    this.filters.push((row) => row[col] === val);
    return this;
  }
  lt(col, val) {
    this.filters.push((row) => Date.parse(row[col]) < Date.parse(val));
    return this;
  }
  in(col, values) {
    const allowed = new Set(values);
    this.filters.push((row) => allowed.has(row[col]));
    return this;
  }
  limit(value) {
    this.max = value;
    return this;
  }
  single() {
    this.returnMode = 'single';
    return this;
  }
  maybeSingle() {
    this.returnMode = 'maybeSingle';
    return this;
  }
  then(resolve, reject) {
    return Promise.resolve().then(() => this.execute()).then(resolve, reject);
  }
  execute() {
    const rows = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    const matches = (row) => this.filters.every((fn) => fn(row));
    let data = [];
    if (this.mode === 'upsert') {
      const now = new Date().toISOString();
      const idx = rows.findIndex((r) => r[this.onConflict] === this.payload[this.onConflict]);
      let saved;
      if (idx >= 0) {
        saved = { ...rows[idx], ...this.payload, updated_at: now };
        rows[idx] = saved;
      } else {
        saved = { created_at: now, updated_at: now, ...this.payload };
        rows.push(saved);
      }
      data = [projectColumns(saved, this.selectClause)];
    } else if (this.mode === 'insert') {
      const now = new Date().toISOString();
      const saved = { created_at: now, ...this.payload };
      if (this.table === 'google_oauth_states' && rows.some((r) => r.nonce === saved.nonce)) {
        return { data: null, error: { code: '23505' } };
      }
      rows.push(saved);
      data = [projectColumns(saved, this.selectClause)];
    } else if (this.mode === 'update') {
      const now = new Date().toISOString();
      data = rows.filter(matches).map((r) => {
        Object.assign(r, this.payload, { updated_at: now });
        return projectColumns(r, this.selectClause);
      });
    } else if (this.mode === 'delete') {
      const kept = [];
      const removed = [];
      for (const r of rows) {
        if (matches(r)) removed.push(projectColumns(r, this.selectClause));
        else kept.push(r);
      }
      this.client.tables[this.table] = kept;
      data = removed;
    } else {
      data = rows.filter(matches).map((r) => projectColumns(r, this.selectClause));
    }

    if (this.max !== undefined) data = data.slice(0, this.max);

    if (this.returnMode === 'single') {
      return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116' } };
    }
    if (this.returnMode === 'maybeSingle') {
      return { data: data[0] || null, error: null };
    }
    return { data, error: null };
  }
}

class FakeServiceClient {
  constructor() {
    this.tables = {};
  }
  from(table) {
    return new FakeServiceQuery(this, table);
  }
}

async function testConfigurationValidation() {
  // Disabled by default and missing values fail closed.
  const empty = getGoogleConfig({});
  assert.strictEqual(empty.enabled, false);
  assert.strictEqual(empty.configured, false);
  assert.ok(empty.missing.includes('GOOGLE_OAUTH_CLIENT_ID'));
  assert.ok(empty.missing.includes('CONNECTOR_CREDENTIAL_ENCRYPTION_KEY'));
  assert.throws(() => assertGoogleEnabledAndConfigured({}), (err) => err.code === 'GOOGLE_INTEGRATION_DISABLED');

  // Placeholder values must never be accepted.
  const placeholders = getGoogleConfig({
    GOOGLE_INTEGRATIONS_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: 'replace_me',
    GOOGLE_OAUTH_CLIENT_SECRET: 'replace_me',
    GOOGLE_OAUTH_REDIRECT_URI: 'replace_me',
    GOOGLE_OAUTH_STATE_SIGNING_KEY: 'replace_me',
    CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: 'replace_me',
    INTEGRATION_FRONTEND_URL: 'your_frontend_url'
  });
  assert.strictEqual(placeholders.enabled, true);
  assert.strictEqual(placeholders.configured, false);
  assert.ok(placeholders.errors.length >= 6);
  assert.throws(() => assertGoogleEnabledAndConfigured(makeValidEnv({ GOOGLE_OAUTH_CLIENT_SECRET: 'replace_me' })), (err) => err.code === 'GOOGLE_CONFIG_INVALID');

  // Invalid redirect URL, embedded credentials, short signing key, bad encryption keys.
  assert.strictEqual(getGoogleConfig(makeValidEnv({ GOOGLE_OAUTH_REDIRECT_URI: 'ftp://example.com/cb' })).configured, false);
  assert.strictEqual(getGoogleConfig(makeValidEnv({ GOOGLE_OAUTH_REDIRECT_URI: 'https://user:pass@example.com/cb' })).configured, false);
  assert.strictEqual(getGoogleConfig(makeValidEnv({ GOOGLE_OAUTH_REDIRECT_URI: 'https://example.com/cb?foo=bar' })).configured, false);
  assert.strictEqual(getGoogleConfig(makeValidEnv({ GOOGLE_OAUTH_STATE_SIGNING_KEY: 'short-key' })).configured, false);

  assert.throws(() => parseEncryptionKey(''), (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_MISSING');
  assert.throws(() => parseEncryptionKey('replace_me'), (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_INVALID');
  assert.throws(() => parseEncryptionKey('deadbeef'), (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_INVALID');
  assert.throws(() => parseEncryptionKey(Buffer.alloc(16, 1).toString('base64')), (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_INVALID');
  assert.throws(() => parseEncryptionKey(`${VALID_HEX_KEY}ab`), (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_INVALID');

  // Valid hex & base64 32-byte keys pass.
  assert.strictEqual(parseEncryptionKey(VALID_HEX_KEY).length, 32);
  assert.strictEqual(parseEncryptionKey(VALID_BASE64_KEY).length, 32);
  assert.strictEqual(getGoogleConfig(makeValidEnv({ CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: VALID_BASE64_KEY })).configured, true);

  // Public status never exposes secrets.
  const validEnv = makeValidEnv();
  const status = getPublicGoogleStatus(validEnv);
  assert.strictEqual(status.ready, true);
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes(validEnv.GOOGLE_OAUTH_CLIENT_SECRET));
  assert.ok(!serialized.includes(validEnv.GOOGLE_OAUTH_STATE_SIGNING_KEY));
  assert.ok(!serialized.includes(validEnv.CONNECTOR_CREDENTIAL_ENCRYPTION_KEY));
}

function testEncryptionAndDecryption() {
  const sampleCreds = {
    access_token: 'ya29.fake-access-token-value',
    refresh_token: '1//0gfake-refresh-token-value',
    token_type: 'Bearer',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    expiry_date: Date.now() + 3600_000
  };

  const enc1 = encryptCredentials(sampleCreds, { userId: USER_A, encryptionKey: VALID_HEX_KEY });
  const enc2 = encryptCredentials(sampleCreds, { userId: USER_A, encryptionKey: VALID_HEX_KEY });

  assert.strictEqual(enc1.encryption_algorithm, ENCRYPTION_ALGORITHM);
  assert.strictEqual(enc1.encryption_version, ENCRYPTION_VERSION);
  assert.notStrictEqual(enc1.encryption_iv, enc2.encryption_iv, 'Fresh IV must be used per encryption.');
  assert.notStrictEqual(enc1.encrypted_credentials, enc2.encrypted_credentials);
  assert.ok(!JSON.stringify(enc1).includes(sampleCreds.access_token));
  assert.ok(!JSON.stringify(enc1).includes(sampleCreds.refresh_token));

  const dec = decryptCredentials({ user_id: USER_A, ...enc1 }, { userId: USER_A, encryptionKey: VALID_HEX_KEY });
  assert.strictEqual(dec.access_token, sampleCreds.access_token);
  assert.strictEqual(dec.refresh_token, sampleCreds.refresh_token);
  assert.strictEqual(dec.token_type, 'Bearer');
  assert.strictEqual(dec.scope, sampleCreds.scope);
  assert.strictEqual(dec.expiry_date, sampleCreds.expiry_date);

  // Wrong key fails safely.
  assert.throws(
    () => decryptCredentials({ user_id: USER_A, ...enc1 }, { userId: USER_A, encryptionKey: OTHER_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_DECRYPTION_FAILED' && !err.message.includes(sampleCreds.access_token)
  );

  // Tampered ciphertext fails GCM auth check.
  const cipherBuf = Buffer.from(enc1.encrypted_credentials, 'base64');
  cipherBuf[0] ^= 0xff;
  assert.throws(
    () => decryptCredentials({ user_id: USER_A, ...enc1, encrypted_credentials: cipherBuf.toString('base64') }, { userId: USER_A, encryptionKey: VALID_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_DECRYPTION_FAILED'
  );

  // Tampered auth tag fails.
  const tagBuf = Buffer.from(enc1.encryption_auth_tag, 'base64');
  tagBuf[tagBuf.length - 1] ^= 0x01;
  assert.throws(
    () => decryptCredentials({ user_id: USER_A, ...enc1, encryption_auth_tag: tagBuf.toString('base64') }, { userId: USER_A, encryptionKey: VALID_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_DECRYPTION_FAILED'
  );

  // Tampered IV fails.
  const ivBuf = Buffer.from(enc1.encryption_iv, 'base64');
  ivBuf[0] ^= 0x01;
  assert.throws(
    () => decryptCredentials({ user_id: USER_A, ...enc1, encryption_iv: ivBuf.toString('base64') }, { userId: USER_A, encryptionKey: VALID_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_DECRYPTION_FAILED'
  );

  // Cross-user ciphertext swap fails both ownership check and AAD check.
  assert.throws(
    () => decryptCredentials({ user_id: USER_A, ...enc1 }, { userId: USER_B, encryptionKey: VALID_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_OWNERSHIP_MISMATCH'
  );
  assert.throws(
    () => decryptCredentials({ user_id: USER_B, ...enc1 }, { userId: USER_B, encryptionKey: VALID_HEX_KEY }),
    (err) => err.code === 'CREDENTIAL_DECRYPTION_FAILED'
  );

  // Missing encryption key fails safely.
  assert.throws(
    () => encryptCredentials(sampleCreds, { userId: USER_A, encryptionKey: '' }),
    (err) => err.code === 'GOOGLE_ENCRYPTION_KEY_MISSING'
  );
}

async function testOAuthStateAndExchange() {
  clearConsumedStatesForTests();
  const baseTime = 1_700_000_000_000;
  const created = createOAuthState(USER_A, { signingKey: VALID_SIGNING_KEY, nowMs: baseTime, ttlMs: 60_000 });
  assert.ok(created.state.includes('.'));

  // Valid verification bound to USER_A.
  const verified = verifyOAuthState(created.state, { signingKey: VALID_SIGNING_KEY, expectedUserId: USER_A, nowMs: baseTime + 5_000 });
  assert.strictEqual(verified.valid, true);
  assert.strictEqual(verified.userId, USER_A);

  // Replay rejected.
  assert.throws(
    () => verifyOAuthState(created.state, { signingKey: VALID_SIGNING_KEY, expectedUserId: USER_A, nowMs: baseTime + 6_000 }),
    (err) => err.code === 'OAUTH_STATE_REPLAYED'
  );

  // Wrong user binding rejected.
  const stateForA = createOAuthState(USER_A, { signingKey: VALID_SIGNING_KEY, nowMs: baseTime, ttlMs: 60_000 });
  assert.throws(
    () => verifyOAuthState(stateForA.state, { signingKey: VALID_SIGNING_KEY, expectedUserId: USER_B, nowMs: baseTime + 1_000 }),
    (err) => err.code === 'OAUTH_STATE_USER_MISMATCH'
  );

  // Expired state rejected.
  const expiring = createOAuthState(USER_A, { signingKey: VALID_SIGNING_KEY, nowMs: baseTime, ttlMs: 1_000 });
  assert.throws(
    () => verifyOAuthState(expiring.state, { signingKey: VALID_SIGNING_KEY, expectedUserId: USER_A, nowMs: baseTime + 1_000 }),
    (err) => err.code === 'OAUTH_STATE_EXPIRED'
  );

  // Tampered payload rejected.
  const [payloadPart, sigPart] = expiring.state.split('.');
  const decoded = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  decoded.uid = USER_B;
  const forged = `${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${sigPart}`;
  assert.throws(
    () => verifyOAuthState(forged, { signingKey: VALID_SIGNING_KEY, expectedUserId: USER_B, nowMs: baseTime + 100 }),
    (err) => err.code === 'OAUTH_STATE_INVALID'
  );

  // Wrong signing key & malformed state rejected.
  assert.throws(() => verifyOAuthState(expiring.state, { signingKey: OTHER_HEX_KEY, nowMs: baseTime + 100 }), (err) => err.code === 'OAUTH_STATE_INVALID');
  assert.throws(() => verifyOAuthState('not-a-valid-state', { signingKey: VALID_SIGNING_KEY }), (err) => err.code === 'OAUTH_STATE_INVALID');
  assert.throws(() => createOAuthState(USER_A, { signingKey: 'too-short' }), (err) => err.code === 'GOOGLE_CONFIG_INVALID');

  // Build authorization URL.
  const env = makeValidEnv();
  const auth = buildAuthorizationUrl({ userId: USER_A, env, codeChallenge: 'pkce-challenge-abc' });
  const parsedUrl = new URL(auth.url);
  assert.strictEqual(parsedUrl.origin, 'https://accounts.google.com');
  assert.strictEqual(parsedUrl.searchParams.get('client_id'), env.GOOGLE_OAUTH_CLIENT_ID);
  assert.strictEqual(parsedUrl.searchParams.get('redirect_uri'), env.GOOGLE_OAUTH_REDIRECT_URI);
  assert.strictEqual(parsedUrl.searchParams.get('response_type'), 'code');
  assert.strictEqual(parsedUrl.searchParams.get('access_type'), 'offline');
  assert.strictEqual(parsedUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.strictEqual(parsedUrl.searchParams.get('state'), auth.state);

  // Invalid scope rejected.
  assert.throws(() => buildAuthorizationUrl({ userId: USER_A, env, scopes: ['https://evil.example/scope'] }), (err) => err.code === 'INVALID_OAUTH_SCOPE');

  // Code exchange (mocked HTTP) success & sanitized failure.
  let seenBody = '';
  const exchanged = await exchangeCodeForTokens({
    code: 'mock-auth-code-12345',
    env,
    fetchImpl: async (url, init) => {
      assert.strictEqual(url, 'https://oauth2.googleapis.com/token');
      seenBody = init.body;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'ya29.mock-exchanged-access',
          refresh_token: '1//0gmock-exchanged-refresh',
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/drive.readonly',
          expires_in: 3600
        })
      };
    }
  });
  assert.ok(seenBody.includes('grant_type=authorization_code'));
  assert.strictEqual(exchanged.access_token, 'ya29.mock-exchanged-access');
  assert.strictEqual(exchanged.refresh_token, '1//0gmock-exchanged-refresh');
  assert.ok(Number.isFinite(exchanged.expiry_date));

  await assert.rejects(
    () => exchangeCodeForTokens({
      code: 'secret-code-99999',
      env,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: `Bad secret ${env.GOOGLE_OAUTH_CLIENT_SECRET} and secret-code-99999` })
      })
    }),
    (err) => err.code === 'OAUTH_EXCHANGE_REJECTED' && !err.message.includes(env.GOOGLE_OAUTH_CLIENT_SECRET) && !err.message.includes('secret-code-99999')
  );
}

async function testTokenStoreOwnershipIsolation() {
  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  const credsA = {
    access_token: 'ya29.user-a-access-secret',
    refresh_token: '1//0guser-a-refresh-secret',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    expiry_date: Date.now() + 3600_000
  };

  const savedMeta = await saveCredentials(USER_A, credsA, { google_email: 'usera@example.com' }, { serviceClient, env });
  assert.strictEqual(savedMeta.user_id, USER_A);
  assert.strictEqual(savedMeta.has_refresh_token, true);
  assert.strictEqual(savedMeta.google_email, 'usera@example.com');
  assert.strictEqual(savedMeta.encrypted_credentials, undefined);
  assert.ok(!JSON.stringify(savedMeta).includes(credsA.access_token));
  assert.ok(!JSON.stringify(savedMeta).includes(credsA.refresh_token));

  // Verify raw DB table stores ONLY ciphertext, never plaintext tokens.
  const rawRow = serviceClient.tables.google_connections[0];
  assert.ok(rawRow.encrypted_credentials);
  assert.ok(!JSON.stringify(rawRow).includes(credsA.access_token));
  assert.ok(!JSON.stringify(rawRow).includes(credsA.refresh_token));

  // User A can decrypt own credentials; User B gets null.
  const fetchedA = await getCredentials(USER_A, { serviceClient, env });
  assert.strictEqual(fetchedA.credentials.access_token, credsA.access_token);
  assert.strictEqual(fetchedA.credentials.refresh_token, credsA.refresh_token);
  assert.strictEqual(await getCredentials(USER_B, { serviceClient, env }), null);

  // Status lookup never returns encrypted payload or tokens.
  const statusA = await getConnectionStatus(USER_A, { serviceClient });
  assert.strictEqual(statusA.status, 'connected');
  assert.strictEqual(statusA.encrypted_credentials, undefined);
  assert.strictEqual(await getConnectionStatus(USER_B, { serviceClient }), null);

  // User B delete does NOT remove User A's record.
  const delB = await deleteCredentials(USER_B, { serviceClient });
  assert.strictEqual(delB.deleted, false);
  assert.strictEqual(serviceClient.tables.google_connections.length, 1);

  // Repository rejects plaintext token fields.
  await assert.rejects(
    () => googleRepo.upsertConnection(serviceClient, USER_A, {
      ...rawRow,
      access_token: 'plaintext-must-fail'
    }),
    (err) => err.code === 'VALIDATION_ERROR'
  );

  // User A delete removes User A's record.
  const delA = await deleteCredentials(USER_A, { serviceClient });
  assert.strictEqual(delA.deleted, true);
  assert.strictEqual(await getCredentials(USER_A, { serviceClient, env }), null);
}

async function testGoogleClientFoundation() {
  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  assert.throws(() => assertGoogleApiUrl('http://www.googleapis.com/drive/v3/files'), (err) => err.code === 'DISALLOWED_GOOGLE_HOST');
  assert.throws(() => assertGoogleApiUrl('https://evil.example.com/drive/v3/files'), (err) => err.code === 'DISALLOWED_GOOGLE_HOST');
  assert.strictEqual(assertGoogleApiUrl('https://www.googleapis.com/drive/v3/about'), 'https://www.googleapis.com/drive/v3/about');

  const client = new GoogleClient({ userId: USER_A, serviceClient, env });
  await assert.rejects(() => client.getAuthorizedAccessToken(), (err) => err.code === 'GOOGLE_NOT_CONNECTED');

  await saveCredentials(USER_A, { access_token: 'expired-token', expiry_date: Date.now() - 10_000 }, {}, { serviceClient, env });
  await assert.rejects(() => client.getAuthorizedAccessToken(), (err) => err.code === 'GOOGLE_TOKEN_EXPIRED');

  // Refresh preserves existing refresh_token when Google omits it, and single-flight deduplicates concurrent refreshes.
  await saveCredentials(USER_A, {
    access_token: 'old-access-token',
    refresh_token: 'preserved-refresh-token-abc',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    expiry_date: Date.now() - 10_000
  }, { google_email: 'a@example.com' }, { serviceClient, env });
  let refreshCalls = 0;
  const refreshingClient = new GoogleClient({
    userId: USER_A,
    serviceClient,
    env,
    fetchImpl: async (url, init) => {
      assert.strictEqual(url, 'https://oauth2.googleapis.com/token');
      refreshCalls += 1;
      assert.ok(String(init.body).includes('grant_type=refresh_token'));
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'new-refreshed-access-token',
          token_type: 'Bearer',
          expires_in: 3600
        })
      };
    }
  });
  const [t1, t2] = await Promise.all([
    refreshingClient.getAuthorizedAccessToken(),
    refreshingClient.getAuthorizedAccessToken()
  ]);
  assert.strictEqual(t1, 'new-refreshed-access-token');
  assert.strictEqual(t2, 'new-refreshed-access-token');
  assert.strictEqual(refreshCalls, 1, 'Concurrent refreshes must be single-flight.');
  const afterRefresh = await getCredentials(USER_A, { serviceClient, env });
  assert.strictEqual(afterRefresh.credentials.access_token, 'new-refreshed-access-token');
  assert.strictEqual(afterRefresh.credentials.refresh_token, 'preserved-refresh-token-abc');
  assert.ok(afterRefresh.metadata.last_refreshed_at);

  // Revoked refresh token marks connection revoked safely.
  await saveCredentials(USER_A, {
    access_token: 'stale-access',
    refresh_token: 'revoked-refresh-token',
    expiry_date: Date.now() - 10_000
  }, {}, { serviceClient, env });
  const revokedClient = new GoogleClient({
    userId: USER_A,
    serviceClient,
    env,
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
    })
  });
  await assert.rejects(() => revokedClient.getAuthorizedAccessToken(), (err) => err.code === 'GOOGLE_TOKEN_REVOKED');
  const revokedStatus = await getConnectionStatus(USER_A, { serviceClient });
  assert.strictEqual(revokedStatus.status, 'revoked');

  // Transient network failure must NOT mark connection as revoked.
  await saveCredentials(USER_A, {
    access_token: 'valid-old-access',
    refresh_token: 'still-good-refresh-token',
    expiry_date: Date.now() - 10_000
  }, {}, { serviceClient, env });
  const transientClient = new GoogleClient({
    userId: USER_A,
    serviceClient,
    env,
    fetchImpl: async () => { throw new Error('temporary network outage'); }
  });
  await assert.rejects(() => transientClient.getAuthorizedAccessToken(), (err) => err.code === 'OAUTH_NETWORK_ERROR');
  const afterTransient = await getConnectionStatus(USER_A, { serviceClient });
  assert.strictEqual(afterTransient.status, 'connected', 'Transient network failure must not mark credentials revoked.');
  const stillThere = await getCredentials(USER_A, { serviceClient, env });
  assert.strictEqual(stillThere.credentials.refresh_token, 'still-good-refresh-token');

  await saveCredentials(USER_A, { access_token: 'valid-token-xyz', expiry_date: Date.now() + 600_000 }, {}, { serviceClient, env });
  let authHeader = null;
  const authedClient = new GoogleClient({
    userId: USER_A,
    serviceClient,
    env,
    fetchImpl: async (_url, init) => {
      authHeader = init.headers.Authorization;
      return { ok: true, status: 200 };
    }
  });
  await authedClient.authorizedFetch('https://www.googleapis.com/oauth2/v2/userinfo');
  assert.strictEqual(authHeader, 'Bearer valid-token-xyz');
}

async function testGoogleRoutes() {
  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  await saveCredentials(USER_A, { access_token: 'secret-route-token', refresh_token: 'secret-refresh-token', expiry_date: Date.now() + 600_000 }, { google_email: 'a@example.com' }, { serviceClient, env });

  const app = express();
  app.use('/api/integrations/google', createGoogleRouter({
    env,
    serviceClient,
    authMiddleware: (req, res, next) => {
      const hdr = req.get('x-test-user');
      if (!hdr) return res.status(401).json({ ok: false, error: 'Auth required' });
      req.authUserId = hdr;
      return next();
    }
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/integrations/google/status`);
    assert.strictEqual(unauth.status, 401);

    const statusA = await fetch(`${baseUrl}/api/integrations/google/status`, { headers: { 'x-test-user': USER_A } });
    assert.strictEqual(statusA.status, 200);
    const bodyA = await statusA.json();
    assert.strictEqual(bodyA.ok, true);
    assert.strictEqual(bodyA.connection.google_email, 'a@example.com');
    const serializedA = JSON.stringify(bodyA);
    assert.ok(!serializedA.includes('secret-route-token'));
    assert.ok(!serializedA.includes('secret-refresh-token'));
    assert.ok(!serializedA.includes('encrypted_credentials'));
    assert.ok(!serializedA.includes(env.GOOGLE_OAUTH_CLIENT_SECRET));

    // User B cannot see or delete User A's connection.
    const statusB = await fetch(`${baseUrl}/api/integrations/google/status`, { headers: { 'x-test-user': USER_B } });
    assert.strictEqual((await statusB.json()).connection, null);
    const delB = await fetch(`${baseUrl}/api/integrations/google/connection`, { method: 'DELETE', headers: { 'x-test-user': USER_B } });
    assert.strictEqual((await delB.json()).deleted, false);

    // User A can disconnect self; subsequent status returns null and GoogleClient fails closed.
    const delA = await fetch(`${baseUrl}/api/integrations/google/connection`, { method: 'DELETE', headers: { 'x-test-user': USER_A } });
    assert.strictEqual((await delA.json()).deleted, true);
    const afterDelStatus = await (await fetch(`${baseUrl}/api/integrations/google/status`, { headers: { 'x-test-user': USER_A } })).json();
    assert.strictEqual(afterDelStatus.connection, null);
    const disconnectedClient = new GoogleClient({ userId: USER_A, serviceClient, env });
    await assert.rejects(() => disconnectedClient.getAuthorizedAccessToken(), (err) => err.code === 'GOOGLE_NOT_CONNECTED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  await testOAuthRoutesFlow();
}

async function testOAuthRoutesFlow() {
  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  let currentNow = 1_700_000_000_000;
  let mockFetchHandler = null;

  const app = express();
  app.use('/api/integrations/google', createGoogleRouter({
    env,
    serviceClient,
    nowMs: () => currentNow,
    fetchImpl: (...args) => mockFetchHandler(...args),
    authMiddleware: (req, res, next) => {
      const hdr = req.get('x-test-user');
      if (!hdr) return res.status(401).json({ ok: false, error: 'Auth required' });
      req.authUserId = hdr;
      return next();
    }
  }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const getNoRedirect = (pathAndQuery, user) => fetch(`${baseUrl}${pathAndQuery}`, {
    redirect: 'manual',
    headers: user ? { 'x-test-user': user } : {}
  });

  try {
    // 1. Unauthenticated /connect rejected.
    const unauthConnect = await getNoRedirect('/api/integrations/google/connect');
    assert.strictEqual(unauthConnect.status, 401);

    // 2. Successful /connect creates authorizationUrl + encrypted PKCE verifier row.
    const connectRes = await getNoRedirect('/api/integrations/google/connect', USER_A);
    assert.strictEqual(connectRes.status, 200);
    const connectBody = await connectRes.json();
    assert.strictEqual(connectBody.ok, true);
    const authUrl = new URL(connectBody.authorizationUrl);
    assert.strictEqual(authUrl.origin, 'https://accounts.google.com');
    assert.strictEqual(authUrl.searchParams.get('access_type'), 'offline');
    assert.strictEqual(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authUrl.searchParams.get('code_challenge'));
    assert.ok(authUrl.searchParams.get('scope').includes('https://www.googleapis.com/auth/drive.readonly'));
    assert.ok(!JSON.stringify(connectBody).includes(env.GOOGLE_OAUTH_CLIENT_SECRET));
    assert.strictEqual(serviceClient.tables.google_oauth_states.length, 1);
    const stateParam = authUrl.searchParams.get('state');

    // 3. Google authorization denial redirects safely (no auth header required on callback).
    const deniedRes = await getNoRedirect('/api/integrations/google/callback?error=access_denied');
    assert.strictEqual(deniedRes.status, 302);
    assert.strictEqual(deniedRes.headers.get('location'), `${env.INTEGRATION_FRONTEND_URL}/?google_status=error&google_error=access_denied`);

    // 4. Cross-user state consumption rejected directly at token store level (row remains intact for USER_A).
    const stateRowNonce = JSON.parse(Buffer.from(stateParam.split('.')[0], 'base64url').toString('utf8')).nonce;
    assert.strictEqual(await consumeOAuthState(USER_B, stateRowNonce, { serviceClient, env, nowMs: currentNow }), null);
    assert.strictEqual(serviceClient.tables.google_oauth_states.length, 1, 'State must not be consumed by another user.');

    // 5. Invalid/forged state rejected without auth header.
    const invalidRes = await getNoRedirect('/api/integrations/google/callback?code=abc&state=forged.state');
    assert.strictEqual(invalidRes.status, 302);
    assert.ok(invalidRes.headers.get('location').includes('google_error=invalid_state'));

    // 6. Expired state rejected without auth header.
    const expConnect = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const expState = new URL(expConnect.authorizationUrl).searchParams.get('state');
    currentNow += 11 * 60 * 1000;
    const expiredRes = await getNoRedirect(`/api/integrations/google/callback?code=abc&state=${encodeURIComponent(expState)}`);
    assert.strictEqual(expiredRes.status, 302);
    assert.ok(expiredRes.headers.get('location').includes('google_error=state_expired'));
    currentNow -= 11 * 60 * 1000;

    // 7. Missing PKCE verifier / consumed state rejected without auth header.
    const missingPkceConnect = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const missingPkceState = new URL(missingPkceConnect.authorizationUrl).searchParams.get('state');
    serviceClient.tables.google_oauth_states = serviceClient.tables.google_oauth_states.slice(0, 2);
    const missingPkceRes = await getNoRedirect(`/api/integrations/google/callback?code=abc&state=${encodeURIComponent(missingPkceState)}`);
    assert.strictEqual(missingPkceRes.status, 302);
    assert.ok(missingPkceRes.headers.get('location').includes('google_error=state_replayed'));

    // 8. Successful /callback WITHOUT Authorization header:
    //    - Derives user ID exclusively from signed state (ignores spoofed ?user_id=USER_B).
    //    - Exchanges code with decrypted PKCE verifier.
    //    - Stores encrypted tokens for USER_A, nothing for USER_B.
    //    - Redirects cleanly with zero credential/PKCE leakage.
    let capturedCodeVerifier = null;
    mockFetchHandler = async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        capturedCodeVerifier = new URLSearchParams(init.body).get('code_verifier');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'ya29.callback-access-secret',
            refresh_token: '1//0gcallback-refresh-secret',
            token_type: 'Bearer',
            scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/userinfo.email',
            expires_in: 3600
          })
        };
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        assert.strictEqual(init.headers.Authorization, 'Bearer ya29.callback-access-secret');
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'google-uid-42', email: 'driveuser@example.com' })
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const okCallback = await getNoRedirect(`/api/integrations/google/callback?code=valid-code-123&state=${encodeURIComponent(stateParam)}&user_id=${USER_B}`);
    assert.strictEqual(okCallback.status, 302);
    const okLocation = okCallback.headers.get('location');
    assert.strictEqual(okLocation, `${env.INTEGRATION_FRONTEND_URL}/?google_status=connected`);
    assert.ok(!okLocation.includes('ya29.'));
    assert.ok(!okLocation.includes('refresh'));
    assert.ok(!okLocation.includes(capturedCodeVerifier));
    assert.ok(capturedCodeVerifier && capturedCodeVerifier.length >= 43);

    const savedA = await getCredentials(USER_A, { serviceClient, env });
    assert.strictEqual(savedA.credentials.access_token, 'ya29.callback-access-secret');
    assert.strictEqual(savedA.credentials.refresh_token, '1//0gcallback-refresh-secret');
    assert.strictEqual(savedA.metadata.google_email, 'driveuser@example.com');
    assert.strictEqual(savedA.metadata.google_account_id, 'google-uid-42');
    assert.strictEqual(await getCredentials(USER_B, { serviceClient, env }), null, 'Spoofed user_id query param must never receive credentials.');
    const rawConn = serviceClient.tables.google_connections.find((r) => r.user_id === USER_A);
    assert.ok(!JSON.stringify(rawConn).includes('ya29.callback-access-secret'));
    assert.ok(!JSON.stringify(rawConn).includes('1//0gcallback-refresh-secret'));

    // 9. Replay of consumed state fails without auth header.
    const replayRes = await getNoRedirect(`/api/integrations/google/callback?code=valid-code-123&state=${encodeURIComponent(stateParam)}`);
    assert.strictEqual(replayRes.status, 302);
    assert.ok(replayRes.headers.get('location').includes('google_error=state_replayed'));

    // 9b. Concurrent callback attempts with the same state: exactly one succeeds, one fails with state_replayed.
    const raceConnect = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const raceState = new URL(raceConnect.authorizationUrl).searchParams.get('state');
    const [race1, race2] = await Promise.all([
      getNoRedirect(`/api/integrations/google/callback?code=race-code&state=${encodeURIComponent(raceState)}`),
      getNoRedirect(`/api/integrations/google/callback?code=race-code&state=${encodeURIComponent(raceState)}`)
    ]);
    const raceLocations = [race1.headers.get('location'), race2.headers.get('location')].sort();
    assert.strictEqual(raceLocations[0], `${env.INTEGRATION_FRONTEND_URL}/?google_status=connected`);
    assert.strictEqual(raceLocations[1], `${env.INTEGRATION_FRONTEND_URL}/?google_status=error&google_error=state_replayed`);

    // 10. Reconnect omitting refresh_token preserves previous refresh_token.
    const reconnect = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const reconnectState = new URL(reconnect.authorizationUrl).searchParams.get('state');
    mockFetchHandler = async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.new-access-only', expires_in: 3600 }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 'google-uid-42', email: 'driveuser@example.com' }) };
    };
    const reconnectCb = await getNoRedirect(`/api/integrations/google/callback?code=reconnect-code&state=${encodeURIComponent(reconnectState)}`);
    assert.strictEqual(reconnectCb.headers.get('location'), `${env.INTEGRATION_FRONTEND_URL}/?google_status=connected`);
    const afterReconnect = await getCredentials(USER_A, { serviceClient, env });
    assert.strictEqual(afterReconnect.credentials.access_token, 'ya29.new-access-only');
    assert.strictEqual(afterReconnect.credentials.refresh_token, '1//0gcallback-refresh-secret');

    // 11. Token exchange failure redirects safely AND preserves existing valid connection.
    const failEx = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const failExState = new URL(failEx.authorizationUrl).searchParams.get('state');
    mockFetchHandler = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'super-secret-detail' }) });
    const failExRes = await getNoRedirect(`/api/integrations/google/callback?code=bad&state=${encodeURIComponent(failExState)}`);
    assert.strictEqual(failExRes.headers.get('location'), `${env.INTEGRATION_FRONTEND_URL}/?google_status=error&google_error=token_exchange_failed`);
    assert.strictEqual((await getCredentials(USER_A, { serviceClient, env })).credentials.access_token, 'ya29.new-access-only');

    // 12. Invalid token response (no access_token) redirects safely.
    const badTok = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const badTokState = new URL(badTok.authorizationUrl).searchParams.get('state');
    mockFetchHandler = async () => ({ ok: true, status: 200, json: async () => ({ token_type: 'Bearer' }) });
    const badTokRes = await getNoRedirect(`/api/integrations/google/callback?code=badtok&state=${encodeURIComponent(badTokState)}`);
    assert.strictEqual(badTokRes.headers.get('location'), `${env.INTEGRATION_FRONTEND_URL}/?google_status=error&google_error=token_exchange_failed`);

    // 13. Google identity lookup failure redirects safely AND preserves existing valid connection.
    const badInfo = await (await getNoRedirect('/api/integrations/google/connect', USER_A)).json();
    const badInfoState = new URL(badInfo.authorizationUrl).searchParams.get('state');
    mockFetchHandler = async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.ok-info-fail', expires_in: 3600 }) };
      }
      return { ok: false, status: 500, json: async () => ({ error: 'internal' }) };
    };
    const badInfoRes = await getNoRedirect(`/api/integrations/google/callback?code=badinfo&state=${encodeURIComponent(badInfoState)}`);
    assert.strictEqual(badInfoRes.headers.get('location'), `${env.INTEGRATION_FRONTEND_URL}/?google_status=error&google_error=userinfo_failed`);
    assert.strictEqual((await getCredentials(USER_A, { serviceClient, env })).credentials.access_token, 'ya29.new-access-only');

    // 14. Bounded expired-state cleanup removes only expired states and preserves active ones.
    const pkceClean = createPkcePair();
    await storeOAuthState(USER_A, 'expired-nonce-0001', pkceClean.codeVerifier, currentNow - 5000, { serviceClient, env });
    await storeOAuthState(USER_A, 'expired-nonce-0002', pkceClean.codeVerifier, currentNow - 2000, { serviceClient, env });
    await storeOAuthState(USER_B, 'active-nonce-00001', pkceClean.codeVerifier, currentNow + 600_000, { serviceClient, env });
    const cleanedLimited = await cleanupExpiredOAuthStates({ serviceClient, nowMs: currentNow, limit: 1 });
    assert.strictEqual(cleanedLimited.deleted, 1);
    const cleanedRest = await cleanupExpiredOAuthStates({ serviceClient, nowMs: currentNow, limit: 100 });
    assert.ok(cleanedRest.deleted >= 1);
    const remainingNonces = serviceClient.tables.google_oauth_states.map((r) => r.nonce);
    assert.ok(remainingNonces.includes('active-nonce-00001'), 'Active OAuth state must never be deleted by cleanup.');
    assert.ok(!remainingNonces.includes('expired-nonce-0001') && !remainingNonces.includes('expired-nonce-0002'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function testMigrationSecurity() {
  const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', '002_google_connections.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.ok(/create table public\.google_connections/i.test(sql));
  assert.ok(/user_id uuid primary key references auth\.users\(id\)/i.test(sql));
  assert.ok(/alter table public\.google_connections enable row level security/i.test(sql));
  assert.ok(/revoke all on table public\.google_connections from public, anon, authenticated/i.test(sql));
  assert.ok(/grant select, insert, update, delete on table public\.google_connections to service_role/i.test(sql));
  assert.ok(!/create policy .* on public\.google_connections/i.test(sql), 'Must not grant RLS policies to authenticated/anon users.');

  const stateMigrationPath = path.join(__dirname, '..', 'supabase', 'migrations', '003_google_oauth_states.sql');
  const stateSql = fs.readFileSync(stateMigrationPath, 'utf8');
  assert.ok(/create table public\.google_oauth_states/i.test(stateSql));
  assert.ok(/alter table public\.google_oauth_states enable row level security/i.test(stateSql));
  assert.ok(/revoke all on table public\.google_oauth_states from public, anon, authenticated/i.test(stateSql));
  assert.ok(/grant select, insert, delete on table public\.google_oauth_states to service_role/i.test(stateSql));
  assert.ok(!/create policy .* on public\.google_oauth_states/i.test(stateSql));
}

async function main() {
  await testConfigurationValidation();
  testEncryptionAndDecryption();
  await testOAuthStateAndExchange();
  await testTokenStoreOwnershipIsolation();
  await testGoogleClientFoundation();
  await testGoogleRoutes();
  testMigrationSecurity();
  console.log('Google integration foundation verification passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
