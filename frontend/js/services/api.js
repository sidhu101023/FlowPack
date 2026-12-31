/**
 * Common HTTP communication and formatting helpers for FlowPack frontend.
 */

export function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeFolderPath(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

export function getFolderBasename(folderPath) {
  const norm = normalizeFolderPath(folderPath);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : norm;
}

export function formatClockTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDateTime(iso) {
  if (!iso) return 'Unknown';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export async function apiFetch(url, options = {}) {
  const hasBody = options.body !== undefined;
  const headers = {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {})
  };

  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers
  });

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  try {
    data = await response.json();
  } catch {
    const hint = contentType.includes('text/html')
      ? 'The server returned an HTML page instead of an API JSON response.'
      : 'The server returned an invalid API response.';
    const error = new Error(`${hint} (HTTP ${response.status})`);
    error.statusCode = response.status;
    throw error;
  }

  if (!response.ok || data?.ok === false || data?.success === false) {
    const message = typeof data?.error === 'string'
      ? data.error
      : data?.error?.message || data?.message || `Request failed (HTTP ${response.status})`;
    const error = new Error(message);
    error.statusCode = response.status;
    error.code = data?.error?.code || data?.code || null;
    error.data = data;
    throw error;
  }

  return data;
}

export async function downloadBlob(url, fallbackFilename) {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) {
    let message = `Download failed (HTTP ${response.status})`;
    try {
      const errData = await response.json();
      message = errData?.error?.message || errData?.error || message;
    } catch { /* ignore */ }
    throw new Error(message);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fallbackFilename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export const icons = {
  flowpackLogo: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"></circle><circle cx="18" cy="6" r="2.5"></circle><circle cx="12" cy="18" r="2.5"></circle><path d="M8.2 7.2 10.8 15.8M15.8 7.2 13.2 15.8M8.5 6h7"></path></svg>`,
  panelLeft: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><path d="M9 3v18"></path></svg>`,
  plus: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"></path></svg>`,
  library: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m16 6 4 14M12 6v14M8 8v12M4 4v16"></path></svg>`,
  n8n: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="2.2"></circle><circle cx="12" cy="6" r="2.2"></circle><circle cx="19" cy="12" r="2.2"></circle><circle cx="12" cy="18" r="2.2"></circle><path d="M7.2 12h2.8l2-4M14 6l3 4M10 12l2 4"></path></svg>`,
  plug: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"></path><path d="M9 8V2"></path><path d="M15 8V2"></path><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"></path></svg>`,
  workflow: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1"></rect><rect x="15" y="15" width="6" height="6" rx="1"></rect><path d="M9 6h4a2 2 0 0 1 2 2v7"></path><path d="M15 18h-4a2 2 0 0 1-2-2V9"></path></svg>`,
  history: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M12 7v5l4 2"></path></svg>`,
  filter: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon></svg>`,
  moreHorizontal: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle></svg>`,
  moreVertical: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1.2"></circle><circle cx="12" cy="12" r="1.2"></circle><circle cx="12" cy="19" r="1.2"></circle></svg>`,
  settings: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`,
  folderPlus: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10v6M9 13h6"></path><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path></svg>`,
  folder: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path></svg>`,
  arrowUp: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19V5M5 12l7-7 7 7"></path></svg>`,
  stopCircle: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><rect x="9" y="9" width="6" height="6" rx="1"></rect></svg>`,
  chatBubble: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`,
  agentLink: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="12" r="3"></circle><circle cx="17" cy="6" r="2.5"></circle><circle cx="17" cy="18" r="2.5"></circle><path d="M9.6 10.5 14.8 7.3M9.6 13.5l5.2 3.2"></path></svg>`,
  waveform: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h2M6 8v8M10 4v16M14 7v10M18 10v4M22 12h-1"></path></svg>`,
  checkCircle: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg>`,
  alertCircle: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`,
  xCircle: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"></path></svg>`,
  close: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"></path></svg>`,
  menu: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="20" y2="6"></line><line x1="4" y1="12" x2="20" y2="12"></line><line x1="4" y1="18" x2="20" y2="18"></line></svg>`,
  search: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path></svg>`,
  download: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  shield: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>`,
  play: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"></polygon></svg>`,
  fileText: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`,
  code: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`,
  layers: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
  graduationCap: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10v6M2 10l10-5 10 5-10 5z"></path><path d="M6 12v5c3 3 9 3 12 0v-5"></path></svg>`
};

export const brandIcons = {
  googleDrive: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M8.5 3.5h7l6 10.5-3.5 6h-12l-3.5-6 6-10.5Z" stroke="#94A3B8" stroke-width="1.2" opacity="0.15"/><path d="M8.6 4 2.8 14l3.2 5.5L11.8 9.5 8.6 4Z" fill="#10B981"/><path d="M15.4 4H8.6l5.8 10h6.8L15.4 4Z" fill="#F59E0B"/><path d="M6 19.5h12l3.2-5.5H9.2L6 19.5Z" fill="#3B82F6"/></svg>`,
  n8n: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F43F5E" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="2.3"></circle><circle cx="12" cy="7" r="2.3"></circle><circle cx="19" cy="12" r="2.3"></circle><circle cx="12" cy="17" r="2.3"></circle><path d="M7.3 12h2.2l1.6-3.2M13.9 8.4l2.9 2.3M9.5 12l1.6 3.2"></path></svg>`,
  python: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M12 3c-3.5 0-3.3 1.5-3.3 1.5v1.6h3.4v.5H7.3S5 6.3 5 9.8s2 3.4 2 3.4h1.2v-1.7s-.1-2 2-2h3.4s1.9 0 1.9-1.9V4.9S15.8 3 12 3Zm-1.8 1.1a.65.65 0 1 1 0 1.3.65.65 0 0 1 0-1.3Z" fill="#38BDF8"/><path d="M12 21c3.5 0 3.3-1.5 3.3-1.5v-1.6h-3.4v-.5h4.8s2.3.3 2.3-3.2-2-3.4-2-3.4h-1.2v1.7s.1 2-2 2H10.4s-1.9 0-1.9 1.9v2.7S8.2 21 12 21Zm1.8-1.1a.65.65 0 1 1 0-1.3.65.65 0 0 1 0 1.3Z" fill="#FACC15"/></svg>`,
  gmail: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2" fill="#E2E8F0" opacity="0.12" stroke="#94A3B8" stroke-width="1.2"/><path d="M4 7.5 12 13l8-5.5" stroke="#EF4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 7.5V17.5M20 7.5V17.5" stroke="#3B82F6" stroke-width="2" stroke-linecap="round"/></svg>`,
  github: `<svg width="20" height="20" viewBox="0 0 24 24" fill="#E6EEF5"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.475 2 2 6.475 2 12c0 4.425 2.862 8.162 6.837 9.487.5.088.688-.212.688-.475 0-.237-.013-1.025-.013-1.862-2.512.462-3.162-.613-3.362-1.175-.113-.288-.6-1.175-1.025-1.413-.35-.187-.85-.65-.013-.662.788-.013 1.35.725 1.538 1.025.9 1.512 2.337 1.087 2.912.825.088-.65.35-1.087.638-1.337-2.225-.25-4.55-1.113-4.55-4.938 0-1.087.387-1.987 1.025-2.687-.1-.25-.45-1.275.1-2.65 0 0 .837-.263 2.75 1.025A9.4 9.4 0 0 1 12 6.825c.85 0 1.7.113 2.5.338 1.912-1.3 2.75-1.025 2.75-1.025.55 1.375.2 2.4.1 2.65.637.7 1.025 1.587 1.025 2.687 0 3.838-2.338 4.688-4.563 4.938.363.312.675.912.675 1.85 0 1.337-.013 2.412-.013 2.75 0 .262.188.575.688.475A10.017 10.017 0 0 0 22 12c0-5.525-4.475-10-10-10Z"/></svg>`,
  googleDocs: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M6 3h8l4 4v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" fill="#3B82F6"/><path d="M14 3v4h4" fill="#93C5FD"/><path d="M8.5 11.5h7M8.5 14.5h7M8.5 17.5h4.5" stroke="#FFFFFF" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  notion: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M5.2 4.5 15 3.6c1-.1 1.4.2 2 .7l2.2 1.6c.4.3.6.5.6.9v12.4c0 .8-.3 1.2-1.2 1.3l-11.2.7c-.8.1-1.3-.2-1.7-.7L4.2 18.6c-.3-.5-.5-.9-.5-1.5V5.7c0-.7.3-1.1 1.5-1.2Z" fill="#E2E8F0"/><path d="M6.8 6.9 16.5 6.3c.6 0 .8.2.8.7v11.6c0 .5-.3.8-.9.8l-9.6.6c-.5 0-.8-.2-.8-.8V7.6c0-.4.3-.7.8-.7Z" fill="#0D1420"/><path d="M8.8 17V9.4h1.5l3.2 5V9.4H15V17h-1.4l-3.3-5.2V17H8.8Z" fill="#F8FAFC"/></svg>`,
  discord: `<svg width="20" height="20" viewBox="0 0 24 24" fill="#5865F2"><path d="M19.5 6.2A15.4 15.4 0 0 0 15.7 5l-.4.8a14.2 14.2 0 0 0-6.6 0L8.3 5a15.4 15.4 0 0 0-3.8 1.2C2.1 9.8 1.5 13.3 1.8 16.7a15.6 15.6 0 0 0 4.7 2.4l1-1.6a10 10 0 0 1-1.6-.8l.4-.3a11 11 0 0 0 11.4 0l.4.3c-.5.3-1 .6-1.6.8l1 1.6a15.6 15.6 0 0 0 4.7-2.4c.4-4-.6-7.4-2.7-10.5ZM9.2 14.6c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Zm5.6 0c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Z"/></svg>`,
  dropbox: `<svg width="20" height="20" viewBox="0 0 24 24" fill="#0061FF"><path d="M7.2 4 2 7.3l5.2 3.3L12.4 7.3 7.2 4ZM16.8 4l-5.2 3.3 5.2 3.3L22 7.3 16.8 4ZM2 13.9l5.2 3.3 5.2-3.3-5.2-3.3L2 13.9ZM16.8 10.6l-5.2 3.3 5.2 3.3 5.2-3.3-5.2-3.3ZM7.2 18.2l5.2 3.3 5.2-3.3-5.2-3.3-5.2 3.3Z"/></svg>`,
  slack: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M6.2 14.2a1.7 1.7 0 1 1-1.7-1.7h1.7v1.7Zm.9 0a1.7 1.7 0 1 1 3.4 0v4.3a1.7 1.7 0 1 1-3.4 0v-4.3Z" fill="#E01E5A"/><path d="M9.8 6.2a1.7 1.7 0 1 1 1.7-1.7v1.7H9.8Zm0 .9a1.7 1.7 0 1 1 0 3.4H5.5a1.7 1.7 0 1 1 0-3.4h4.3Z" fill="#36C5F0"/><path d="M17.8 9.8a1.7 1.7 0 1 1 1.7 1.7h-1.7V9.8Zm-.9 0a1.7 1.7 0 1 1-3.4 0V5.5a1.7 1.7 0 1 1 3.4 0v4.3Z" fill="#2EB67D"/><path d="M14.2 17.8a1.7 1.7 0 1 1-1.7 1.7v-1.7h1.7Zm0-.9a1.7 1.7 0 1 1 0-3.4h4.3a1.7 1.7 0 1 1 0 3.4h-4.3Z" fill="#ECB22E"/></svg>`,
  onedrive: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M9.6 8.2a4.6 4.6 0 0 1 8.4 1.6 3.5 3.5 0 0 1 2.2 6.2H6.4a4.1 4.1 0 0 1-.8-8.1 4.6 4.6 0 0 1 4 .3Z" fill="#0364B8"/><path d="M14.6 11.4a3.6 3.6 0 0 1 5.6 4.6H8.6a3.4 3.4 0 0 1 .4-6.8 4.4 4.4 0 0 1 5.6 2.2Z" fill="#28A8EA"/></svg>`
};
