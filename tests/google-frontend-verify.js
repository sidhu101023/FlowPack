'use strict';

const assert = require('assert');
const {
  SUPABASE_TOKEN_STORAGE_KEY,
  createInitialGoogleState,
  getSupabaseAccessToken,
  setSupabaseAccessToken,
  handleOAuthRedirectParams,
  createGoogleDriveController,
  renderGoogleViewHtml
} = require('../public/googleDrive');

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(idx) { return [...map.keys()][idx] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function makeMockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  };
}

async function testTokenResolutionAndNeverStoresGoogleTokens() {
  const storage = makeStorage();
  setSupabaseAccessToken('supabase-jwt-123', { localStorage: storage });
  assert.strictEqual(getSupabaseAccessToken({ localStorage: storage }), 'supabase-jwt-123');
  assert.strictEqual(storage.getItem(SUPABASE_TOKEN_STORAGE_KEY), 'supabase-jwt-123');

  // Also detects standard Supabase auth storage key.
  const sbStorage = makeStorage({ 'sb-demo-auth-token': JSON.stringify({ access_token: 'sb-session-jwt' }) });
  assert.strictEqual(getSupabaseAccessToken({ localStorage: sbStorage }), 'sb-session-jwt');

  setSupabaseAccessToken('', { localStorage: storage });
  assert.strictEqual(getSupabaseAccessToken({ localStorage: storage }), '');
}

function testOAuthRedirectHandling() {
  let replacedUrl = null;
  const mockWin = {
    location: { pathname: '/', hash: '' },
    history: {
      replaceState(_s, _t, url) { replacedUrl = url; }
    }
  };

  const okNotice = handleOAuthRedirectParams('?google_status=connected&other=1', { window: mockWin });
  assert.strictEqual(okNotice.type, 'success');
  assert.ok(okNotice.message.includes('connected'));
  assert.strictEqual(replacedUrl, '/?other=1');

  const errNotice = handleOAuthRedirectParams('?google_status=error&google_error=state_expired', { window: mockWin });
  assert.strictEqual(errNotice.type, 'error');
  assert.strictEqual(errNotice.code, 'state_expired');
  assert.ok(errNotice.message.includes('expired'));
  assert.strictEqual(replacedUrl, '/');
}

async function testControllerAndUiStates() {
  const storage = makeStorage({ [SUPABASE_TOKEN_STORAGE_KEY]: 'supa-bearer-abc' });
  const renderSnapshots = [];
  const toasts = [];
  let navigatedUrl = null;
  const downloadedFiles = [];
  const seenRequests = [];

  let mockFetch = null;
  const ctrl = createGoogleDriveController({
    localStorage: storage,
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, method: init?.method || 'GET', auth: init?.headers?.Authorization || null });
      return mockFetch(url, init);
    },
    onRender: () => {
      renderSnapshots.push({
        loadingStatus: ctrl.state.loadingStatus,
        loadingFiles: ctrl.state.loadingFiles,
        html: renderGoogleViewHtml(ctrl.state, getSupabaseAccessToken({ localStorage: storage }))
      });
    },
    onToast: (msg) => toasts.push(msg),
    navigateTo: (url) => { navigatedUrl = url; },
    triggerBrowserDownload: (blob, filename) => downloadedFiles.push({ blob, filename })
  });

  // 1. Auth failure (401) sets authRequired and shows token prompt.
  mockFetch = async () => makeMockJsonResponse(401, { ok: false, error: 'A valid Supabase bearer token is required.' });
  await ctrl.loadStatus();
  assert.strictEqual(ctrl.state.authRequired, true);
  assert.ok(renderSnapshots.at(-1).html.includes('Supabase authentication required'));
  assert.ok(renderSnapshots.at(-1).html.includes('google-supabase-token-input'));

  // 2. Disconnected ready state renders Connect Google Drive button & captures loading state.
  mockFetch = async (url, init) => {
    assert.strictEqual(init.headers.Authorization, 'Bearer supa-bearer-abc');
    if (url === '/api/integrations/google/status') {
      return makeMockJsonResponse(200, {
        ok: true,
        config: { enabled: true, configured: true, ready: true },
        connection: null
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  await ctrl.loadStatus();
  assert.ok(renderSnapshots.some((s) => s.loadingStatus === true));
  assert.strictEqual(ctrl.state.authRequired, false);
  assert.ok(renderSnapshots.at(-1).html.includes('btn-google-connect'));

  // 3. Connect calls /connect and opens authorizationUrl.
  mockFetch = async (url) => {
    assert.strictEqual(url, '/api/integrations/google/connect');
    return makeMockJsonResponse(200, {
      ok: true,
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=signed'
    });
  };
  await ctrl.connect();
  assert.strictEqual(navigatedUrl, 'https://accounts.google.com/o/oauth2/v2/auth?state=signed');

  // 4. Connected status + empty file list.
  mockFetch = async (url) => {
    if (url === '/api/integrations/google/status') {
      return makeMockJsonResponse(200, {
        ok: true,
        config: { enabled: true, configured: true, ready: true },
        connection: { status: 'connected', google_email: 'user@example.com' }
      });
    }
    if (url.startsWith('/api/integrations/google/files?')) {
      return makeMockJsonResponse(200, { ok: true, files: [], nextPageToken: null });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  await ctrl.loadStatus();
  const emptyHtml = renderSnapshots.at(-1).html;
  assert.ok(emptyHtml.includes('user@example.com'));
  assert.ok(emptyHtml.includes('btn-google-disconnect'));
  assert.ok(emptyHtml.includes('No Google Drive files found.'));

  // 5. File listing + pagination (nextPage & prevPage).
  mockFetch = async (url) => {
    if (url === '/api/integrations/google/files?pageSize=20') {
      return makeMockJsonResponse(200, {
        ok: true,
        nextPageToken: 'page-2-token',
        files: [
          { id: 'f1', name: 'notes.pdf', mimeType: 'application/pdf', size: 2048, isGoogleWorkspaceFile: false, supportedExportFormats: [] },
          { id: 'f2', name: 'Spec Doc', mimeType: 'application/vnd.google-apps.document', size: null, isGoogleWorkspaceFile: true, supportedExportFormats: ['pdf', 'docx', 'txt'] }
        ]
      });
    }
    if (url === '/api/integrations/google/files?pageSize=20&pageToken=page-2-token') {
      return makeMockJsonResponse(200, {
        ok: true,
        nextPageToken: null,
        files: [{ id: 'f3', name: 'page2.csv', mimeType: 'text/csv', size: 512, isGoogleWorkspaceFile: false, supportedExportFormats: [] }]
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  await ctrl.loadFiles({ resetPagination: true });
  assert.strictEqual(ctrl.state.files.length, 2);
  assert.ok(renderSnapshots.at(-1).html.includes('notes.pdf'));
  assert.ok(renderSnapshots.at(-1).html.includes('Google Doc'));

  await ctrl.nextPage();
  assert.strictEqual(ctrl.state.files[0].id, 'f3');
  assert.strictEqual(ctrl.state.prevPageTokens.length, 1);

  await ctrl.prevPage();
  assert.strictEqual(ctrl.state.files[0].id, 'f1');
  assert.strictEqual(ctrl.state.prevPageTokens.length, 0);

  // 6. Search by filename.
  mockFetch = async (url) => {
    assert.strictEqual(url, '/api/integrations/google/files/search?pageSize=20&q=Spec');
    return makeMockJsonResponse(200, {
      ok: true,
      files: [{ id: 'f2', name: 'Spec Doc', mimeType: 'application/vnd.google-apps.document', size: null, isGoogleWorkspaceFile: true, supportedExportFormats: ['pdf', 'docx', 'txt'] }],
      nextPageToken: null
    });
  };
  await ctrl.searchFiles('Spec');
  assert.strictEqual(ctrl.state.files.length, 1);

  // 7. File metadata details.
  mockFetch = async (url) => {
    assert.strictEqual(url, '/api/integrations/google/files/f2');
    return makeMockJsonResponse(200, {
      ok: true,
      file: { id: 'f2', name: 'Spec Doc', mimeType: 'application/vnd.google-apps.document', size: null, modifiedTime: '2026-12-30T10:00:00Z', isGoogleWorkspaceFile: true, supportedExportFormats: ['pdf', 'docx', 'txt'] }
    });
  };
  await ctrl.selectFile('f2');
  assert.strictEqual(ctrl.state.selectedExportFormat, 'pdf');
  const detailsHtml = renderSnapshots.at(-1).html;
  assert.ok(detailsHtml.includes('google-export-format'));
  assert.ok(detailsHtml.includes('DOCX'));

  // 8. Download behavior (success & error).
  mockFetch = async (url, init) => {
    assert.strictEqual(url, '/api/integrations/google/files/f2/download?format=docx');
    assert.strictEqual(init.headers.Authorization, 'Bearer supa-bearer-abc');
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (h.toLowerCase() === 'content-disposition' ? 'attachment; filename="Spec Doc.docx"' : null) },
      blob: async () => Buffer.from('mock-docx')
    };
  };
  const dlOk = await ctrl.downloadFile('f2', 'docx');
  assert.strictEqual(dlOk.ok, true);
  assert.strictEqual(downloadedFiles[0].filename, 'Spec Doc.docx');

  mockFetch = async () => makeMockJsonResponse(413, { ok: false, error: { code: 'DRIVE_FILE_TOO_LARGE', message: 'File exceeds maximum size.' } });
  const dlFail = await ctrl.downloadFile('f1');
  assert.strictEqual(dlFail.ok, false);
  assert.ok(renderSnapshots.at(-1).html.includes('File exceeds maximum size.'));

  // 9. Disconnect clears state and calls DELETE /connection.
  mockFetch = async (url, init) => {
    assert.strictEqual(url, '/api/integrations/google/connection');
    assert.strictEqual(init.method, 'DELETE');
    return makeMockJsonResponse(200, { ok: true, deleted: true });
  };
  await ctrl.disconnect();
  assert.strictEqual(ctrl.state.connection, null);
  assert.strictEqual(ctrl.state.files.length, 0);
  assert.strictEqual(ctrl.state.selectedFile, null);
  assert.ok(toasts.includes('Google Drive disconnected.'));

  // Verify no direct googleapis.com calls or Google tokens in frontend.
  assert.ok(seenRequests.every((r) => r.url.startsWith('/api/integrations/google/')));
  assert.strictEqual(storage.getItem('google_access_token'), null);
  assert.strictEqual(storage.getItem('google_refresh_token'), null);
  assert.ok(createInitialGoogleState().files.length === 0);
}

async function main() {
  await testTokenResolutionAndNeverStoresGoogleTokens();
  testOAuthRedirectHandling();
  await testControllerAndUiStates();
  console.log('Google Drive frontend integration verification passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
