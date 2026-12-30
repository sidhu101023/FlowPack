'use strict';

const { z } = require('zod');
const { getSupabaseClient } = require('../supabaseClient');
const { owner, parse, runQuery, assertClient } = require('./common');

const TABLE_NAME = 'google_connections';
const OAUTH_STATES_TABLE = 'google_oauth_states';

const METADATA_COLUMNS = [
  'user_id',
  'status',
  'scopes',
  'has_refresh_token',
  'token_expires_at',
  'google_email',
  'google_account_id',
  'last_refreshed_at',
  'encryption_version',
  'created_at',
  'updated_at'
].join(',');

const RECORD_COLUMNS = [
  'user_id',
  'encrypted_credentials',
  'encryption_iv',
  'encryption_auth_tag',
  'encryption_algorithm',
  'encryption_version',
  'status',
  'scopes',
  'has_refresh_token',
  'token_expires_at',
  'google_email',
  'google_account_id',
  'last_refreshed_at',
  'created_at',
  'updated_at'
].join(',');

const OAUTH_STATE_COLUMNS = [
  'nonce',
  'user_id',
  'encrypted_code_verifier',
  'encryption_iv',
  'encryption_auth_tag',
  'encryption_algorithm',
  'encryption_version',
  'expires_at',
  'created_at'
].join(',');

const upsertConnectionSchema = z.object({
  encrypted_credentials: z.string().min(1).max(32768),
  encryption_iv: z.string().min(1).max(128),
  encryption_auth_tag: z.string().min(1).max(128),
  encryption_algorithm: z.literal('aes-256-gcm'),
  encryption_version: z.number().int().positive(),
  status: z.enum(['connected', 'revoked', 'expired', 'error']).default('connected'),
  scopes: z.array(z.string().min(1).max(256)).max(50).default([]),
  has_refresh_token: z.boolean().default(false),
  token_expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  google_email: z.string().trim().max(320).nullable().optional(),
  google_account_id: z.string().trim().max(128).nullable().optional(),
  last_refreshed_at: z.string().datetime({ offset: true }).nullable().optional()
}).strict();

const updateStatusSchema = z.object({
  status: z.enum(['connected', 'revoked', 'expired', 'error'])
}).strict();

const createOAuthStateSchema = z.object({
  nonce: z.string().min(16).max(128),
  encrypted_code_verifier: z.string().min(1).max(4096),
  encryption_iv: z.string().min(1).max(128),
  encryption_auth_tag: z.string().min(1).max(128),
  encryption_algorithm: z.literal('aes-256-gcm'),
  encryption_version: z.number().int().positive(),
  expires_at: z.string().datetime({ offset: true })
}).strict();

function resolveServiceClient(providedClient) {
  const client = providedClient || getSupabaseClient('service');
  assertClient(client);
  return client;
}

async function upsertConnection(client, userId, input) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const values = parse(upsertConnectionSchema, input, 'Google connection');
  const row = {
    user_id: id,
    ...values
  };
  const { data } = await runQuery(
    serviceClient
      .from(TABLE_NAME)
      .upsert(row, { onConflict: 'user_id' })
      .select(METADATA_COLUMNS)
      .single(),
    'google connection save'
  );
  return data;
}

// Internal backend-only lookup; returns encrypted credential columns for decryption inside googleTokenStore.js.
async function getConnectionRecord(client, userId) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const { data } = await runQuery(
    serviceClient
      .from(TABLE_NAME)
      .select(RECORD_COLUMNS)
      .eq('user_id', id)
      .maybeSingle(),
    'google connection lookup'
  );
  return data || null;
}

// Safe metadata lookup that never selects encrypted credential columns.
async function getConnectionMetadata(client, userId) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const { data } = await runQuery(
    serviceClient
      .from(TABLE_NAME)
      .select(METADATA_COLUMNS)
      .eq('user_id', id)
      .maybeSingle(),
    'google connection status lookup'
  );
  return data || null;
}

async function updateConnectionStatus(client, userId, status) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const values = parse(updateStatusSchema, { status }, 'Google connection status');
  const { data } = await runQuery(
    serviceClient
      .from(TABLE_NAME)
      .update(values)
      .eq('user_id', id)
      .select(METADATA_COLUMNS)
      .maybeSingle(),
    'google connection status update'
  );
  return data || null;
}

async function deleteConnection(client, userId) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const { data } = await runQuery(
    serviceClient
      .from(TABLE_NAME)
      .delete()
      .eq('user_id', id)
      .select('user_id'),
    'google connection delete'
  );
  return { deleted: Array.isArray(data) && data.length > 0 };
}

async function saveOAuthState(client, userId, input) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  const values = parse(createOAuthStateSchema, input, 'Google OAuth state');
  const row = {
    user_id: id,
    ...values
  };
  const { data } = await runQuery(
    serviceClient
      .from(OAUTH_STATES_TABLE)
      .insert(row)
      .select('nonce,user_id,expires_at,created_at')
      .single(),
    'google oauth state save'
  );
  return data;
}

// Atomic single-use state consumption: deletes and returns the row only if nonce AND user_id match.
async function consumeOAuthState(client, userId, nonce) {
  const serviceClient = resolveServiceClient(client);
  const id = owner(userId);
  if (typeof nonce !== 'string' || nonce.trim().length < 16 || nonce.trim().length > 128) {
    return null;
  }
  const { data } = await runQuery(
    serviceClient
      .from(OAUTH_STATES_TABLE)
      .delete()
      .eq('nonce', nonce.trim())
      .eq('user_id', id)
      .select(OAUTH_STATE_COLUMNS)
      .maybeSingle(),
    'google oauth state consume'
  );
  return data || null;
}

async function deleteExpiredOAuthStates(client, { nowIso = new Date().toISOString(), limit = 100 } = {}) {
  const serviceClient = resolveServiceClient(client);
  const boundedLimit = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 500) : 100;
  const cutoff = typeof nowIso === 'string' && !Number.isNaN(Date.parse(nowIso))
    ? new Date(Date.parse(nowIso)).toISOString()
    : new Date().toISOString();

  const { data: candidates } = await runQuery(
    serviceClient
      .from(OAUTH_STATES_TABLE)
      .select('nonce')
      .lt('expires_at', cutoff)
      .limit(boundedLimit),
    'google oauth expired state scan'
  );

  const nonces = Array.isArray(candidates)
    ? candidates.map((row) => row?.nonce).filter((n) => typeof n === 'string' && n.length > 0)
    : [];
  if (!nonces.length) {
    return { deleted: 0 };
  }

  // Re-check expires_at < cutoff on delete so concurrent valid rows are never removed.
  const { data: removed } = await runQuery(
    serviceClient
      .from(OAUTH_STATES_TABLE)
      .delete()
      .in('nonce', nonces)
      .lt('expires_at', cutoff)
      .select('nonce'),
    'google oauth expired state cleanup'
  );
  return { deleted: Array.isArray(removed) ? removed.length : 0 };
}

module.exports = {
  TABLE_NAME,
  OAUTH_STATES_TABLE,
  METADATA_COLUMNS,
  RECORD_COLUMNS,
  OAUTH_STATE_COLUMNS,
  upsertConnection,
  getConnectionRecord,
  getConnectionMetadata,
  updateConnectionStatus,
  deleteConnection,
  saveOAuthState,
  consumeOAuthState,
  deleteExpiredOAuthStates
};
