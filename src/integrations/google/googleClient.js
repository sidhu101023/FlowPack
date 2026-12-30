'use strict';

const { owner } = require('../../persistence/common');
const { getPublicGoogleStatus } = require('./googleConfig');
const defaultTokenStore = require('./googleTokenStore');
const defaultOAuth = require('./googleOAuth');

const DEFAULT_API_TIMEOUT_MS = 15000;
const EXPIRY_SKEW_MS = 60 * 1000;
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DEFAULT_DRIVE_FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,createdTime,parents,trashed,webViewLink,md5Checksum';
const DEFAULT_DRIVE_LIST_FIELDS = `nextPageToken,incompleteSearch,files(${DEFAULT_DRIVE_FILE_FIELDS})`;

// In-process single-flight lock per userId to prevent concurrent refresh races.
const inFlightRefreshes = new Map();

class GoogleClientError extends Error {
  constructor(message, code = 'GOOGLE_CLIENT_ERROR', statusCode = 502) {
    super(message);
    this.name = 'GoogleClientError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function assertGoogleApiUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new GoogleClientError('Google API URL is invalid.', 'INVALID_GOOGLE_API_URL', 400);
  }
  if (parsed.protocol !== 'https:' || !/(^|\.)googleapis\.com$/i.test(parsed.hostname)) {
    throw new GoogleClientError('Google API requests must target https://*.googleapis.com.', 'DISALLOWED_GOOGLE_HOST', 400);
  }
  if (parsed.username || parsed.password) {
    throw new GoogleClientError('Google API URL must not embed credentials.', 'INVALID_GOOGLE_API_URL', 400);
  }
  return parsed.toString();
}

function assertDriveFileId(fileId) {
  if (typeof fileId !== 'string') {
    throw new GoogleClientError('Drive fileId must be a string.', 'INVALID_DRIVE_FILE_ID', 400);
  }
  const trimmed = fileId.trim();
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(trimmed)) {
    throw new GoogleClientError('Invalid Google Drive fileId format.', 'INVALID_DRIVE_FILE_ID', 400);
  }
  return trimmed;
}

function mapDriveHttpError(status, fallbackMessage = 'Google Drive API request failed.') {
  if (status === 401) return new GoogleClientError('Google Drive authorization expired or was rejected.', 'GOOGLE_DRIVE_UNAUTHORIZED', 401);
  if (status === 403) return new GoogleClientError('Access denied by Google Drive.', 'GOOGLE_DRIVE_FORBIDDEN', 403);
  if (status === 404) return new GoogleClientError('Google Drive file not found.', 'GOOGLE_DRIVE_NOT_FOUND', 404);
  if (status === 429) return new GoogleClientError('Google Drive rate limit exceeded.', 'GOOGLE_DRIVE_RATE_LIMITED', 429);
  if (status >= 400 && status < 500) return new GoogleClientError('Invalid Google Drive request.', 'GOOGLE_DRIVE_BAD_REQUEST', 400);
  return new GoogleClientError(fallbackMessage, 'GOOGLE_DRIVE_API_ERROR', 502);
}

/**
 * Authenticated backend Google API client with single-flight token refresh and
 * read-only Google Drive API v3 helpers.
 */
class GoogleClient {
  constructor(options = {}) {
    this.userId = owner(options.userId);
    this.tokenStore = options.tokenStore || defaultTokenStore;
    this.oauth = options.oauth || defaultOAuth;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_API_TIMEOUT_MS;
    this.env = options.env || process.env;
    this.serviceClient = options.serviceClient;
    this.encryptionKey = options.encryptionKey;
  }

  getConfigStatus() {
    return getPublicGoogleStatus(this.env);
  }

  async getConnectionStatus() {
    return this.tokenStore.getConnectionStatus(this.userId, {
      serviceClient: this.serviceClient
    });
  }

  async disconnect() {
    return this.tokenStore.deleteCredentials(this.userId, {
      serviceClient: this.serviceClient
    });
  }

  async refreshStoredToken(stored) {
    const existingRefresh = stored.credentials.refresh_token;
    if (!existingRefresh) {
      if (typeof this.tokenStore.markConnectionStatus === 'function') {
        await this.tokenStore.markConnectionStatus(this.userId, 'expired', {
          serviceClient: this.serviceClient
        }).catch(() => {});
      }
      throw new GoogleClientError('Google access token expired and no refresh token is stored.', 'GOOGLE_TOKEN_EXPIRED', 401);
    }

    let refreshed;
    try {
      refreshed = await this.oauth.refreshAccessToken({
        refreshToken: existingRefresh,
        env: this.env,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs
      });
    } catch (error) {
      if (error?.code === 'OAUTH_REFRESH_REVOKED') {
        if (typeof this.tokenStore.markConnectionStatus === 'function') {
          await this.tokenStore.markConnectionStatus(this.userId, 'revoked', {
            serviceClient: this.serviceClient
          }).catch(() => {});
        }
        throw new GoogleClientError('Google credentials have been revoked. Reconnect your Google account.', 'GOOGLE_TOKEN_REVOKED', 401);
      }
      throw new GoogleClientError(
        error?.message || 'Failed to refresh Google access token.',
        error?.code || 'GOOGLE_TOKEN_REFRESH_FAILED',
        error?.statusCode || 502
      );
    }

    // Preserve the existing refresh_token if Google omits it on refresh.
    const mergedCredentials = {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token || existingRefresh,
      token_type: refreshed.token_type || stored.credentials.token_type || 'Bearer',
      scope: refreshed.scope || stored.credentials.scope || '',
      expiry_date: refreshed.expiry_date
    };

    const existingMeta = stored.metadata || {};
    await this.tokenStore.saveCredentials(
      this.userId,
      mergedCredentials,
      {
        status: 'connected',
        scopes: mergedCredentials.scope ? mergedCredentials.scope.split(/\s+/).filter(Boolean) : existingMeta.scopes,
        google_email: existingMeta.google_email || null,
        google_account_id: existingMeta.google_account_id || null,
        last_refreshed_at: new Date().toISOString()
      },
      {
        serviceClient: this.serviceClient,
        encryptionKey: this.encryptionKey,
        env: this.env
      }
    );

    return mergedCredentials.access_token;
  }

  async getAuthorizedAccessToken() {
    const stored = await this.tokenStore.getCredentials(this.userId, {
      serviceClient: this.serviceClient,
      encryptionKey: this.encryptionKey,
      env: this.env
    });
    if (!stored?.credentials?.access_token) {
      throw new GoogleClientError('Google account is not connected for this user.', 'GOOGLE_NOT_CONNECTED', 404);
    }
    if (stored.metadata?.status === 'revoked') {
      throw new GoogleClientError('Google credentials have been revoked. Reconnect your Google account.', 'GOOGLE_TOKEN_REVOKED', 401);
    }
    const expiry = stored.credentials.expiry_date;
    if (!Number.isFinite(expiry) || Date.now() < expiry - EXPIRY_SKEW_MS) {
      return stored.credentials.access_token;
    }

    if (inFlightRefreshes.has(this.userId)) {
      return inFlightRefreshes.get(this.userId);
    }

    const refreshPromise = this.refreshStoredToken(stored).finally(() => {
      inFlightRefreshes.delete(this.userId);
    });
    inFlightRefreshes.set(this.userId, refreshPromise);
    return refreshPromise;
  }

  async authorizedFetch(rawUrl, init = {}) {
    const targetUrl = assertGoogleApiUrl(rawUrl);
    if (typeof this.fetchImpl !== 'function') {
      throw new GoogleClientError('No HTTP fetch implementation is available.', 'GOOGLE_FETCH_UNAVAILABLE', 500);
    }
    const accessToken = await this.getAuthorizedAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = {
        ...(init.headers || {}),
        Authorization: `Bearer ${accessToken}`
      };
      return await this.fetchImpl(targetUrl, {
        ...init,
        headers,
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new GoogleClientError(`Google API request timed out after ${this.timeoutMs}ms.`, 'GOOGLE_TIMEOUT', 504);
      }
      throw new GoogleClientError('Google API request failed.', 'GOOGLE_NETWORK_ERROR', 502);
    } finally {
      clearTimeout(timer);
    }
  }

  async driveRequestJson(url, options = {}) {
    const response = await this.authorizedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...(options.headers || {}) }
    });
    if (!response.ok) {
      throw mapDriveHttpError(response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new GoogleClientError('Google Drive returned an invalid JSON response.', 'GOOGLE_DRIVE_INVALID_RESPONSE', 502);
    }
  }

  async listDriveFiles({ q = '', pageSize = 25, pageToken = '', orderBy = 'modifiedTime desc', fields = DEFAULT_DRIVE_LIST_FIELDS } = {}) {
    const url = new URL(`${DRIVE_API_BASE}/files`);
    url.searchParams.set('pageSize', String(pageSize));
    url.searchParams.set('fields', fields);
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (q) url.searchParams.set('q', q);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    if (orderBy) url.searchParams.set('orderBy', orderBy);
    return this.driveRequestJson(url.toString());
  }

  async searchDriveFiles(params = {}) {
    return this.listDriveFiles(params);
  }

  async getDriveFileMetadata(fileId, { fields = DEFAULT_DRIVE_FILE_FIELDS } = {}) {
    const safeId = assertDriveFileId(fileId);
    const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}`);
    url.searchParams.set('fields', fields);
    url.searchParams.set('supportsAllDrives', 'true');
    return this.driveRequestJson(url.toString());
  }

  async downloadDriveFile(fileId, { exportMimeType = null } = {}) {
    const safeId = assertDriveFileId(fileId);
    let url;
    if (exportMimeType) {
      url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}/export`);
      url.searchParams.set('mimeType', exportMimeType);
    } else {
      url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(safeId)}`);
      url.searchParams.set('alt', 'media');
      url.searchParams.set('supportsAllDrives', 'true');
    }
    const response = await this.authorizedFetch(url.toString(), { method: 'GET' });
    if (!response.ok) {
      throw mapDriveHttpError(response.status);
    }
    return response;
  }
}

module.exports = {
  DRIVE_API_BASE,
  DEFAULT_DRIVE_FILE_FIELDS,
  DEFAULT_DRIVE_LIST_FIELDS,
  GoogleClient,
  GoogleClientError,
  assertGoogleApiUrl,
  assertDriveFileId
};
