/**
 * Sign In (/login) Page Controller
 */
import {
  authRequest,
  bindPasswordToggles,
  handleGoogleAuthAttempt,
  preserveNextLinks,
  redirectIfAuthenticated,
  safeNextUrl,
  showAlert,
  validateEmailValue
} from './auth-common.js';

document.addEventListener('DOMContentLoaded', async () => {
  preserveNextLinks();
  bindPasswordToggles();

  const alertEl = document.getElementById('login-alert');
  const form = document.getElementById('login-form');
  const emailInput = document.getElementById('login-email');
  const passwordInput = document.getElementById('login-password');
  const rememberInput = document.getElementById('login-remember');
  const submitBtn = document.getElementById('login-submit');
  const googleBtn = document.getElementById('login-google-btn');

  const params = new URLSearchParams(window.location.search);
  const tokenHash = params.get('token_hash');
  const verificationType = params.get('type');

  googleBtn?.addEventListener('click', () => handleGoogleAuthAttempt(googleBtn, alertEl));

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    showAlert(alertEl, '');
    emailInput.classList.remove('is-invalid');
    passwordInput.classList.remove('is-invalid');

    const emailCheck = validateEmailValue(emailInput.value);
    if (!emailCheck.valid) {
      emailInput.classList.add('is-invalid');
      showAlert(alertEl, emailCheck.error, 'error');
      emailInput.focus();
      return;
    }

    const password = passwordInput.value;
    if (!password) {
      passwordInput.classList.add('is-invalid');
      showAlert(alertEl, 'Enter your password.', 'error');
      passwordInput.focus();
      return;
    }

    const origHtml = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spinner" style="width:15px;height:15px;"></span><span>Signing in…</span>';

    try {
      await authRequest('/login', 'POST', {
        email: emailCheck.value,
        password,
        rememberMe: Boolean(rememberInput?.checked)
      });
      window.location.assign(safeNextUrl('/'));
    } catch (err) {
      showAlert(alertEl, err.message || 'Email or password is incorrect, or email verification is still required.', 'error');
      submitBtn.disabled = false;
      submitBtn.innerHTML = origHtml;
    }
  });

  if (tokenHash && verificationType && verificationType !== 'recovery') {
    window.history.replaceState(null, '', '/login');
    try {
      await authRequest('/verify', 'POST', { token_hash: tokenHash, type: verificationType });
      window.location.assign(safeNextUrl('/'));
      return;
    } catch (err) {
      showAlert(alertEl, err.message || 'This email verification link is invalid or expired.', 'error');
    }
  } else {
    if (params.get('verified') === '1') {
      showAlert(alertEl, 'Email verified. Sign in to continue.', 'success');
    }
    await redirectIfAuthenticated();
  }
});
