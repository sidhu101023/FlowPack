'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
  COOKIE_NAME,
  createIntegrationSessionManager,
  cookieValue
} = require('../src/integrations/integrationAuth');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');

function fakeResponse() {
  return {
    cookies: [],
    cleared: [],
    cookie(name, value, options) { this.cookies.push({ name, value, options }); },
    clearCookie(name, options) { this.cleared.push({ name, options }); }
  };
}

function loadBrowserSessionModule(fetchImpl, removedTokens) {
  const window = {
    localStorage: {
      getItem(key) { return key === 'flowpack_supabase_access_token' ? 'legacy-valid-token' : null; },
      removeItem(key) { removedTokens.push(key); }
    }
  };
  const context = { window, fetch: fetchImpl, AbortSignal, Error, String };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'supabaseIntegrationSession.js'), 'utf8'),
    context,
    { filename: 'supabaseIntegrationSession.js' }
  );
  return window.FlowPackIntegrationAuth;
}

async function main() {
  let now = 1_800_000_000_000;
  let signIns = 0;
  let refreshes = 0;
  const authCalls = [];
  const client = { auth: {
    async signInAnonymously() {
      signIns += 1;
      return { data: { session: { access_token: `access-${signIns}`, refresh_token: `refresh-${signIns}`, expires_at: Math.floor(now / 1000) + 3600 } } };
    },
    async refreshSession({ refresh_token }) {
      refreshes += 1;
      authCalls.push(refresh_token);
      return { data: { session: { access_token: `refreshed-${refreshes}`, refresh_token: `rotated-${refreshes}`, expires_at: Math.floor(now / 1000) + 3600 } } };
    }
  } };
  const manager = createIntegrationSessionManager({
    env: { CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: ENCRYPTION_KEY },
    getClient: () => client,
    now: () => now,
    resolveToken: async (header) => {
      assert.match(header, /^Bearer /);
      return { userId: USER_ID, supabaseUserClient: { userId: USER_ID } };
    }
  });

  const firstResponse = fakeResponse();
  const first = await manager.ensure({ headers: {}, secure: false }, firstResponse);
  assert.strictEqual(first.userId, USER_ID);
  assert.strictEqual(signIns, 1);
  assert.strictEqual(firstResponse.cookies[0].name, COOKIE_NAME);
  assert.strictEqual(firstResponse.cookies[0].options.httpOnly, true);
  assert.strictEqual(firstResponse.cookies[0].options.sameSite, 'strict');
  assert.strictEqual(firstResponse.cookies[0].options.secure, false, 'Local HTTP development remains usable.');
  assert.ok(!firstResponse.cookies[0].value.includes('access-1'), 'Cookie contents must be encrypted.');

  const cookieHeader = `${COOKIE_NAME}=${firstResponse.cookies[0].value}`;
  const secondResponse = fakeResponse();
  await manager.ensure({ headers: { cookie: cookieHeader }, secure: false }, secondResponse);
  assert.strictEqual(signIns, 1, 'A persisted cookie should reuse its anonymous identity.');
  assert.strictEqual(cookieValue({ headers: { cookie: cookieHeader } }), firstResponse.cookies[0].value);

  now += 3600 * 1000;
  const refreshedResponse = fakeResponse();
  await manager.ensure({ headers: { cookie: cookieHeader }, secure: false }, refreshedResponse);
  assert.strictEqual(refreshes, 1, 'Expired sessions should refresh automatically.');
  assert.strictEqual(authCalls[0], 'refresh-1');
  assert.strictEqual(refreshedResponse.cookies[0].name, COOKIE_NAME);

  const legacyResponse = fakeResponse();
  const legacy = await manager.ensure({ headers: {}, body: { legacyAccessToken: 'legacy-valid-token' } }, legacyResponse);
  assert.strictEqual(legacy.userId, USER_ID, 'A legacy token must be verified before its identity is adopted.');
  assert.strictEqual(signIns, 1, 'A valid previous integration identity should be preserved.');
  assert.ok(!legacyResponse.cookies[0].value.includes('legacy-valid-token'));

  const browserCalls = [];
  const removedTokens = [];
  const browserAuth = loadBrowserSessionModule(async (url, init) => {
    browserCalls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }, removedTokens);
  assert.deepStrictEqual(browserCalls, [], 'Local-first startup must not contact Supabase or the integration endpoint.');
  assert.deepStrictEqual(removedTokens, []);
  await browserAuth.ensureSession();
  assert.strictEqual(browserCalls[0].url, '/api/integrations/auth/session');
  assert.strictEqual(browserCalls[0].init.credentials, 'same-origin');
  assert.strictEqual(browserCalls[0].init.headers.Authorization, undefined);
  assert.deepStrictEqual(removedTokens, ['flowpack_supabase_access_token']);

  const disabledManager = createIntegrationSessionManager({
    env: { CONNECTOR_CREDENTIAL_ENCRYPTION_KEY: ENCRYPTION_KEY },
    getClient: () => ({ auth: { async signInAnonymously() { return { error: { status: 422 } }; } } }),
    resolveToken: async () => assert.fail('Disabled anonymous Auth must not verify a token.')
  });
  await assert.rejects(() => disabledManager.ensure({ headers: {} }, fakeResponse()), (error) => error.code === 'ANONYMOUS_AUTH_UNAVAILABLE' && error.statusCode === 503);

  console.log('Integration auth session verification passed: lazy auth, anonymous identity, encrypted HttpOnly cookie, persistence, refresh, and disabled-auth failure.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
