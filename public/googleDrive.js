(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FlowPackGoogleDrive = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SUPABASE_TOKEN_STORAGE_KEY = 'flowpack_supabase_access_token';

  const OAUTH_ERROR_MESSAGES = {
    access_denied: 'Google authorization was cancelled or denied.',
    invalid_request: 'Invalid Google OAuth callback request.',
    invalid_state: 'OAuth state verification failed. Please try connecting again.',
    state_expired: 'OAuth session expired. Please start Google connection again.',
    state_replayed: 'OAuth state was already used. Please start a fresh connection.',
    state_mismatch: 'OAuth state did not match the authenticated user.',
    pkce_missing: 'OAuth PKCE verification failed. Please try again.',
    token_exchange_failed: 'Failed to exchange Google authorization code.',
    userinfo_failed: 'Connected to Google, but failed to retrieve account identity.',
    integration_disabled: 'Google Drive integration is currently disabled or unconfigured on the server.',
    server_error: 'An unexpected error occurred during Google authorization.'
  };

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return 'Google Doc / N/A';
    const num = Number(bytes);
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatFileType(mimeType, isWorkspace) {
    const map = {
      'application/pdf': 'PDF Document',
      'application/vnd.google-apps.document': 'Google Doc',
      'application/vnd.google-apps.spreadsheet': 'Google Sheet',
      'application/vnd.google-apps.presentation': 'Google Slides',
      'application/vnd.google-apps.folder': 'Google Folder',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word (.docx)',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel (.xlsx)',
      'text/plain': 'Plain Text',
      'text/csv': 'CSV'
    };
    if (map[mimeType]) return map[mimeType];
    if (isWorkspace) return 'Google Workspace File';
    return mimeType || 'Unknown';
  }

  function createInitialGoogleState() {
    return {
      config: null,
      connection: null,
      files: [],
      nextPageToken: null,
      prevPageTokens: [],
      currentPageToken: '',
      searchQuery: '',
      pageSize: 20,
      selectedFile: null,
      selectedExportFormat: '',
      loadingStatus: false,
      loadingFiles: false,
      loadingDetails: false,
      downloadingFileId: null,
      connecting: false,
      disconnecting: false,
      authRequired: false,
      oauthNotice: null,
      lastError: null
    };
  }

  function getSupabaseAccessToken(env = {}) {
    const win = env.window || (typeof window !== 'undefined' ? window : null);
    const storage = env.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null);

    if (win && typeof win.__FLOWPACK_SUPABASE_TOKEN__ === 'string' && win.__FLOWPACK_SUPABASE_TOKEN__.trim()) {
      return win.__FLOWPACK_SUPABASE_TOKEN__.trim();
    }
    if (storage) {
      try {
        const direct = storage.getItem(SUPABASE_TOKEN_STORAGE_KEY);
        if (typeof direct === 'string' && direct.trim()) return direct.trim();
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (key && /^sb-.*-auth-token$/i.test(key)) {
            const parsed = JSON.parse(storage.getItem(key) || '{}');
            if (typeof parsed?.access_token === 'string' && parsed.access_token.trim()) {
              return parsed.access_token.trim();
            }
          }
        }
      } catch {
        return '';
      }
    }
    return '';
  }

  function setSupabaseAccessToken(token, env = {}) {
    const storage = env.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null);
    const cleaned = typeof token === 'string' ? token.trim() : '';
    if (!storage) return;
    if (cleaned) storage.setItem(SUPABASE_TOKEN_STORAGE_KEY, cleaned);
    else storage.removeItem(SUPABASE_TOKEN_STORAGE_KEY);
  }

  function handleOAuthRedirectParams(searchStr, env = {}) {
    const params = new URLSearchParams(searchStr || '');
    const status = params.get('google_status');
    const errorCode = params.get('google_error');
    if (!status) return null;

    const win = env.window || (typeof window !== 'undefined' ? window : null);
    if (win?.history?.replaceState && win.location) {
      params.delete('google_status');
      params.delete('google_error');
      const remaining = params.toString();
      const nextUrl = `${win.location.pathname}${remaining ? `?${remaining}` : ''}${win.location.hash || ''}`;
      win.history.replaceState({}, '', nextUrl);
    }

    if (status === 'connected') {
      return { type: 'success', message: 'Google Drive connected successfully.' };
    }
    return {
      type: 'error',
      code: errorCode || 'server_error',
      message: OAUTH_ERROR_MESSAGES[errorCode] || OAUTH_ERROR_MESSAGES.server_error
    };
  }

  function parseFilenameFromDisposition(headerValue, fallback = 'download') {
    if (typeof headerValue !== 'string') return fallback;
    const match = /filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i.exec(headerValue);
    if (!match || !match[1]) return fallback;
    try {
      return decodeURIComponent(match[1].trim());
    } catch {
      return match[1].trim();
    }
  }

  function createGoogleDriveController(deps = {}) {
    const googleState = deps.state || createInitialGoogleState();
    const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const onRender = typeof deps.onRender === 'function' ? deps.onRender : () => {};
    const onToast = typeof deps.onToast === 'function' ? deps.onToast : () => {};
    const navigateTo = typeof deps.navigateTo === 'function'
      ? deps.navigateTo
      : (url) => {
          if (typeof window !== 'undefined' && window.location) window.location.assign(url);
        };
    const triggerBrowserDownload = typeof deps.triggerBrowserDownload === 'function'
      ? deps.triggerBrowserDownload
      : (blob, filename) => {
          if (typeof document === 'undefined' || typeof URL === 'undefined') return;
          const objectUrl = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = objectUrl;
          link.download = filename;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        };

    function authHeaders() {
      const token = getSupabaseAccessToken(deps);
      return token ? { Authorization: `Bearer ${token}` } : {};
    }

    async function apiJson(url, options = {}) {
      if (!fetchImpl) throw new Error('Fetch API is unavailable.');
      const res = await fetchImpl(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
          ...(options.headers || {})
        }
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        throw Object.assign(new Error(`Invalid server response (HTTP ${res.status}).`), { statusCode: res.status });
      }
      if (!res.ok || data?.ok === false) {
        const message = typeof data?.error === 'string'
          ? data.error
          : (data?.error?.message || `Request failed (${res.status})`);
        const err = new Error(message);
        err.statusCode = res.status;
        err.code = data?.error?.code || null;
        throw err;
      }
      return data;
    }

    async function loadStatus({ loadFilesIfConnected = true } = {}) {
      googleState.loadingStatus = true;
      googleState.lastError = null;
      onRender();

      try {
        const res = await apiJson('/api/integrations/google/status');
        googleState.config = res.config || null;
        googleState.connection = res.connection || null;
        googleState.authRequired = false;
        googleState.loadingStatus = false;
        onRender();

        if (loadFilesIfConnected && googleState.config?.ready && googleState.connection?.status === 'connected') {
          await loadFiles({ resetPagination: true });
        }
      } catch (err) {
        googleState.loadingStatus = false;
        googleState.authRequired = err.statusCode === 401;
        googleState.lastError = err.statusCode === 401
          ? 'Supabase authentication required. Provide a valid Supabase session token to manage Google Drive.'
          : err.message;
        onRender();
      }
    }

    async function connect() {
      googleState.connecting = true;
      googleState.lastError = null;
      onRender();
      try {
        const res = await apiJson('/api/integrations/google/connect');
        if (!res.authorizationUrl) {
          throw new Error('Server did not return a Google authorization URL.');
        }
        googleState.connecting = false;
        onRender();
        navigateTo(res.authorizationUrl);
        return res.authorizationUrl;
      } catch (err) {
        googleState.connecting = false;
        googleState.authRequired = err.statusCode === 401;
        googleState.lastError = err.message;
        onRender();
        onToast(err.message);
        return null;
      }
    }

    async function disconnect() {
      googleState.disconnecting = true;
      googleState.lastError = null;
      onRender();
      try {
        await apiJson('/api/integrations/google/connection', { method: 'DELETE' });
        googleState.connection = null;
        googleState.files = [];
        googleState.nextPageToken = null;
        googleState.prevPageTokens = [];
        googleState.currentPageToken = '';
        googleState.selectedFile = null;
        googleState.selectedExportFormat = '';
        googleState.oauthNotice = { type: 'success', message: 'Google Drive disconnected.' };
        googleState.disconnecting = false;
        onToast('Google Drive disconnected.');
        onRender();
      } catch (err) {
        googleState.disconnecting = false;
        googleState.authRequired = err.statusCode === 401;
        googleState.lastError = err.message;
        onRender();
        onToast(err.message);
      }
    }

    async function loadFiles({ pageToken = '', resetPagination = false, pushPrev = false } = {}) {
      if (resetPagination) {
        googleState.prevPageTokens = [];
        googleState.currentPageToken = '';
      } else if (pushPrev) {
        googleState.prevPageTokens = [...googleState.prevPageTokens, googleState.currentPageToken];
        googleState.currentPageToken = pageToken;
      } else {
        googleState.currentPageToken = pageToken;
      }

      googleState.loadingFiles = true;
      googleState.lastError = null;
      onRender();

      try {
        const params = new URLSearchParams({ pageSize: String(googleState.pageSize || 20) });
        if (googleState.currentPageToken) params.set('pageToken', googleState.currentPageToken);

        const q = (googleState.searchQuery || '').trim();
        const endpoint = q
          ? `/api/integrations/google/files/search?${params.toString()}&q=${encodeURIComponent(q)}`
          : `/api/integrations/google/files?${params.toString()}`;

        const res = await apiJson(endpoint);
        googleState.files = Array.isArray(res.files) ? res.files : [];
        googleState.nextPageToken = res.nextPageToken || null;
        googleState.loadingFiles = false;
        onRender();
      } catch (err) {
        googleState.loadingFiles = false;
        googleState.authRequired = err.statusCode === 401;
        googleState.lastError = err.message;
        onRender();
      }
    }

    async function searchFiles(query) {
      googleState.searchQuery = String(query || '').trim();
      await loadFiles({ resetPagination: true });
    }

    async function nextPage() {
      if (!googleState.nextPageToken) return;
      await loadFiles({ pageToken: googleState.nextPageToken, pushPrev: true });
    }

    async function prevPage() {
      if (!googleState.prevPageTokens.length) return;
      const prev = [...googleState.prevPageTokens];
      const targetToken = prev.pop() || '';
      googleState.prevPageTokens = prev;
      await loadFiles({ pageToken: targetToken });
    }

    async function selectFile(fileId) {
      googleState.loadingDetails = true;
      googleState.lastError = null;
      onRender();
      try {
        const res = await apiJson(`/api/integrations/google/files/${encodeURIComponent(fileId)}`);
        googleState.selectedFile = res.file || null;
        googleState.selectedExportFormat = res.file?.supportedExportFormats?.[0] || '';
        googleState.loadingDetails = false;
        onRender();
      } catch (err) {
        googleState.loadingDetails = false;
        googleState.lastError = err.message;
        onRender();
      }
    }

    async function downloadFile(fileId, format = '') {
      if (!fetchImpl) throw new Error('Fetch API is unavailable.');
      googleState.downloadingFileId = fileId;
      googleState.lastError = null;
      onRender();

      try {
        const params = new URLSearchParams();
        if (format) params.set('format', format);
        const query = params.toString();
        const url = `/api/integrations/google/files/${encodeURIComponent(fileId)}/download${query ? `?${query}` : ''}`;
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: authHeaders()
        });

        if (!res.ok) {
          let errBody = null;
          try { errBody = await res.json(); } catch {}
          const err = new Error(errBody?.error?.message || `Download failed (HTTP ${res.status}).`);
          err.statusCode = res.status;
          throw err;
        }

        const blob = await res.blob();
        const fallbackName = googleState.selectedFile?.id === fileId
          ? googleState.selectedFile.name
          : `drive-file-${fileId}`;
        const filename = parseFilenameFromDisposition(res.headers?.get?.('content-disposition'), fallbackName);
        triggerBrowserDownload(blob, filename);
        googleState.downloadingFileId = null;
        onToast(`Downloaded ${filename}`);
        onRender();
        return { ok: true, filename };
      } catch (err) {
        googleState.downloadingFileId = null;
        googleState.authRequired = err.statusCode === 401;
        googleState.lastError = err.message;
        onRender();
        onToast(err.message);
        return { ok: false, error: err.message };
      }
    }

    function applyOAuthRedirect(searchStr) {
      const notice = handleOAuthRedirectParams(searchStr, deps);
      if (notice) {
        googleState.oauthNotice = notice;
        onRender();
      }
      return notice;
    }

    return {
      state: googleState,
      loadStatus,
      connect,
      disconnect,
      loadFiles,
      searchFiles,
      nextPage,
      prevPage,
      selectFile,
      downloadFile,
      applyOAuthRedirect
    };
  }

  function renderGoogleViewHtml(googleState, currentToken = '') {
    const cfg = googleState.config || {};
    const conn = googleState.connection;
    const isConnected = Boolean(conn && conn.status === 'connected');
    const selected = googleState.selectedFile;

    return `
      <h1 class="page-heading">Google Drive Integration</h1>
      <p class="muted-text">Connect your Google account via OAuth to browse, inspect, and download Drive files (read-only). Tokens are encrypted server-side and never stored in the browser.</p>

      ${googleState.oauthNotice ? `
        <div class="safety-card ${googleState.oauthNotice.type === 'success' ? 'safety-green' : 'safety-red'}" style="margin:12px 0;padding:10px 14px;" role="status">
          ${escHtml(googleState.oauthNotice.message)}
        </div>` : ''}

      ${googleState.lastError ? `
        <div class="safety-card safety-red" style="margin:12px 0;padding:10px 14px;" role="alert">
          ${escHtml(googleState.lastError)}
        </div>` : ''}

      <div class="card panel-card" style="margin-top:12px;">
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <span class="tag-pill ${cfg.ready ? 'tag-green' : 'tag-amber'}">
              Server Config: ${cfg.ready ? 'Ready' : (cfg.enabled ? 'Incomplete' : 'Disabled')}
            </span>
            <span class="tag-pill ${isConnected ? 'tag-green' : (conn?.status === 'revoked' ? 'tag-red' : 'tag-blue')}">
              Status: ${escHtml(conn ? conn.status : 'not connected')}
            </span>
            ${conn?.google_email ? `<span class="tag-pill tag-blue">${escHtml(conn.google_email)}</span>` : ''}
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-outline btn-sm" id="btn-google-refresh-status" ${googleState.loadingStatus ? 'disabled' : ''}>
              ${googleState.loadingStatus ? 'Checking...' : 'Refresh Status'}
            </button>
            ${isConnected
              ? `<button class="btn btn-outline btn-sm" id="btn-google-disconnect" ${googleState.disconnecting ? 'disabled' : ''}>
                  ${googleState.disconnecting ? 'Disconnecting...' : 'Disconnect Google Drive'}
                </button>`
              : `<button class="btn btn-primary btn-sm" id="btn-google-connect" ${googleState.connecting || !cfg.ready ? 'disabled' : ''}>
                  ${googleState.connecting ? 'Starting OAuth...' : 'Connect Google Drive'}
                </button>`}
          </div>
        </div>

        ${googleState.authRequired || !currentToken ? `
          <div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <label for="google-supabase-token-input" class="muted-label">Supabase Bearer Token:</label>
            <input id="google-supabase-token-input" type="password" value="${escHtml(currentToken)}" placeholder="Paste Supabase access token" style="flex:1;min-width:220px;" autocomplete="off" />
            <button class="btn btn-outline btn-sm" id="btn-google-save-token" type="button">Apply Token</button>
          </div>` : ''}
      </div>

      ${isConnected ? `
        <div class="card panel-card" style="margin-top:14px;">
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:12px;">
            <h2 style="margin:0;">Drive Files</h2>
            <form id="google-search-form" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              <input id="google-search-input" type="search" value="${escHtml(googleState.searchQuery)}" placeholder="Search by filename..." autocomplete="off" />
              <button class="btn btn-primary btn-sm" type="submit" ${googleState.loadingFiles ? 'disabled' : ''}>Search</button>
              <button class="btn btn-outline btn-sm" id="btn-google-clear-search" type="button" ${googleState.loadingFiles ? 'disabled' : ''}>Reset</button>
            </form>
          </div>

          <div class="audit-split" style="grid-template-columns:minmax(0,1.4fr) minmax(260px,1fr);gap:14px;">
            <div>
              ${googleState.loadingFiles
                ? '<p class="muted-text">Loading Google Drive files...</p>'
                : googleState.files.length === 0
                  ? '<p class="muted-text">No Google Drive files found.</p>'
                  : `<div class="log-list" style="max-height:420px;overflow-y:auto;">
                      ${googleState.files.map((file) => `
                        <div class="agent-history-item" style="${selected?.id === file.id ? 'border-color:var(--blue);' : ''}">
                          <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;">
                            <div>
                              <strong>${escHtml(file.name)}</strong>
                              <div class="muted-text" style="font-size:0.82rem;">
                                ${escHtml(formatFileType(file.mimeType, file.isGoogleWorkspaceFile))} • ${escHtml(formatBytes(file.size))}
                              </div>
                            </div>
                            <div style="display:flex;gap:6px;">
                              <button class="btn btn-outline btn-sm" data-google-select-id="${escHtml(file.id)}">Details</button>
                              ${!file.isGoogleWorkspaceFile || file.supportedExportFormats.length
                                ? `<button class="btn btn-primary btn-sm" data-google-download-id="${escHtml(file.id)}" ${googleState.downloadingFileId === file.id ? 'disabled' : ''}>
                                    ${googleState.downloadingFileId === file.id ? 'Downloading...' : 'Download'}
                                  </button>`
                                : ''}
                            </div>
                          </div>
                        </div>`).join('')}
                    </div>`}

              <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px;">
                <button class="btn btn-outline btn-sm" id="btn-google-prev-page" ${!googleState.prevPageTokens.length || googleState.loadingFiles ? 'disabled' : ''}>Previous</button>
                <span class="muted-text">Page ${googleState.prevPageTokens.length + 1}</span>
                <button class="btn btn-outline btn-sm" id="btn-google-next-page" ${!googleState.nextPageToken || googleState.loadingFiles ? 'disabled' : ''}>Next</button>
              </div>
            </div>

            <aside class="card" style="padding:14px;background:var(--bg-subtle);">
              <h3 style="margin-top:0;">File Details</h3>
              ${googleState.loadingDetails
                ? '<p class="muted-text">Loading metadata...</p>'
                : !selected
                  ? '<p class="muted-text">Select a file to inspect metadata or choose an export format.</p>'
                  : `<div style="display:flex;flex-direction:column;gap:8px;font-size:0.9rem;">
                      <div><strong>Name:</strong> ${escHtml(selected.name)}</div>
                      <div><strong>Type:</strong> ${escHtml(formatFileType(selected.mimeType, selected.isGoogleWorkspaceFile))}</div>
                      <div><strong>MIME:</strong> <code>${escHtml(selected.mimeType)}</code></div>
                      <div><strong>Size:</strong> ${escHtml(formatBytes(selected.size))}</div>
                      <div><strong>Modified:</strong> ${escHtml(selected.modifiedTime || 'Unknown')}</div>
                      <div><strong>ID:</strong> <code>${escHtml(selected.id)}</code></div>
                      ${selected.isGoogleWorkspaceFile && selected.supportedExportFormats.length ? `
                        <div>
                          <label for="google-export-format"><strong>Export Format:</strong></label>
                          <select id="google-export-format" class="select-input" style="margin-top:4px;width:100%;">
                            ${selected.supportedExportFormats.map((fmt) => `<option value="${escHtml(fmt)}" ${googleState.selectedExportFormat === fmt ? 'selected' : ''}>${escHtml(fmt.toUpperCase())}</option>`).join('')}
                          </select>
                        </div>` : ''}
                      ${!selected.isGoogleWorkspaceFile || selected.supportedExportFormats.length ? `
                        <button class="btn btn-primary btn-sm" id="btn-google-download-selected" ${googleState.downloadingFileId === selected.id ? 'disabled' : ''}>
                          ${googleState.downloadingFileId === selected.id ? 'Downloading...' : 'Download File'}
                        </button>` : '<p class="muted-text">This Workspace item type cannot be exported.</p>'}
                    </div>`}
            </aside>
          </div>
        </div>` : ''}
    `;
  }

  return {
    SUPABASE_TOKEN_STORAGE_KEY,
    OAUTH_ERROR_MESSAGES,
    createInitialGoogleState,
    getSupabaseAccessToken,
    setSupabaseAccessToken,
    handleOAuthRedirectParams,
    parseFilenameFromDisposition,
    createGoogleDriveController,
    renderGoogleViewHtml
  };
}));
