'use strict';

const express = require('express');
const { requireIntegrationUser } = require('../integrations/integrationAuth');
const {
  getGoogleConfig,
  getPublicGoogleStatus,
  assertGoogleEnabledAndConfigured
} = require('../integrations/google/googleConfig');
const defaultOAuth = require('../integrations/google/googleOAuth');
const defaultTokenStore = require('../integrations/google/googleTokenStore');
const { GoogleDriveService } = require('../integrations/google/googleDriveService');

const SAFE_GOOGLE_ERRORS = new Set([
  'access_denied',
  'invalid_request',
  'invalid_state',
  'state_expired',
  'state_replayed',
  'state_mismatch',
  'pkce_missing',
  'token_exchange_failed',
  'userinfo_failed',
  'integration_disabled',
  'server_error'
]);

function mapSafeErrorCode(error) {
  const code = String(error?.code || '');
  if (code === 'OAUTH_STATE_EXPIRED') return 'state_expired';
  if (code === 'OAUTH_STATE_REPLAYED') return 'state_replayed';
  if (code === 'OAUTH_STATE_USER_MISMATCH') return 'state_mismatch';
  if (code === 'OAUTH_STATE_INVALID') return 'invalid_state';
  if (code === 'OAUTH_PKCE_INVALID') return 'pkce_missing';
  if (code === 'OAUTH_USERINFO_FAILED' || code === 'OAUTH_USERINFO_TIMEOUT') return 'userinfo_failed';
  if (code === 'GOOGLE_INTEGRATION_DISABLED' || code === 'GOOGLE_CONFIG_INVALID') return 'integration_disabled';
  if (code.startsWith('OAUTH_EXCHANGE') || code === 'OAUTH_INVALID_RESPONSE' || code === 'OAUTH_TIMEOUT' || code === 'OAUTH_NETWORK_ERROR') {
    return 'token_exchange_failed';
  }
  return 'server_error';
}

function buildFrontendRedirect(frontendUrl, params) {
  const url = new URL(frontendUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function createGoogleRouter(options = {}) {
  const router = express.Router();
  const authMiddleware = options.authMiddleware || requireIntegrationUser;
  const tokenStore = options.tokenStore || defaultTokenStore;
  const oauth = options.oauth || defaultOAuth;
  const getEnv = () => options.env || process.env;
  const getStatus = options.getPublicGoogleStatus || (() => getPublicGoogleStatus(getEnv()));

  router.get('/status', authMiddleware, async (req, res) => {
    const config = getStatus();
    if (!config.ready) {
      return res.json({ ok: true, config, connection: null });
    }
    try {
      const connection = await tokenStore.getConnectionStatus(req.authUserId, {
        serviceClient: options.serviceClient
      });
      return res.json({ ok: true, config, connection });
    } catch (error) {
      const status = Number(error?.statusCode) || 503;
      return res.status(status).json({
        ok: false,
        error: {
          code: error?.code || 'GOOGLE_STATUS_FAILED',
          message: 'Unable to retrieve Google connection status.'
        }
      });
    }
  });

  router.get('/connect', authMiddleware, async (req, res) => {
    const env = getEnv();
    try {
      const cfg = assertGoogleEnabledAndConfigured(env);
      const nowMs = options.nowMs ? options.nowMs() : undefined;

      // Best-effort bounded cleanup of expired unredeemed OAuth states.
      if (typeof tokenStore.cleanupExpiredOAuthStates === 'function') {
        await tokenStore.cleanupExpiredOAuthStates({
          serviceClient: options.serviceClient,
          nowMs
        }).catch(() => {});
      }

      const pkce = oauth.createPkcePair();
      const signedState = oauth.createOAuthState(req.authUserId, {
        signingKey: cfg.stateSigningKey,
        nowMs
      });

      await tokenStore.storeOAuthState(
        req.authUserId,
        signedState.nonce,
        pkce.codeVerifier,
        signedState.expiresAt,
        {
          serviceClient: options.serviceClient,
          encryptionKey: options.encryptionKey,
          env
        }
      );

      const auth = oauth.buildAuthorizationUrl({
        userId: req.authUserId,
        state: signedState.state,
        nonce: signedState.nonce,
        expiresAt: signedState.expiresAt,
        scopes: oauth.DEFAULT_GOOGLE_SCOPES,
        accessType: 'offline',
        prompt: 'consent',
        codeChallenge: pkce.codeChallenge,
        env
      });

      return res.json({
        ok: true,
        authorizationUrl: auth.url,
        expiresAt: auth.expiresAt,
        scopes: auth.scopes
      });
    } catch (error) {
      const status = Number(error?.statusCode) || 503;
      return res.status(status).json({
        ok: false,
        error: {
          code: error?.code || 'GOOGLE_CONNECT_FAILED',
          message: status < 500 ? error.message : 'Unable to start Google authorization.'
        }
      });
    }
  });

  router.get('/callback', async (req, res) => {
    const env = getEnv();
    const cfg = getGoogleConfig(env);
    const redirectError = (errorCode) => {
      const safeCode = SAFE_GOOGLE_ERRORS.has(errorCode) ? errorCode : 'server_error';
      if (cfg.frontendUrl) {
        return res.redirect(302, buildFrontendRedirect(cfg.frontendUrl, {
          google_status: 'error',
          google_error: safeCode
        }));
      }
      return res.status(400).json({
        ok: false,
        error: { code: safeCode, message: 'Google authorization could not be completed.' }
      });
    };

    try {
      assertGoogleEnabledAndConfigured(env);

      // Handle Google authorization denial or error response first.
      if (req.query?.error) {
        const rawErr = String(req.query.error).trim().toLowerCase();
        return redirectError(rawErr === 'access_denied' ? 'access_denied' : 'invalid_request');
      }

      const code = typeof req.query?.code === 'string' ? req.query.code.trim() : '';
      const stateToken = typeof req.query?.state === 'string' ? req.query.state.trim() : '';
      if (!code || !stateToken) {
        return redirectError('invalid_request');
      }

      const nowMs = options.nowMs ? options.nowMs() : undefined;

      // Browser redirects from Google do not carry a Supabase Bearer header.
      // Verify HMAC signature and expiry first, then derive the user ID strictly from the signed state.
      // Never read or trust any user ID from query parameters.
      const verified = oauth.verifyOAuthState(stateToken, {
        signingKey: cfg.stateSigningKey,
        skipConsume: true,
        nowMs
      });
      const verifiedUserId = verified.userId;

      // Atomically consume single-use nonce and decrypt PKCE verifier bound to verifiedUserId + nonce.
      const storedState = await tokenStore.consumeOAuthState(verifiedUserId, verified.nonce, {
        serviceClient: options.serviceClient,
        encryptionKey: options.encryptionKey,
        env,
        nowMs
      });
      if (!storedState || !storedState.codeVerifier) {
        return redirectError('state_replayed');
      }

      const tokens = await oauth.exchangeCodeForTokens({
        code,
        codeVerifier: storedState.codeVerifier,
        env,
        fetchImpl: options.fetchImpl
      });

      const identity = await oauth.fetchGoogleUserInfo({
        accessToken: tokens.access_token,
        fetchImpl: options.fetchImpl
      });

      // Preserve existing refresh token if Google omits it on reconnect.
      let refreshToken = tokens.refresh_token;
      if (!refreshToken) {
        try {
          const existing = await tokenStore.getCredentials(verifiedUserId, {
            serviceClient: options.serviceClient,
            encryptionKey: options.encryptionKey,
            env
          });
          if (existing?.credentials?.refresh_token) {
            refreshToken = existing.credentials.refresh_token;
          }
        } catch {
          // Do not block saving new credentials if legacy record cannot be decrypted.
        }
      }

      await tokenStore.saveCredentials(
        verifiedUserId,
        {
          ...tokens,
          refresh_token: refreshToken
        },
        {
          status: 'connected',
          google_email: identity.email || null,
          google_account_id: identity.id || null,
          last_refreshed_at: new Date().toISOString()
        },
        {
          serviceClient: options.serviceClient,
          encryptionKey: options.encryptionKey,
          env
        }
      );

      return res.redirect(302, buildFrontendRedirect(cfg.frontendUrl, {
        google_status: 'connected'
      }));
    } catch (error) {
      return redirectError(mapSafeErrorCode(error));
    }
  });

  const createDriveService = options.createDriveService || ((userId) => new GoogleDriveService({
    userId,
    tokenStore,
    oauth,
    fetchImpl: options.fetchImpl,
    env: getEnv(),
    serviceClient: options.serviceClient,
    encryptionKey: options.encryptionKey,
    maxDownloadBytes: options.maxDownloadBytes
  }));

  function sendSafeDriveError(res, error, fallbackMessage) {
    const status = Number(error?.statusCode);
    const httpStatus = status >= 400 && status < 600 ? status : 502;
    return res.status(httpStatus).json({
      ok: false,
      error: {
        code: error?.code || 'GOOGLE_DRIVE_ERROR',
        message: httpStatus < 500 ? (error?.message || fallbackMessage) : fallbackMessage
      }
    });
  }

  router.get('/files', authMiddleware, async (req, res) => {
    try {
      assertGoogleEnabledAndConfigured(getEnv());
      const drive = createDriveService(req.authUserId);
      const result = await drive.listFiles({
        pageSize: req.query?.pageSize,
        pageToken: req.query?.pageToken,
        folderId: req.query?.folderId,
        includeTrashed: req.query?.includeTrashed,
        orderBy: req.query?.orderBy
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      return sendSafeDriveError(res, error, 'Unable to list Google Drive files.');
    }
  });

  router.get('/files/search', authMiddleware, async (req, res) => {
    try {
      assertGoogleEnabledAndConfigured(getEnv());
      const drive = createDriveService(req.authUserId);
      const result = await drive.searchFiles({
        q: req.query?.q,
        name: req.query?.name,
        mimeType: req.query?.mimeType,
        pageSize: req.query?.pageSize,
        pageToken: req.query?.pageToken,
        includeTrashed: req.query?.includeTrashed,
        orderBy: req.query?.orderBy
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      return sendSafeDriveError(res, error, 'Unable to search Google Drive files.');
    }
  });

  router.get('/files/:fileId', authMiddleware, async (req, res) => {
    try {
      assertGoogleEnabledAndConfigured(getEnv());
      const drive = createDriveService(req.authUserId);
      const file = await drive.getFileMetadata(req.params.fileId);
      return res.json({ ok: true, file });
    } catch (error) {
      return sendSafeDriveError(res, error, 'Unable to retrieve Google Drive file metadata.');
    }
  });

  router.get('/files/:fileId/download', authMiddleware, async (req, res) => {
    try {
      assertGoogleEnabledAndConfigured(getEnv());
      const drive = createDriveService(req.authUserId);
      const download = await drive.downloadFile(req.params.fileId, {
        format: req.query?.format
      });
      res.setHeader('Content-Type', download.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${download.filename}"`);
      res.setHeader('Content-Length', String(download.size));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(download.buffer);
    } catch (error) {
      return sendSafeDriveError(res, error, 'Unable to download Google Drive file.');
    }
  });

  router.delete('/connection', authMiddleware, async (req, res) => {
    try {
      const result = await tokenStore.deleteCredentials(req.authUserId, {
        serviceClient: options.serviceClient
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      const status = Number(error?.statusCode) || 503;
      return res.status(status).json({
        ok: false,
        error: {
          code: error?.code || 'GOOGLE_DISCONNECT_FAILED',
          message: 'Unable to disconnect Google connection.'
        }
      });
    }
  });

  return router;
}

module.exports = createGoogleRouter();
module.exports.createGoogleRouter = createGoogleRouter;
