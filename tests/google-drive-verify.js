'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');

const { saveCredentials, getCredentials, getConnectionStatus } = require('../src/integrations/google/googleTokenStore');
const { sanitizeFilename } = require('../src/integrations/google/googleDriveService');
const { createGoogleRouter } = require('../src/routes/googleRoutes');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const VALID_HEX_KEY = crypto.randomBytes(32).toString('hex');
const VALID_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

function makeValidEnv(overrides = {}) {
  return {
    GOOGLE_INTEGRATIONS_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: '1234567890-drive-test.apps.googleusercontent.com',
    GOOGLE_OAUTH_CLIENT_SECRET: 'drive-test-client-secret-not-real',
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
  }
  select(cols) { this.selectClause = cols; return this; }
  upsert(row, opts = {}) { this.mode = 'upsert'; this.payload = row; this.onConflict = opts.onConflict || 'user_id'; return this; }
  update(patch) { this.mode = 'update'; this.payload = patch; return this; }
  delete() { this.mode = 'delete'; return this; }
  eq(col, val) { this.filters.push((r) => r[col] === val); return this; }
  single() { this.returnMode = 'single'; return this; }
  maybeSingle() { this.returnMode = 'maybeSingle'; return this; }
  then(resolve, reject) { return Promise.resolve().then(() => this.execute()).then(resolve, reject); }
  execute() {
    const rows = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    const matches = (row) => this.filters.every((fn) => fn(row));
    let data = [];
    if (this.mode === 'upsert') {
      const now = new Date().toISOString();
      const idx = rows.findIndex((r) => r[this.onConflict] === this.payload[this.onConflict]);
      const saved = idx >= 0
        ? (rows[idx] = { ...rows[idx], ...this.payload, updated_at: now })
        : (rows.push({ created_at: now, updated_at: now, ...this.payload }), rows[rows.length - 1]);
      data = [projectColumns(saved, this.selectClause)];
    } else if (this.mode === 'update') {
      const now = new Date().toISOString();
      data = rows.filter(matches).map((r) => {
        Object.assign(r, this.payload, { updated_at: now });
        return projectColumns(r, this.selectClause);
      });
    } else if (this.mode === 'delete') {
      const kept = [], removed = [];
      for (const r of rows) (matches(r) ? removed : kept).push(r);
      this.client.tables[this.table] = kept;
      data = removed.map((r) => projectColumns(r, this.selectClause));
    } else {
      data = rows.filter(matches).map((r) => projectColumns(r, this.selectClause));
    }
    if (this.returnMode === 'single') return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116' } };
    if (this.returnMode === 'maybeSingle') return { data: data[0] || null, error: null };
    return { data, error: null };
  }
}

class FakeServiceClient {
  constructor() { this.tables = {}; }
  from(table) { return new FakeServiceQuery(this, table); }
}

function makeStreamingResponse(buffer, status = 200, headers = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  let sent = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headerMap.get(String(name).toLowerCase()) || null },
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: buffer };
          },
          async cancel() {},
          releaseLock() {}
        };
      }
    },
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  };
}

async function main() {
  // Filename sanitization prevents path traversal & header injection.
  assert.strictEqual(sanitizeFilename('../../etc/passwd'), '_._etc_passwd');
  assert.strictEqual(sanitizeFilename('Report "Q1"\r\nX-Inject: 1.pdf'), 'Report _Q1___X-Inject_ 1.pdf');
  assert.strictEqual(sanitizeFilename('...'), 'download');

  const serviceClient = new FakeServiceClient();
  const env = makeValidEnv();
  const maxDownloadBytes = 1024;

  await saveCredentials(USER_A, {
    access_token: 'ya29.drive-user-a-token',
    refresh_token: '1//0g-drive-user-a-refresh',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    expiry_date: Date.now() + 600_000
  }, { google_email: 'a@example.com' }, { serviceClient, env });

  const requestedUrls = [];
  let mockFetchImpl = null;

  const app = express();
  app.use('/api/integrations/google', createGoogleRouter({
    env,
    serviceClient,
    maxDownloadBytes,
    fetchImpl: async (url, init) => {
      requestedUrls.push({ url: String(url), auth: init?.headers?.Authorization || null });
      return mockFetchImpl(url, init);
    },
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
  const reqAs = (pathAndQuery, user) => fetch(`${baseUrl}${pathAndQuery}`, {
    headers: user ? { 'x-test-user': user } : {}
  });

  try {
    // 1. Unauthenticated requests rejected.
    assert.strictEqual((await reqAs('/api/integrations/google/files')).status, 401);
    assert.strictEqual((await reqAs('/api/integrations/google/files/search?q=test')).status, 401);
    assert.strictEqual((await reqAs('/api/integrations/google/files/abc123')).status, 401);
    assert.strictEqual((await reqAs('/api/integrations/google/files/abc123/download')).status, 401);

    // 2. Disconnected User B cannot access Drive or User A's credentials.
    const userBRes = await reqAs('/api/integrations/google/files', USER_B);
    assert.strictEqual(userBRes.status, 404);
    assert.strictEqual((await userBRes.json()).error.code, 'GOOGLE_NOT_CONNECTED');

    // 3. List files with pagination.
    mockFetchImpl = async (url, init) => {
      assert.strictEqual(init.headers.Authorization, 'Bearer ya29.drive-user-a-token');
      const parsed = new URL(url);
      assert.strictEqual(parsed.hostname, 'www.googleapis.com');
      assert.strictEqual(parsed.pathname, '/drive/v3/files');
      assert.strictEqual(parsed.searchParams.get('pageSize'), '2');
      assert.strictEqual(parsed.searchParams.get('pageToken'), 'tok-page-2');
      assert.ok(parsed.searchParams.get('q').includes('trashed = false'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          nextPageToken: 'tok-page-3',
          incompleteSearch: false,
          files: [
            { id: 'file_pdf_1', name: 'syllabus.pdf', mimeType: 'application/pdf', size: '120', trashed: false },
            { id: 'doc_1', name: 'Project Notes', mimeType: 'application/vnd.google-apps.document', trashed: false }
          ]
        })
      };
    };
    const listRes = await reqAs('/api/integrations/google/files?pageSize=2&pageToken=tok-page-2', USER_A);
    assert.strictEqual(listRes.status, 200);
    const listBody = await listRes.json();
    assert.strictEqual(listBody.ok, true);
    assert.strictEqual(listBody.files.length, 2);
    assert.strictEqual(listBody.nextPageToken, 'tok-page-3');
    assert.strictEqual(listBody.files[1].isGoogleWorkspaceFile, true);
    assert.deepStrictEqual(listBody.files[1].supportedExportFormats, ['pdf', 'docx', 'txt']);
    assert.ok(!JSON.stringify(listBody).includes('ya29.drive-user-a-token'));

    // 4. Invalid pagination rejected.
    assert.strictEqual((await reqAs('/api/integrations/google/files?pageSize=500', USER_A)).status, 400);

    // 5. Search query escaping & mimeType filter.
    mockFetchImpl = async (url) => {
      const q = new URL(url).searchParams.get('q');
      assert.ok(q.includes("trashed = false"));
      assert.ok(q.includes("name contains 'Q1\\'s Report'"));
      assert.ok(q.includes("mimeType = 'application/pdf'"));
      return { ok: true, status: 200, json: async () => ({ files: [{ id: 'f_match', name: "Q1's Report.pdf", mimeType: 'application/pdf', size: '40' }] }) };
    };
    const searchRes = await reqAs(`/api/integrations/google/files/search?q=${encodeURIComponent("Q1's Report")}&mimeType=application/pdf`, USER_A);
    assert.strictEqual(searchRes.status, 200);
    assert.strictEqual((await searchRes.json()).files[0].id, 'f_match');

    // 6. Invalid fileId rejected before hitting Google API.
    const countBefore = requestedUrls.length;
    assert.strictEqual((await reqAs('/api/integrations/google/files/bad..id!$', USER_A)).status, 400);
    assert.strictEqual((await reqAs('/api/integrations/google/files/bad..id!$/download', USER_A)).status, 400);
    assert.strictEqual(requestedUrls.length, countBefore, 'Invalid fileId must not trigger external API requests.');

    // 7. Metadata retrieval.
    mockFetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'file_pdf_1', name: 'syllabus.pdf', mimeType: 'application/pdf', size: '12', trashed: false })
    });
    const metaRes = await reqAs('/api/integrations/google/files/file_pdf_1', USER_A);
    assert.strictEqual(metaRes.status, 200);
    const metaBody = await metaRes.json();
    assert.strictEqual(metaBody.file.id, 'file_pdf_1');
    assert.strictEqual(metaBody.file.size, 12);

    // 8. Standard file download.
    const pdfBytes = Buffer.from('%PDF-1.4 sample');
    mockFetchImpl = async (url) => {
      if (String(url).includes('alt=media')) {
        return makeStreamingResponse(pdfBytes, 200, { 'content-length': String(pdfBytes.length) });
      }
      return { ok: true, status: 200, json: async () => ({ id: 'file_pdf_1', name: '../syllabus.pdf', mimeType: 'application/pdf', size: String(pdfBytes.length) }) };
    };
    const dlRes = await reqAs('/api/integrations/google/files/file_pdf_1/download', USER_A);
    assert.strictEqual(dlRes.status, 200);
    assert.strictEqual(dlRes.headers.get('content-type'), 'application/pdf');
    assert.strictEqual(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(dlRes.headers.get('content-disposition').includes('attachment; filename="_syllabus.pdf"'));
    assert.deepStrictEqual(Buffer.from(await dlRes.arrayBuffer()), pdfBytes);

    // 9. Google Workspace export (Google Doc -> docx).
    const docxBytes = Buffer.from('PK-mock-docx');
    mockFetchImpl = async (url) => {
      if (String(url).includes('/export?')) {
        assert.ok(String(url).includes('wordprocessingml.document'));
        return makeStreamingResponse(docxBytes, 200, { 'content-length': String(docxBytes.length) });
      }
      return { ok: true, status: 200, json: async () => ({ id: 'doc_1', name: 'Project Notes', mimeType: 'application/vnd.google-apps.document' }) };
    };
    const exportRes = await reqAs('/api/integrations/google/files/doc_1/download?format=docx', USER_A);
    assert.strictEqual(exportRes.status, 200);
    assert.ok(exportRes.headers.get('content-disposition').includes('Project Notes.docx'));
    assert.deepStrictEqual(Buffer.from(await exportRes.arrayBuffer()), docxBytes);

    // 10. Unsupported export format rejected.
    mockFetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ id: 'doc_1', name: 'Notes', mimeType: 'application/vnd.google-apps.document' }) });
    const badFmt = await reqAs('/api/integrations/google/files/doc_1/download?format=exe', USER_A);
    assert.strictEqual(badFmt.status, 400);
    assert.strictEqual((await badFmt.json()).error.code, 'UNSUPPORTED_EXPORT_FORMAT');

    // 11. Oversized download rejected (both metadata size and streaming body guard).
    mockFetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ id: 'big_1', name: 'big.bin', mimeType: 'application/octet-stream', size: '999999' }) });
    assert.strictEqual((await reqAs('/api/integrations/google/files/big_1/download', USER_A)).status, 413);

    const hugeStream = Buffer.alloc(maxDownloadBytes + 10, 0x41);
    mockFetchImpl = async (url) => {
      if (String(url).includes('alt=media')) return makeStreamingResponse(hugeStream, 200);
      return { ok: true, status: 200, json: async () => ({ id: 'stream_big', name: 'stream.bin', mimeType: 'application/octet-stream' }) };
    };
    const streamBigRes = await reqAs('/api/integrations/google/files/stream_big/download', USER_A);
    assert.strictEqual(streamBigRes.status, 413);
    assert.strictEqual((await streamBigRes.json()).error.code, 'DRIVE_FILE_TOO_LARGE');

    // 12. Google API failure handled safely without exposing tokens.
    mockFetchImpl = async () => ({ ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) });
    const apiErrRes = await reqAs('/api/integrations/google/files/missing_file_id', USER_A);
    assert.strictEqual(apiErrRes.status, 404);
    assert.strictEqual((await apiErrRes.json()).error.code, 'GOOGLE_DRIVE_NOT_FOUND');

    // 13. Expired access token refreshes transparently during Drive call and preserves refresh_token.
    await saveCredentials(USER_A, {
      access_token: 'ya29.expired-drive-token',
      refresh_token: '1//0g-preserved-drive-refresh',
      expiry_date: Date.now() - 10_000
    }, { google_email: 'a@example.com' }, { serviceClient, env });
    mockFetchImpl = async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.fresh-drive-token', expires_in: 3600 }) };
      }
      assert.strictEqual(init.headers.Authorization, 'Bearer ya29.fresh-drive-token');
      return { ok: true, status: 200, json: async () => ({ files: [] }) };
    };
    assert.strictEqual((await reqAs('/api/integrations/google/files', USER_A)).status, 200);
    const refreshed = await getCredentials(USER_A, { serviceClient, env });
    assert.strictEqual(refreshed.credentials.access_token, 'ya29.fresh-drive-token');
    assert.strictEqual(refreshed.credentials.refresh_token, '1//0g-preserved-drive-refresh');

    // 14. Revoked refresh token returns 401 and marks connection revoked.
    await saveCredentials(USER_A, {
      access_token: 'ya29.expired-again',
      refresh_token: '1//0g-revoked-drive-refresh',
      expiry_date: Date.now() - 10_000
    }, {}, { serviceClient, env });
    mockFetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
    const revRes = await reqAs('/api/integrations/google/files', USER_A);
    assert.strictEqual(revRes.status, 401);
    assert.strictEqual((await revRes.json()).error.code, 'GOOGLE_TOKEN_REVOKED');
    assert.strictEqual((await getConnectionStatus(USER_A, { serviceClient })).status, 'revoked');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('Google Drive read-only integration verification passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
