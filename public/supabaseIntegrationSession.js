(function (root) {
  'use strict';

  let ready = false;
  let sessionPromise = null;
  let legacyAccessToken = '';

  // Migrate a previous manually pasted session once, then remove the browser token.
  // The backend verifies it and replaces it with an encrypted HttpOnly cookie.
  try { legacyAccessToken = root.localStorage?.getItem('flowpack_supabase_access_token') || ''; } catch {}

  async function ensureSession() {
    if (ready) return true;
    if (sessionPromise) return sessionPromise;
    sessionPromise = fetch('/api/integrations/auth/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(legacyAccessToken ? { legacyAccessToken } : {}),
      signal: AbortSignal.timeout(20000)
    }).then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
        const error = new Error(message || `Integration identity setup failed (HTTP ${response.status}).`);
        error.statusCode = response.status;
        error.code = data?.error?.code || null;
        throw error;
      }
      ready = true;
      legacyAccessToken = '';
      try { root.localStorage?.removeItem('flowpack_supabase_access_token'); } catch {}
      return true;
    }).finally(() => { sessionPromise = null; });
    return sessionPromise;
  }

  root.FlowPackIntegrationAuth = { ensureSession };
}(typeof window !== 'undefined' ? window : globalThis));
