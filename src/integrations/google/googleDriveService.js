'use strict';

const { GoogleClient, GoogleClientError, assertDriveFileId } = require('./googleClient');

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const MAX_QUERY_LENGTH = 500;
const MAX_PAGE_TOKEN_LENGTH = 1024;
const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

const ALLOWED_ORDER_BY = new Set([
  'modifiedTime desc',
  'modifiedTime',
  'name',
  'name desc',
  'createdTime desc',
  'createdTime'
]);

const WORKSPACE_EXPORT_FORMATS = Object.freeze({
  'application/vnd.google-apps.document': Object.freeze({
    default: 'pdf',
    formats: Object.freeze({
      pdf: { mimeType: 'application/pdf', ext: '.pdf' },
      docx: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: '.docx' },
      txt: { mimeType: 'text/plain', ext: '.txt' }
    })
  }),
  'application/vnd.google-apps.spreadsheet': Object.freeze({
    default: 'xlsx',
    formats: Object.freeze({
      xlsx: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: '.xlsx' },
      csv: { mimeType: 'text/csv', ext: '.csv' },
      pdf: { mimeType: 'application/pdf', ext: '.pdf' }
    })
  }),
  'application/vnd.google-apps.presentation': Object.freeze({
    default: 'pdf',
    formats: Object.freeze({
      pdf: { mimeType: 'application/pdf', ext: '.pdf' },
      pptx: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: '.pptx' },
      txt: { mimeType: 'text/plain', ext: '.txt' }
    })
  })
});

function resolveMaxDownloadBytes(override) {
  const raw = override !== undefined ? override : process.env.GOOGLE_DRIVE_MAX_DOWNLOAD_BYTES;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 50 * 1024 * 1024) {
    return parsed;
  }
  return DEFAULT_MAX_DOWNLOAD_BYTES;
}

function normalizePageSize(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_PAGE_SIZE;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw new GoogleClientError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`, 'INVALID_PAGE_SIZE', 400);
  }
  return parsed;
}

function normalizePageToken(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string' || raw.length > MAX_PAGE_TOKEN_LENGTH || /[\x00-\x1f\s]/.test(raw)) {
    throw new GoogleClientError('Invalid pageToken parameter.', 'INVALID_PAGE_TOKEN', 400);
  }
  return raw;
}

function normalizeOrderBy(raw) {
  if (raw === undefined || raw === null || raw === '') return 'modifiedTime desc';
  const cleaned = String(raw).trim();
  if (!ALLOWED_ORDER_BY.has(cleaned)) {
    throw new GoogleClientError('Unsupported orderBy parameter.', 'INVALID_ORDER_BY', 400);
  }
  return cleaned;
}

function parseIncludeTrashed(raw) {
  return String(raw || '').trim().toLowerCase() === 'true';
}

function escapeDriveQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function buildListQuery({ folderId, includeTrashed = false } = {}) {
  const clauses = [];
  if (!includeTrashed) clauses.push('trashed = false');
  if (folderId !== undefined && folderId !== null && String(folderId).trim() !== '') {
    const safeFolderId = assertDriveFileId(String(folderId));
    clauses.push(`'${safeFolderId}' in parents`);
  }
  return clauses.join(' and ');
}

function buildSearchQuery({ q, name, mimeType, includeTrashed = false } = {}) {
  const clauses = [];
  if (!includeTrashed) clauses.push('trashed = false');

  if (q !== undefined && q !== null && String(q).trim() !== '') {
    const trimmed = String(q).trim();
    if (trimmed.length > MAX_QUERY_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) {
      throw new GoogleClientError('Search query is invalid or too long.', 'INVALID_DRIVE_QUERY', 400);
    }
    // Pass structured Drive query operators if supplied; otherwise escape as a name/fullText search.
    if (/\b(?:name|fullText|mimeType|parents|trashed)\s*(?:=|!=|contains|in)\b/i.test(trimmed)) {
      clauses.push(`(${trimmed})`);
    } else {
      const escaped = escapeDriveQueryValue(trimmed);
      clauses.push(`name contains '${escaped}'`);
    }
  }

  if (name !== undefined && name !== null && String(name).trim() !== '') {
    const trimmedName = String(name).trim();
    if (trimmedName.length > 200) {
      throw new GoogleClientError('name filter is too long.', 'INVALID_DRIVE_QUERY', 400);
    }
    clauses.push(`name contains '${escapeDriveQueryValue(trimmedName)}'`);
  }

  if (mimeType !== undefined && mimeType !== null && String(mimeType).trim() !== '') {
    const trimmedMime = String(mimeType).trim();
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+_-]+$/i.test(trimmedMime)) {
      throw new GoogleClientError('Invalid mimeType filter.', 'INVALID_DRIVE_QUERY', 400);
    }
    clauses.push(`mimeType = '${escapeDriveQueryValue(trimmedMime)}'`);
  }

  return clauses.join(' and ');
}

function sanitizeFilename(rawName, fallback = 'download') {
  const base = String(rawName || '')
    .replace(/[\\/]+/g, '_')
    .replace(/[\x00-\x1f\x7f"<>:|?*]/g, '_')
    .replace(/\.\.+/g, '.')
    .trim();
  const safe = base.replace(/^\.+/, '').slice(0, 180).trim();
  return safe || fallback;
}

function ensureExtension(filename, ext) {
  if (!ext) return filename;
  if (filename.toLowerCase().endsWith(ext.toLowerCase())) return filename;
  return `${filename}${ext}`;
}

function normalizeFileMetadata(file) {
  if (!file || typeof file !== 'object') return null;
  const sizeNum = file.size !== undefined && file.size !== null && file.size !== '' ? Number(file.size) : null;
  const exportConfig = WORKSPACE_EXPORT_FORMATS[file.mimeType] || null;
  return {
    id: file.id || null,
    name: file.name || '',
    mimeType: file.mimeType || 'application/octet-stream',
    size: Number.isFinite(sizeNum) ? sizeNum : null,
    modifiedTime: file.modifiedTime || null,
    createdTime: file.createdTime || null,
    parents: Array.isArray(file.parents) ? file.parents.slice(0, 20) : [],
    trashed: Boolean(file.trashed),
    webViewLink: typeof file.webViewLink === 'string' && /^https:\/\//i.test(file.webViewLink) ? file.webViewLink : null,
    isGoogleWorkspaceFile: Boolean(String(file.mimeType || '').startsWith('application/vnd.google-apps.')),
    supportedExportFormats: exportConfig ? Object.keys(exportConfig.formats) : []
  };
}

function resolveExportSpec(mimeType, requestedFormat) {
  const entry = WORKSPACE_EXPORT_FORMATS[mimeType];
  if (!entry) {
    throw new GoogleClientError(
      'This Google Workspace file type cannot be exported or downloaded.',
      'UNSUPPORTED_DRIVE_FILE_TYPE',
      415
    );
  }
  const key = requestedFormat ? String(requestedFormat).trim().toLowerCase() : entry.default;
  const spec = entry.formats[key];
  if (!spec) {
    throw new GoogleClientError(
      `Unsupported export format "${key}". Allowed formats: ${Object.keys(entry.formats).join(', ')}.`,
      'UNSUPPORTED_EXPORT_FORMAT',
      400
    );
  }
  return { format: key, ...spec };
}

async function readResponseBounded(response, maxBytes) {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new GoogleClientError(
        `File exceeds the maximum allowed download size of ${maxBytes} bytes.`,
        'DRIVE_FILE_TOO_LARGE',
        413
      );
    }
  }

  // Stream chunks when available so oversized responses abort early without unbounded buffering.
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new GoogleClientError(
            `File exceeds the maximum allowed download size of ${maxBytes} bytes.`,
            'DRIVE_FILE_TOO_LARGE',
            413
          );
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }

  // Fallback for mocked or non-streaming fetch responses.
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.byteLength > maxBytes) {
    throw new GoogleClientError(
      `File exceeds the maximum allowed download size of ${maxBytes} bytes.`,
      'DRIVE_FILE_TOO_LARGE',
      413
    );
  }
  return buffer;
}

class GoogleDriveService {
  constructor(options = {}) {
    this.userId = options.userId;
    this.client = options.client || new GoogleClient({
      userId: options.userId,
      tokenStore: options.tokenStore,
      oauth: options.oauth,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      env: options.env,
      serviceClient: options.serviceClient,
      encryptionKey: options.encryptionKey
    });
    this.maxDownloadBytes = resolveMaxDownloadBytes(options.maxDownloadBytes);
  }

  async listFiles({ pageSize, pageToken, folderId, includeTrashed, orderBy } = {}) {
    const size = normalizePageSize(pageSize);
    const token = normalizePageToken(pageToken);
    const order = normalizeOrderBy(orderBy);
    const q = buildListQuery({ folderId, includeTrashed: parseIncludeTrashed(includeTrashed) });

    const data = await this.client.listDriveFiles({
      q,
      pageSize: size,
      pageToken: token,
      orderBy: order
    });

    return {
      files: Array.isArray(data?.files) ? data.files.map(normalizeFileMetadata).filter(Boolean) : [],
      nextPageToken: typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null,
      incompleteSearch: Boolean(data?.incompleteSearch)
    };
  }

  async searchFiles({ q, name, mimeType, pageSize, pageToken, includeTrashed, orderBy } = {}) {
    const size = normalizePageSize(pageSize);
    const token = normalizePageToken(pageToken);
    const order = normalizeOrderBy(orderBy);
    const query = buildSearchQuery({
      q,
      name,
      mimeType,
      includeTrashed: parseIncludeTrashed(includeTrashed)
    });

    const data = await this.client.searchDriveFiles({
      q: query,
      pageSize: size,
      pageToken: token,
      orderBy: order
    });

    return {
      files: Array.isArray(data?.files) ? data.files.map(normalizeFileMetadata).filter(Boolean) : [],
      nextPageToken: typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null,
      incompleteSearch: Boolean(data?.incompleteSearch)
    };
  }

  async getFileMetadata(fileId) {
    const safeId = assertDriveFileId(fileId);
    const raw = await this.client.getDriveFileMetadata(safeId);
    const metadata = normalizeFileMetadata(raw);
    if (!metadata?.id) {
      throw new GoogleClientError('Google Drive file not found.', 'GOOGLE_DRIVE_NOT_FOUND', 404);
    }
    return metadata;
  }

  async downloadFile(fileId, { format } = {}) {
    const metadata = await this.getFileMetadata(fileId);
    if (metadata.size !== null && metadata.size > this.maxDownloadBytes) {
      throw new GoogleClientError(
        `File exceeds the maximum allowed download size of ${this.maxDownloadBytes} bytes.`,
        'DRIVE_FILE_TOO_LARGE',
        413
      );
    }

    let contentType = metadata.mimeType;
    let filename = sanitizeFilename(metadata.name, metadata.id);
    let exportMimeType = null;
    let exportedFormat = null;

    if (metadata.isGoogleWorkspaceFile) {
      const exportSpec = resolveExportSpec(metadata.mimeType, format);
      exportMimeType = exportSpec.mimeType;
      exportedFormat = exportSpec.format;
      contentType = exportSpec.mimeType;
      filename = ensureExtension(filename, exportSpec.ext);
    } else if (format) {
      throw new GoogleClientError(
        'Export format is only supported for Google Workspace files.',
        'UNSUPPORTED_EXPORT_FORMAT',
        400
      );
    }

    const response = await this.client.downloadDriveFile(metadata.id, { exportMimeType });
    const buffer = await readResponseBounded(response, this.maxDownloadBytes);

    return {
      metadata,
      filename,
      contentType,
      size: buffer.byteLength,
      exportedFormat,
      buffer
    };
  }
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  WORKSPACE_EXPORT_FORMATS,
  GoogleDriveService,
  sanitizeFilename,
  buildListQuery,
  buildSearchQuery,
  normalizeFileMetadata,
  resolveExportSpec,
  readResponseBounded
};
