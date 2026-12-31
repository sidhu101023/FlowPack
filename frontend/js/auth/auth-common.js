/**
 * Shared Authentication Helpers for FlowPack Aurora Auth Suite
 * Reuses existing /api/auth/* endpoints and HttpOnly session cookie architecture.
 */

export const EYE_OPEN_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
export const EYE_OFF_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"></path><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"></path><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"></path><line x1="2" y1="2" x2="22" y2="22"></line></svg>`;

export async function authRequest(path, method = 'GET', body) {
  const response = await fetch(`/api/auth${path}`, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });

  let result = {};
  try {
    result = await response.json();
  } catch { /* ignore non-json */ }

  if (!response.ok || result.ok === false) {
    const error = new Error(result?.error?.message || `Authentication request failed (HTTP ${response.status}).`);
    error.code = result?.error?.code || null;
    error.status = response.status;
    throw error;
  }
  return result;
}

export function safeNextUrl(fallback = '/') {
  const next = new URLSearchParams(window.location.search).get('next') || fallback;
  if (!next.startsWith('/') || next.startsWith('//')) return fallback;
  try {
    const target = new URL(next, window.location.origin);
    return target.origin === window.location.origin
      ? `${target.pathname}${target.search}${target.hash}`
      : fallback;
  } catch {
    return fallback;
  }
}

export function preserveNextLinks() {
  const next = new URLSearchParams(window.location.search).get('next');
  if (!next) return;
  const safe = safeNextUrl('/');
  document.querySelectorAll('[data-preserve-next]').forEach((link) => {
    try {
      const target = new URL(link.getAttribute('href'), window.location.origin);
      target.searchParams.set('next', safe);
      link.setAttribute('href', `${target.pathname}${target.search}`);
    } catch { /* ignore */ }
  });
}

export function showAlert(el, message, kind = 'info') {
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'auth-alert hidden';
    return;
  }
  el.textContent = message;
  el.className = `auth-alert${kind ? ` ${kind}` : ''}`;
}

export function validateEmailValue(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { valid: false, value: email, error: 'Enter a valid email address.' };
  }
  return { valid: true, value: email, error: null };
}

export function validatePasswordPolicy(value) {
  if (
    typeof value !== 'string' ||
    value.length < 12 ||
    value.length > 256 ||
    !/[A-Za-z]/.test(value) ||
    !/[0-9]/.test(value)
  ) {
    return {
      valid: false,
      error: 'Use at least 12 characters with at least one letter and one number.'
    };
  }
  return { valid: true, error: null };
}

export function bindPasswordToggles() {
  document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
    btn.innerHTML = EYE_OPEN_SVG;
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.togglePassword);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_OFF_SVG : EYE_OPEN_SVG;
      btn.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} password`);
      btn.setAttribute('aria-pressed', String(show));
    });
  });
}

export async function redirectIfAuthenticated() {
  try {
    const session = await authRequest('/session');
    if (session?.authenticated && session?.user) {
      window.location.replace(safeNextUrl('/'));
      return true;
    }
  } catch { /* remain on auth page */ }
  return false;
}

export async function handleGoogleAuthAttempt(btn, alertEl) {
  if (!btn || btn.disabled) return;
  const origHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner" style="width:14px;height:14px;"></span><span>Checking session…</span>';
  showAlert(alertEl, '');

  try {
    const session = await authRequest('/session');
    if (session?.authenticated && session?.user) {
      window.location.assign(safeNextUrl('/'));
      return;
    }

    // Backend /api/auth/* supports email/password Supabase Auth; Google OAuth in this
    // repository (/api/integrations/google/*) is dedicated to post-login Google Drive sync.
    showAlert(
      alertEl,
      'Google SSO sign-in is not yet configured on the /api/auth backend. Sign in with your email and password, then connect Google Drive under Connected Integrations.',
      'warning'
    );
  } catch (err) {
    showAlert(alertEl, err.message || 'Unable to verify authentication status.', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = origHtml;
  }
}
