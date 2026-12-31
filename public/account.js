(function () {
  'use strict';

  const message = document.getElementById('account-message');
  const views = [...document.querySelectorAll('[data-view]')];
  const loading = document.getElementById('account-loading');

  function setMessage(text, kind = '') {
    message.textContent = text || '';
    message.className = `account-message${kind ? ` ${kind}` : ''}`;
    message.hidden = !text;
  }

  function showView(name) {
    for (const view of views) view.hidden = view.dataset.view !== name;
  }

  function safeNext() {
    const next = new URLSearchParams(location.search).get('next') || '/account';
    if (!next.startsWith('/') || next.startsWith('//')) return '/account';
    try {
      const target = new URL(next, location.origin);
      return target.origin === location.origin ? `${target.pathname}${target.search}${target.hash}` : '/account';
    } catch { return '/account'; }
  }

  async function request(path, method = 'GET', body) {
    const response = await fetch(`/api/auth${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let result = {};
    try { result = await response.json(); } catch {}
    if (!response.ok || result.ok === false) {
      const error = new Error(result?.error?.message || 'The request could not be completed.');
      error.code = result?.error?.code;
      error.status = response.status;
      throw error;
    }
    return result;
  }

  async function submit(form, action) {
    const button = form.querySelector('button[type="submit"]');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Please wait…';
    setMessage('');
    try { return await action(); }
    catch (error) { setMessage(error.message || 'The request could not be completed.', 'error'); return null; }
    finally { button.disabled = false; button.textContent = label; }
  }

  function showProfile(user) {
    const email = document.getElementById('profile-email');
    const name = document.getElementById('profile-name');
    const avatar = document.getElementById('profile-avatar');
    const state = document.getElementById('profile-status');
    const created = document.getElementById('profile-created');
    email.textContent = user.email || 'Email unavailable';
    name.value = user.full_name || '';
    avatar.textContent = (user.full_name || user.email || 'F').trim().slice(0, 1).toUpperCase();
    state.textContent = user.email_confirmed_at ? 'Email verified' : 'Email verification pending';
    created.textContent = user.created_at ? `Account created ${new Date(user.created_at).toLocaleDateString()}` : '';
    showView('profile');
  }

  document.querySelectorAll('[data-toggle-password]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = document.getElementById(button.dataset.togglePassword);
      const visible = input.type === 'password';
      input.type = visible ? 'text' : 'password';
      button.textContent = visible ? 'Hide' : 'Show';
      button.setAttribute('aria-label', `${visible ? 'Hide' : 'Show'} password`);
    });
  });

  document.getElementById('login-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    submit(form, async () => {
      await request('/login', 'POST', { email: data.get('email'), password: data.get('password') });
      location.assign(safeNext());
      return true;
    });
  });

  document.getElementById('signup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    submit(form, async () => {
      const result = await request('/signup', 'POST', { full_name: data.get('full_name'), email: data.get('email'), password: data.get('password') });
      if (result.confirmationRequired) {
        showView('login');
        setMessage('Check your email for a verification link. Sign in after you confirm your address.', 'success');
      } else {
        location.assign(safeNext());
      }
      return true;
    });
  });

  document.getElementById('recover-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    submit(form, async () => {
      const result = await request('/recover', 'POST', { email: data.get('email') });
      setMessage(result.message, 'success');
      return true;
    });
  });

  document.getElementById('reset-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    submit(form, async () => {
      const result = await request('/password', 'POST', { password: data.get('password') });
      showProfile(result.user || {});
      setMessage('Your password has been updated.', 'success');
      return true;
    });
  });

  document.getElementById('profile-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fullName = new FormData(form).get('full_name');
    submit(form, async () => {
      const result = await request('/profile', 'PATCH', { full_name: fullName });
      if (result.user) showProfile(result.user);
      setMessage('Profile saved.', 'success');
      return true;
    });
  });

  document.getElementById('logout-button').addEventListener('click', async (event) => {
    if (!window.confirm('Sign out of your FlowPack account? Local workflows and saved Google connection records will remain.')) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await request('/logout', 'POST', {});
      location.assign('/login');
    } catch (error) {
      setMessage(error.message || 'Sign out could not be completed.', 'error');
      button.disabled = false;
    }
  });

  async function initialize() {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    const routeView = ({ '/login': 'login', '/signup': 'signup', '/forgot-password': 'forgot', '/reset-password': 'reset', '/account': 'profile' })[path] || 'login';
    const params = new URLSearchParams(location.search);
    const tokenHash = params.get('token_hash');
    const verificationType = params.get('type');
    document.querySelectorAll('[data-preserve-next]').forEach((link) => {
      const target = new URL(link.href, location.origin);
      target.searchParams.set('next', safeNext());
      link.href = `${target.pathname}${target.search}`;
    });

    if (tokenHash && verificationType !== 'recovery') {
      loading.hidden = false;
      views.forEach((view) => { view.hidden = true; });
      history.replaceState(null, '', '/account');
      try {
        const result = await request('/verify', 'POST', { token_hash: tokenHash, type: verificationType || 'signup' });
        showProfile(result.user || {});
        setMessage('Your email is verified. Your FlowPack account is ready.', 'success');
      } catch (error) {
        showView('login');
        setMessage(error.message || 'This verification link is invalid or expired.', 'error');
      } finally { loading.hidden = true; }
      return;
    }

    if (routeView === 'reset' && tokenHash) {
      loading.hidden = false;
      views.forEach((view) => { view.hidden = true; });
      history.replaceState(null, '', '/reset-password');
      try {
        await request('/verify', 'POST', { token_hash: tokenHash, type: params.get('type') || 'recovery' });
        showView('reset');
      } catch (error) {
        showView('login');
        setMessage(error.message || 'This recovery link is invalid or expired. Request a new link.', 'error');
      } finally { loading.hidden = true; }
      return;
    }

    if (routeView === 'profile' || routeView === 'reset') {
      loading.hidden = false;
      views.forEach((view) => { view.hidden = true; });
      try {
        const session = await request('/session');
        if (session.authenticated && session.user) {
          showProfile(session.user);
          if (routeView === 'reset') showView('reset');
        } else if (routeView === 'reset') {
          showView('login');
          setMessage('This recovery link is invalid or expired. Request a new link.', 'error');
        } else {
          location.replace(`/login?next=${encodeURIComponent(path + location.search)}`);
        }
      } catch (error) {
        showView('login');
        setMessage(error.message || 'Your session expired. Sign in again.', 'error');
      } finally { loading.hidden = true; }
      return;
    }

    if (routeView === 'login' || routeView === 'signup') {
      try {
        const session = await request('/session');
        if (session.authenticated) { location.replace(safeNext()); return; }
      } catch {}
    }
    showView(routeView);
    if (params.get('verified') === '1') setMessage('Email verified. Sign in to continue.', 'success');
  }

  initialize();
})();
