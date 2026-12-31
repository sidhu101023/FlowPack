/**
 * Create Account (/signup) Page Controller
 */
import {
  authRequest,
  bindPasswordToggles,
  handleGoogleAuthAttempt,
  preserveNextLinks,
  redirectIfAuthenticated,
  safeNextUrl,
  showAlert,
  validateEmailValue,
  validatePasswordPolicy
} from './auth-common.js';

function evaluateStrength(password) {
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[A-Za-z]/.test(password) && /[0-9]/.test(password)) score += 1;
  if (password.length >= 16 || /[^A-Za-z0-9]/.test(password)) score += 1;
  return score;
}

function updateStrengthIndicator(password) {
  const bars = [...document.querySelectorAll('.signup-strength-bar')];
  const labelEl = document.getElementById('signup-strength-label');
  if (!bars.length || !labelEl) return;

  if (!password) {
    bars.forEach((b) => { b.className = 'signup-strength-bar'; });
    labelEl.textContent = '';
    return;
  }

  const score = evaluateStrength(password);
  const policyValid = validatePasswordPolicy(password).valid;
  const effectiveScore = policyValid ? Math.max(score, 3) : Math.min(score, 2);

  const clsMap = { 1: 'active-weak', 2: 'active-fair', 3: 'active-good', 4: 'active-strong' };
  const textMap = { 1: 'Weak', 2: 'Needs 12+ chars, letter & number', 3: 'Good', 4: 'Strong' };

  bars.forEach((bar, idx) => {
    bar.className = `signup-strength-bar${idx < effectiveScore ? ` ${clsMap[effectiveScore]}` : ''}`;
  });
  labelEl.textContent = textMap[effectiveScore] || '';
}

function openPolicyModal(kind) {
  const modal = document.getElementById('policy-modal');
  const titleEl = document.getElementById('policy-modal-title');
  const bodyEl = document.getElementById('policy-modal-body');
  if (!modal || !titleEl || !bodyEl) return;

  if (kind === 'terms') {
    titleEl.textContent = 'Terms of Service';
    bodyEl.innerHTML = `
      <p><strong>FlowPack Agentic Workflow Platform</strong></p>
      <p>1. Local-First Execution: Workflow execution runs within your configured sandbox and workspace boundaries with explicit permission grants.</p>
      <p>2. Account Responsibility: You are responsible for maintaining the confidentiality of your account credentials and reviewing workflow permissions before execution.</p>
      <p>3. Acceptable Use: Do not use FlowPack workflows to bypass system access controls or perform unauthorized filesystem or external API operations.</p>
    `;
  } else {
    titleEl.textContent = 'Privacy Policy';
    bodyEl.innerHTML = `
      <p><strong>FlowPack Privacy &amp; Credential Protection</strong></p>
      <p>1. Authentication Data: Your email address and profile name are managed via Supabase Auth and encrypted HttpOnly session cookies.</p>
      <p>2. Local Project Privacy: Source files and generated workflow reports remain on your local FlowPack instance and are not uploaded to cloud storage without explicit connector actions.</p>
      <p>3. Connector Credentials: OAuth credentials (such as Google Drive tokens) are encrypted server-side using AES-256-GCM and scoped strictly to your user ID via Row Level Security.</p>
    `;
  }
  modal.classList.remove('hidden');
}

document.addEventListener('DOMContentLoaded', async () => {
  preserveNextLinks();
  bindPasswordToggles();

  const alertEl = document.getElementById('signup-alert');
  const form = document.getElementById('signup-form');
  const nameInput = document.getElementById('signup-name');
  const emailInput = document.getElementById('signup-email');
  const passwordInput = document.getElementById('signup-password');
  const termsInput = document.getElementById('signup-terms');
  const submitBtn = document.getElementById('signup-submit');
  const googleBtn = document.getElementById('signup-google-btn');

  googleBtn?.addEventListener('click', () => handleGoogleAuthAttempt(googleBtn, alertEl));

  passwordInput?.addEventListener('input', () => {
    updateStrengthIndicator(passwordInput.value);
    passwordInput.classList.remove('is-invalid');
  });

  document.getElementById('btn-open-terms')?.addEventListener('click', () => openPolicyModal('terms'));
  document.getElementById('btn-open-privacy')?.addEventListener('click', () => openPolicyModal('privacy'));

  const policyModal = document.getElementById('policy-modal');
  policyModal?.addEventListener('click', (event) => {
    if (event.target === policyModal || event.target.closest('#policy-modal-close')) {
      policyModal.classList.add('hidden');
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && policyModal && !policyModal.classList.contains('hidden')) {
      policyModal.classList.add('hidden');
    }
  });

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    showAlert(alertEl, '');
    nameInput.classList.remove('is-invalid');
    emailInput.classList.remove('is-invalid');
    passwordInput.classList.remove('is-invalid');

    const fullName = nameInput.value.trim();
    if (!fullName || fullName.length > 160) {
      nameInput.classList.add('is-invalid');
      showAlert(alertEl, 'Enter your full name (up to 160 characters).', 'error');
      nameInput.focus();
      return;
    }

    const emailCheck = validateEmailValue(emailInput.value);
    if (!emailCheck.valid) {
      emailInput.classList.add('is-invalid');
      showAlert(alertEl, emailCheck.error, 'error');
      emailInput.focus();
      return;
    }

    const pwCheck = validatePasswordPolicy(passwordInput.value);
    if (!pwCheck.valid) {
      passwordInput.classList.add('is-invalid');
      showAlert(alertEl, pwCheck.error, 'error');
      passwordInput.focus();
      return;
    }

    if (!termsInput.checked) {
      showAlert(alertEl, 'Please agree to the Terms of Service and Privacy Policy to continue.', 'error');
      termsInput.focus();
      return;
    }

    const origHtml = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="spinner" style="width:15px;height:15px;"></span><span>Creating account…</span>';

    try {
      const result = await authRequest('/signup', 'POST', {
        full_name: fullName,
        email: emailCheck.value,
        password: passwordInput.value
      });

      if (result.confirmationRequired) {
        form.reset();
        updateStrengthIndicator('');
        showAlert(
          alertEl,
          'Account created! Check your email for a verification link before signing in.',
          'success'
        );
        submitBtn.disabled = false;
        submitBtn.innerHTML = origHtml;
      } else {
        window.location.assign(safeNextUrl('/'));
      }
    } catch (err) {
      showAlert(alertEl, err.message || 'The account could not be created. Check your details and try again.', 'error');
      submitBtn.disabled = false;
      submitBtn.innerHTML = origHtml;
    }
  });

  await redirectIfAuthenticated();
});
