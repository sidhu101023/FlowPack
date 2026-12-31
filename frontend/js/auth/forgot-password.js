/**
 * Forgot Password (/forgot-password) & Recovery Callback (/reset-password) Controller
 */
import {
  authRequest,
  bindPasswordToggles,
  preserveNextLinks,
  showAlert,
  validateEmailValue,
  validatePasswordPolicy
} from './auth-common.js';

document.addEventListener('DOMContentLoaded', async () => {
  preserveNextLinks();
  bindPasswordToggles();

  const requestSection = document.getElementById('recovery-request-section');
  const resetSection = document.getElementById('recovery-reset-section');
  const alertEl = document.getElementById('recovery-alert');
  const requestForm = document.getElementById('recover-form');
  const emailInput = document.getElementById('recover-email');
  const sendBtn = document.getElementById('recover-submit');

  const resetForm = document.getElementById('reset-form');
  const newPwInput = document.getElementById('reset-password');
  const confirmPwInput = document.getElementById('reset-password-confirm');
  const updateBtn = document.getElementById('reset-submit');

  const params = new URLSearchParams(window.location.search);
  const tokenHash = params.get('token_hash');
  const tokenType = params.get('type') || 'recovery';
  const isResetRoute = window.location.pathname.replace(/\/+$/, '') === '/reset-password';

  function showResetMode() {
    requestSection?.classList.add('hidden');
    resetSection?.classList.remove('hidden');
  }

  function showRequestMode() {
    resetSection?.classList.add('hidden');
    requestSection?.classList.remove('hidden');
  }

  // Handle Supabase recovery callback (?token_hash=...&type=recovery) or existing /reset-password session
  if (tokenHash) {
    window.history.replaceState(null, '', '/reset-password');
    try {
      await authRequest('/verify', 'POST', { token_hash: tokenHash, type: tokenType });
      showResetMode();
      showAlert(alertEl, 'Recovery link verified. Enter a new password below.', 'success');
    } catch (err) {
      showRequestMode();
      showAlert(alertEl, err.message || 'This recovery link is invalid or expired. Request a new link.', 'error');
    }
  } else if (isResetRoute) {
    try {
      const session = await authRequest('/session');
      if (session?.authenticated && session?.user) {
        showResetMode();
      } else {
        showRequestMode();
        showAlert(alertEl, 'Your recovery link is invalid or expired. Request a new recovery link below.', 'error');
      }
    } catch (err) {
      showRequestMode();
      showAlert(alertEl, err.message || 'Unable to verify recovery session.', 'error');
    }
  }

  // Step 1: Request password recovery email
  requestForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sendBtn.disabled) return;
    showAlert(alertEl, '');
    emailInput.classList.remove('is-invalid');

    const emailCheck = validateEmailValue(emailInput.value);
    if (!emailCheck.valid) {
      emailInput.classList.add('is-invalid');
      showAlert(alertEl, emailCheck.error, 'error');
      emailInput.focus();
      return;
    }

    const origHtml = sendBtn.innerHTML;
    sendBtn.disabled = true;
    sendBtn.innerHTML = '<span class="spinner" style="width:15px;height:15px;"></span><span>Sending link…</span>';

    try {
      const result = await authRequest('/recover', 'POST', { email: emailCheck.value });
      showAlert(
        alertEl,
        result.message || 'If an account matches that email, a recovery link will arrive shortly.',
        'success'
      );
    } catch (err) {
      showAlert(alertEl, err.message || 'Could not process recovery request.', 'error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.innerHTML = origHtml;
    }
  });

  // Step 2: Set new password after recovery verification
  resetForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (updateBtn.disabled) return;
    showAlert(alertEl, '');
    newPwInput.classList.remove('is-invalid');
    confirmPwInput.classList.remove('is-invalid');

    const pwCheck = validatePasswordPolicy(newPwInput.value);
    if (!pwCheck.valid) {
      newPwInput.classList.add('is-invalid');
      showAlert(alertEl, pwCheck.error, 'error');
      newPwInput.focus();
      return;
    }

    if (newPwInput.value !== confirmPwInput.value) {
      confirmPwInput.classList.add('is-invalid');
      showAlert(alertEl, 'Passwords do not match.', 'error');
      confirmPwInput.focus();
      return;
    }

    const origHtml = updateBtn.innerHTML;
    updateBtn.disabled = true;
    updateBtn.innerHTML = '<span class="spinner" style="width:15px;height:15px;"></span><span>Updating password…</span>';

    try {
      await authRequest('/password', 'POST', { password: newPwInput.value });
      resetForm.reset();
      showAlert(alertEl, 'Your password has been updated. You can now sign in or open your workspace.', 'success');
      updateBtn.textContent = 'Password Updated';
    } catch (err) {
      showAlert(alertEl, err.message || 'Could not update password.', 'error');
      updateBtn.disabled = false;
      updateBtn.innerHTML = origHtml;
    }
  });
});
