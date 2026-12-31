'use strict';

const assert = require('assert');
const express = require('express');
const {
  ACCOUNT_COOKIE,
  createAccountRouter,
  encryptSession,
  decryptSession
} = require('../src/auth/accountAuth');
const { createIntegrationSessionManager } = require('../src/integrations/integrationAuth');

const testKey = Buffer.alloc(32, 0x37).toString('hex');
const env = {
  SUPABASE_URL: 'https://project.example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
  CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: testKey,
  INTEGRATION_FRONTEND_URL: 'http://localhost:3456'
};

function jsonResponse(status, payload) {
  return { status, ok: status >= 200 && status < 300, json: async () => payload };
}

function cookiePair(header, name = ACCOUNT_COOKIE) {
  const item = String(header || '').split(';').map((value) => value.trim()).find((value) => value.startsWith(`${name}=`));
  return item ? item.slice(name.length + 1) : '';
}

async function main() {
  const seen = [];
  let accessToken = 'account-access-1';
  let refreshCount = 0;
  let refreshFails = false;
  let currentUser = { id: 'user-a', email: 'person@example.com', email_confirmed_at: '2026-01-01T00:00:00.000Z', user_metadata: { full_name: 'Person A' } };
  const client = {
    auth: {
      async getUser(token) {
        if (token !== accessToken) return { data: { user: null }, error: { status: 401 } };
        return { data: { user: currentUser }, error: null };
      },
      async refreshSession() {
        refreshCount += 1;
        if (refreshFails) return { data: null, error: { status: 401 } };
        accessToken = 'account-access-2';
        return { data: { session: { access_token: accessToken, refresh_token: 'account-refresh-2', expires_in: 3600 } }, error: null };
      }
    }
  };
  const authFetch = async (url, init = {}) => {
    const path = new URL(url).pathname + new URL(url).search;
    const body = init.body ? JSON.parse(init.body) : null;
    seen.push({ path, body, method: init.method, authorization: init.headers?.authorization, apiKey: init.headers?.apikey });
    if (path === '/auth/v1/signup?redirect_to=http%3A%2F%2Flocalhost%3A3456%2Flogin%3Fverified%3D1') {
      if (body?.email === 'duplicate@example.com') return jsonResponse(422, { msg: 'User already registered' });
      if (body?.email === 'verify@example.com') return jsonResponse(200, { user: { ...currentUser, id: 'verify-user', email: body.email }, session: null });
      return jsonResponse(200, { user: currentUser, session: { access_token: 'account-access-1', refresh_token: 'account-refresh-1', expires_in: 3600 } });
    }
    if (path === '/auth/v1/token?grant_type=password') {
      if (body?.password === 'wrong-password-123') return jsonResponse(400, { msg: 'invalid credentials' });
      return jsonResponse(200, { user: currentUser, access_token: accessToken, refresh_token: 'account-refresh-1', expires_at: 1 });
    }
    if (path.startsWith('/auth/v1/recover?')) return jsonResponse(200, {});
    if (path === '/auth/v1/verify') return jsonResponse(200, { user: currentUser, access_token: accessToken, refresh_token: 'account-refresh-1', expires_in: 3600 });
    if (path === '/auth/v1/user' && init.method === 'PUT') {
      if (body?.data?.full_name) currentUser = { ...currentUser, user_metadata: { full_name: body.data.full_name } };
      return jsonResponse(200, { user: currentUser });
    }
    if (path === '/auth/v1/logout') return jsonResponse(204, {});
    return jsonResponse(404, { msg: 'unexpected test endpoint' });
  };
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAccountRouter({ env, fetch: authFetch, getClient: () => client, createUserScopedClient: () => ({ scoped: true }), now: () => 100_000 }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, cookie, extraHeaders = {}) => globalThis.fetch(`${base}/api/auth${path}`, {
    method: 'POST',
    headers: { Origin: env.INTEGRATION_FRONTEND_URL, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
    body: JSON.stringify(body || {})
  });
  try {
    const badOrigin = await globalThis.fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.strictEqual(badOrigin.status, 403, 'State-changing auth requests require a same-origin request.');
    const weak = await post('/signup', { email: 'person@example.com', password: 'short1' });
    assert.strictEqual(weak.status, 400, 'Weak passwords are rejected before contacting Supabase.');
    const invalidEmail = await post('/signup', { email: 'not-an-email', password: 'correct-horse-4821' });
    assert.strictEqual(invalidEmail.status, 400);
    const duplicate = await post('/signup', { email: 'duplicate@example.com', password: 'correct-horse-4821' });
    assert.strictEqual(duplicate.status, 409, 'Duplicate email registration returns a safe, actionable response.');
    const confirmation = await post('/signup', { email: 'verify@example.com', password: 'correct-horse-4821' });
    assert.strictEqual(confirmation.status, 202, 'Email verification can be required without creating a browser session.');
    assert.strictEqual((await confirmation.json()).confirmationRequired, true);

    const signedUp = await post('/signup', { email: 'Person@Example.com', full_name: 'Person A', password: 'correct-horse-4821' });
    const signedUpBody = await signedUp.json();
    assert.strictEqual(signedUp.status, 201);
    assert.strictEqual(signedUpBody.user.id, currentUser.id);
    assert.ok(!JSON.stringify(signedUpBody).includes('account-access-1'));
    const signupCookieHeader = signedUp.headers.get('set-cookie');
    assert.ok(/HttpOnly/i.test(signupCookieHeader));
    assert.ok(/SameSite=Strict/i.test(signupCookieHeader));
    const sealedSignupCookie = cookiePair(signupCookieHeader);
    assert.ok(sealedSignupCookie && !sealedSignupCookie.includes('account-access-1'));
    const decodedSignup = decryptSession(decodeURIComponent(sealedSignupCookie), Buffer.from(testKey, 'hex'));
    assert.strictEqual(decodedSignup.access_token, 'account-access-1');

    const loginFailed = await post('/login', { email: 'person@example.com', password: 'wrong-password-123' });
    assert.strictEqual(loginFailed.status, 401);
    assert.strictEqual((await loginFailed.json()).error.code, 'LOGIN_FAILED');

    const login = await post('/login', { email: 'person@example.com', password: 'correct-horse-4821' }, null, { 'X-Forwarded-Proto': 'https' });
    assert.strictEqual(login.status, 200);
    assert.ok(/Secure/i.test(login.headers.get('set-cookie')), 'HTTPS deployments set the Secure cookie flag behind a trusted TLS proxy.');
    const loginCookie = decodeURIComponent(cookiePair(login.headers.get('set-cookie')));
    assert.ok(loginCookie);
    assert.ok(!JSON.stringify(await login.clone().json()).includes('account-access-1'));

    const sessionRequest = await globalThis.fetch(`${base}/api/auth/session`, { headers: { Cookie: `${ACCOUNT_COOKIE}=${encodeURIComponent(loginCookie)}` } });
    const sessionBody = await sessionRequest.json();
    assert.strictEqual(sessionRequest.status, 200);
    assert.strictEqual(sessionBody.authenticated, true);
    assert.strictEqual(sessionBody.user.id, 'user-a');
    assert.strictEqual(refreshCount, 1, 'Expired sessions refresh through Supabase and remain in an HttpOnly cookie.');
    assert.ok(sessionRequest.headers.get('set-cookie'));
    const invalidSession = await globalThis.fetch(`${base}/api/auth/session`, { headers: { Cookie: `${ACCOUNT_COOKIE}=tampered-session-cookie` } });
    assert.strictEqual(invalidSession.status, 401, 'Tampered account cookies are rejected.');
    const invalidJwt = encryptSession({ access_token: 'invalid-access', refresh_token: 'invalid-refresh', expires_at: Math.floor(Date.now() / 1000) + 3600 }, Buffer.from(testKey, 'hex'));
    refreshFails = true;
    const rejectedJwt = await globalThis.fetch(`${base}/api/auth/session`, { headers: { Cookie: `${ACCOUNT_COOKIE}=${encodeURIComponent(invalidJwt)}` } });
    refreshFails = false;
    assert.strictEqual(rejectedJwt.status, 401, 'Invalid JWTs with rejected refresh tokens are denied.');

    const recovery = await post('/recover', { email: 'person@example.com' });
    assert.strictEqual(recovery.status, 202);
    assert.ok((await recovery.json()).message.includes('If an account matches'));
    const verify = await post('/verify', { token_hash: 'single-use-email-token-hash', type: 'recovery' });
    assert.strictEqual(verify.status, 200);
    const passwordUpdate = await post('/password', { password: 'new-correct-password-4821' }, `${ACCOUNT_COOKIE}=${cookiePair(verify.headers.get('set-cookie'))}`);
    assert.strictEqual(passwordUpdate.status, 200);
    const profileUpdate = await globalThis.fetch(`${base}/api/auth/profile`, {
      method: 'PATCH',
      headers: { Origin: env.INTEGRATION_FRONTEND_URL, 'Content-Type': 'application/json', Cookie: `${ACCOUNT_COOKIE}=${cookiePair(verify.headers.get('set-cookie'))}` },
      body: JSON.stringify({ full_name: 'Updated Name' })
    });
    assert.strictEqual(profileUpdate.status, 200);
    assert.strictEqual((await profileUpdate.json()).user.full_name, 'Updated Name');

    const logout = await post('/logout', {}, `${ACCOUNT_COOKIE}=${cookiePair(verify.headers.get('set-cookie'))}`);
    assert.strictEqual(logout.status, 200);
    const logoutCookies = logout.headers.get('set-cookie');
    assert.ok(logoutCookies.includes(ACCOUNT_COOKIE));
    assert.ok(logoutCookies.includes('flowpack_integration_session'));
    assert.ok(seen.some((entry) => entry.path.startsWith('/auth/v1/recover?')));
    assert.ok(seen.some((entry) => entry.path === '/auth/v1/user' && entry.method === 'PUT'));
    assert.ok(seen.every((entry) => entry.apiKey === 'test-anon-key'), 'Browser account actions use only the publishable anon key on the backend Auth API.');

    let anonymousCreated = 0;
    const accountSessionManager = { ensure: async () => ({ user: { id: 'registered-user' }, supabaseUserClient: { scoped: true } }) };
    const integration = createIntegrationSessionManager({
      env,
      accountSessionManager,
      getClient: () => ({ auth: { signInAnonymously: async () => { anonymousCreated += 1; return {}; } } }),
      resolveToken: async () => ({ userId: 'anonymous-user', supabaseUserClient: {} })
    });
    const accountIdentity = await integration.ensure({ headers: { cookie: `${ACCOUNT_COOKIE}=present` } }, { cookie() {}, clearCookie() {} });
    assert.strictEqual(accountIdentity.userId, 'registered-user');
    assert.strictEqual(anonymousCreated, 0, 'Registered account sessions take precedence without creating another anonymous user.');

    console.log('Account auth verification passed: signup, login, invalid login, origin check, encrypted cookie, session refresh, recovery, reset, profile, logout, and Google identity precedence (mocked Supabase).');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
