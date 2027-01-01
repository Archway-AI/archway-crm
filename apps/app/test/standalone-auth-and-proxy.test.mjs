import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');

const {
  deriveStandaloneSessionKey,
  getStandaloneSessionCookieName,
  isSecureStandaloneRequest,
  openStandaloneSessionCookie,
  readStandaloneSessionFromCookies,
  sealStandaloneSessionCookie,
} = require('../src/lib/standalone-session.ts');
const {
  ReadFailure,
  fetchDirectoryRecords,
  fetchTodayBriefing,
  isPreviewFallbackAllowed,
  resolveRequestConsoleAuth,
} = require('../src/lib/crm-api.ts');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');
const setupRoute = require('../src/app/api/auth/standalone/setup/route.ts');
const loginRoute = require('../src/app/api/auth/standalone/login/route.ts');
const logoutRoute = require('../src/app/api/auth/standalone/logout/route.ts');
const statusRoute = require('../src/app/api/auth/standalone/status/route.ts');

const TEST_SECRET = 'standalone_session_test_secret_at_least_32_bytes_ok';

function sampleSession(overrides = {}) {
  return {
    token: 'acrm_usr.sample_payload.sample_sig',
    user: {
      id: '00000000-0000-4000-8000-000000000042',
      orgId: 'org_acme',
      email: 'alice@acme.example',
      name: 'Alice Admin',
      role: 'admin',
    },
    expiresAtMs: Date.now() + 3600_000,
    ...overrides,
  };
}

describe('standalone encrypted session cookie', () => {
  it('fails closed in production when no strong secret is configured or dev_crm_token is used', () => {
    assert.equal(deriveStandaloneSessionKey({ NODE_ENV: 'production' }), null);
    assert.equal(deriveStandaloneSessionKey({ NODE_ENV: 'production', ARCHWAY_CRM_TOKEN: 'dev_crm_token' }), null);
    assert.equal(deriveStandaloneSessionKey({ NODE_ENV: 'production', ARCHWAY_CRM_TOKEN: 'too_short' }), null);

    assert.throws(
      () => sealStandaloneSessionCookie(sampleSession(), { secure: true, env: { NODE_ENV: 'production' } }),
      /not configured/,
    );

    const okKey = deriveStandaloneSessionKey({
      NODE_ENV: 'production',
      ARCHWAY_CRM_SESSION_SECRET: TEST_SECRET,
    });
    assert.ok(okKey);
    assert.equal(okKey.key.length, 32);
  });

  it('seals and opens AES-256-GCM cookies, binds AAD to cookie name, and rejects tampering or expiry', () => {
    const env = { NODE_ENV: 'production', ARCHWAY_CRM_SESSION_SECRET: TEST_SECRET };
    const session = sampleSession();
    const sealed = sealStandaloneSessionCookie(session, { secure: true, env });
    assert.equal(sealed.name, '__Host-archway-crm-standalone-session');
    assert.match(sealed.setCookieHeader, /HttpOnly/);
    assert.match(sealed.setCookieHeader, /SameSite=Lax/);
    assert.match(sealed.setCookieHeader, /Secure/);

    const opened = openStandaloneSessionCookie(sealed.value, { cookieName: sealed.name, env });
    assert.deepEqual(opened, session);

    // Wrong cookie name (AAD mismatch) must fail closed
    assert.equal(
      openStandaloneSessionCookie(sealed.value, {
        cookieName: getStandaloneSessionCookieName(false),
        env,
      }),
      null,
    );

    // Tampered ciphertext must fail closed
    const tampered = sealed.value.slice(0, -2) + (sealed.value.endsWith('AA') ? 'BB' : 'AA');
    assert.equal(openStandaloneSessionCookie(tampered, { cookieName: sealed.name, env }), null);

    // Expired session must fail closed
    const expired = sealStandaloneSessionCookie(sampleSession({ expiresAtMs: Date.now() - 10_000 }), {
      secure: false,
      env,
    });
    assert.equal(openStandaloneSessionCookie(expired.value, { cookieName: expired.name, env }), null);

    // Secure request refuses non-__Host cookie
    const plainCookie = sealStandaloneSessionCookie(session, { secure: false, env });
    assert.equal(
      readStandaloneSessionFromCookies((n) => (n === plainCookie.name ? plainCookie.value : undefined), {
        secure: true,
        env,
      }),
      null,
    );
  });
});

describe('standalone BFF auth gate and zero silent preview fallback', () => {
  it('blocks unauthenticated /api/crm/* with 401 and forwards Bearer acrm_usr.* without spoofed headers when signed in', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      CRM_APP_URL: process.env.CRM_APP_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_CONSOLE_URL;
    delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
    delete process.env.ARCHWAY_PREVIEW_MODE;
    delete process.env.CRM_APP_URL;
    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;

    let fetchCount = 0;
    let capturedHeaders = null;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      fetchCount += 1;
      capturedHeaders = init?.headers ?? {};
      return new Response(JSON.stringify({ ok: true, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. No cookie -> 401 AUTH_REQUIRED without touching upstream
    const unauth = await crmProxy.GET(new NextRequest('http://127.0.0.1:3020/api/crm/tasks'), {
      params: Promise.resolve({ path: ['tasks'] }),
    });
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.code, 'AUTH_REQUIRED');
    assert.equal(fetchCount, 0);

    // 2. Valid standalone cookie -> forwards Bearer acrm_usr.* with ZERO spoofed role/org/actor headers
    const sealed = sealStandaloneSessionCookie(sampleSession(), { secure: false });
    const req = new NextRequest('http://127.0.0.1:3020/api/crm/tasks', {
      headers: { cookie: `${sealed.name}=${sealed.value}` },
    });
    const authed = await crmProxy.GET(req, { params: Promise.resolve({ path: ['tasks'] }) });
    assert.equal(authed.status, 200);
    assert.equal(fetchCount, 1);
    assert.equal(capturedHeaders.authorization, 'Bearer acrm_usr.sample_payload.sample_sig');
    assert.equal('x-archway-role' in capturedHeaders, false);
    assert.equal('x-archway-actor-id' in capturedHeaders, false);
    assert.equal('x-archway-org-id' in capturedHeaders, false);
  });

  it('never falls back to Northstar Roasters preview data or fake 200 OK when CRM_API_URL is unreachable', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_CONSOLE_URL;
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = 'http://127.0.0.1:1';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;
    process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';

    assert.equal(isPreviewFallbackAllowed(), false);

    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:1');
    });

    // Server reads must throw ReadFailure, never return Northstar Roasters demo data
    await assert.rejects(() => fetchTodayBriefing(), (err) => err instanceof ReadFailure && err.status === 503);
    await assert.rejects(() => fetchDirectoryRecords('company'), (err) => err instanceof ReadFailure && err.status === 503);

    // Proxy mutation must return 503 UPSTREAM_UNAVAILABLE, never fake 200/201 previewMode response
    const mutationRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Follow up' }),
      }),
      { params: Promise.resolve({ path: ['tasks'] }) },
    );
    assert.equal(mutationRes.status, 503);
    const mutationJson = await mutationRes.json();
    assert.equal(mutationJson.ok, false);
    assert.equal(mutationJson.previewMode, undefined);
    assert.equal(mutationJson.error.code, 'UPSTREAM_UNAVAILABLE');
  });

  it('seals HttpOnly session cookies on /api/auth/standalone/setup & login without leaking raw token and clears on logout', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      CRM_APP_URL: process.env.CRM_APP_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_CRM_ORG_ID: process.env.ARCHWAY_CRM_ORG_ID,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.CRM_APP_URL;
    process.env.CRM_API_URL = 'http://crm-api.internal:4201';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;
    process.env.ARCHWAY_CRM_ORG_ID = 'org_acme';

    t.mock.method(globalThis, 'fetch', async (url) => {
      const target = String(url);
      if (target.endsWith('/v1/auth/standalone/status')) {
        return new Response(JSON.stringify({ ok: true, enabled: true, setup_required: true, org_id: 'org_acme' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          token: 'acrm_usr.secret_payload.secret_sig',
          user: {
            id: '00000000-0000-4000-8000-000000000042',
            org_id: 'org_acme',
            email: 'admin@acme.example',
            display_name: 'Alice Admin',
            role: 'admin',
          },
        }),
        { status: target.endsWith('/setup') ? 201 : 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const statusRes = await statusRoute.GET();
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).setup_required, true);

    const setupRes = await setupRoute.POST(
      new NextRequest('http://127.0.0.1:3020/api/auth/standalone/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ display_name: 'Alice Admin', email: 'admin@acme.example', password: 'StrongPassword123!' }),
      }),
    );
    assert.equal(setupRes.status, 201);
    const setupCookie = setupRes.headers.get('set-cookie') ?? '';
    assert.match(setupCookie, /archway-crm-standalone-session=/);
    assert.match(setupCookie, /HttpOnly/);
    const setupJson = await setupRes.json();
    assert.equal(setupJson.ok, true);
    assert.equal('token' in setupJson, false, 'BFF must not expose raw bearer token to browser JS');

    const loginRes = await loginRoute.POST(
      new NextRequest('https://crm.acme.example/api/auth/standalone/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@acme.example', password: 'StrongPassword123!' }),
      }),
    );
    assert.equal(loginRes.status, 200);
    const loginCookie = loginRes.headers.get('set-cookie') ?? '';
    assert.match(loginCookie, /__Host-archway-crm-standalone-session=/);
    assert.match(loginCookie, /Secure/);
    const loginJson = await loginRes.json();
    assert.equal('token' in loginJson, false);

    const logoutRes = await logoutRoute.POST(
      new NextRequest('https://crm.acme.example/api/auth/standalone/logout', {
        method: 'POST',
        headers: { accept: 'application/json' },
      }),
    );
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/);
  });

  it('resolves identical __Host- secure cookie semantics between /login, /setup, /api/crm/*, and SSR when CRM_APP_URL is https without x-forwarded-proto', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      CRM_APP_URL: process.env.CRM_APP_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_CRM_ORG_ID: process.env.ARCHWAY_CRM_ORG_ID,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
      ARCHWAY_CONSOLE_CLIENT_ID: process.env.ARCHWAY_CONSOLE_CLIENT_ID,
      ARCHWAY_CONSOLE_REDIRECT_URI: process.env.ARCHWAY_CONSOLE_REDIRECT_URI,
      ARCHWAY_CONSOLE_COOKIE_KEYS: process.env.ARCHWAY_CONSOLE_COOKIE_KEYS,
      ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK: process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_CONSOLE_URL;
    delete process.env.ARCHWAY_CONSOLE_CLIENT_ID;
    delete process.env.ARCHWAY_CONSOLE_REDIRECT_URI;
    delete process.env.ARCHWAY_CONSOLE_COOKIE_KEYS;
    delete process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK;
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = 'http://crm-api.internal:4201';
    process.env.CRM_APP_URL = 'https://crm.example.com';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;
    process.env.ARCHWAY_CRM_ORG_ID = 'org_acme';

    // 1. Direct helper parity: internal reverse-proxy req.url (http://127.0.0.1:3020) and SSR (no req.url) both resolve secure=true
    const routeSecure = isSecureStandaloneRequest({
      url: 'http://127.0.0.1:3020/api/auth/standalone/login',
      forwardedProto: null,
    });
    const ssrSecure = isSecureStandaloneRequest({ forwardedProto: null });
    assert.equal(routeSecure, true);
    assert.equal(ssrSecure, true);
    assert.equal(getStandaloneSessionCookieName(routeSecure), '__Host-archway-crm-standalone-session');
    assert.equal(getStandaloneSessionCookieName(ssrSecure), '__Host-archway-crm-standalone-session');

    let capturedProxyAuth = null;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const target = String(url);
      if (target.endsWith('/v1/auth/standalone/login') || target.endsWith('/v1/auth/standalone/setup')) {
        return new Response(
          JSON.stringify({
            ok: true,
            token: 'acrm_usr.proxy_payload.proxy_sig',
            user: {
              id: '00000000-0000-4000-8000-000000000042',
              org_id: 'org_acme',
              email: 'admin@acme.example',
              display_name: 'Alice Admin',
              role: 'admin',
            },
          }),
          { status: target.endsWith('/setup') ? 201 : 200, headers: { 'content-type': 'application/json' } },
        );
      }
      capturedProxyAuth = init?.headers?.authorization ?? null;
      return new Response(JSON.stringify({ ok: true, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 2. /login and /setup behind reverse proxy without x-forwarded-proto emit __Host- Secure cookie
    const loginRes = await loginRoute.POST(
      new NextRequest('http://127.0.0.1:3020/api/auth/standalone/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@acme.example', password: 'StrongPassword123!' }),
      }),
    );
    assert.equal(loginRes.status, 200);
    const loginSetCookie = loginRes.headers.get('set-cookie') ?? '';
    assert.match(loginSetCookie, /^__Host-archway-crm-standalone-session=/);
    assert.match(loginSetCookie, /;\s*Secure\b/);

    const setupRes = await setupRoute.POST(
      new NextRequest('http://127.0.0.1:3020/api/auth/standalone/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          display_name: 'Alice Admin',
          email: 'admin@acme.example',
          password: 'StrongPassword123!',
        }),
      }),
    );
    assert.equal(setupRes.status, 201);
    const setupSetCookie = setupRes.headers.get('set-cookie') ?? '';
    assert.match(setupSetCookie, /^__Host-archway-crm-standalone-session=/);
    assert.match(setupSetCookie, /;\s*Secure\b/);

    // Parse exact cookie pair emitted by /login and verify BOTH SSR and /api/crm/* accept it without x-forwarded-proto
    const cookiePair = loginSetCookie.split(';')[0];
    const eqIdx = cookiePair.indexOf('=');
    const cookieName = cookiePair.slice(0, eqIdx);
    const cookieValue = cookiePair.slice(eqIdx + 1);
    assert.equal(cookieName, '__Host-archway-crm-standalone-session');

    const ssrAuth = await resolveRequestConsoleAuth({
      getCookie: (name) => (name === cookieName ? cookieValue : undefined),
      getHeader: () => null,
    });
    assert.equal(ssrAuth.standaloneSession?.token, 'acrm_usr.proxy_payload.proxy_sig');
    assert.equal(ssrAuth.standaloneSession?.user.email, 'admin@acme.example');

    const proxyRes = await crmProxy.GET(
      new NextRequest('http://127.0.0.1:3020/api/crm/tasks', {
        headers: { cookie: `${cookieName}=${cookieValue}` },
      }),
      { params: Promise.resolve({ path: ['tasks'] }) },
    );
    assert.equal(proxyRes.status, 200);
    assert.equal(capturedProxyAuth, 'Bearer acrm_usr.proxy_payload.proxy_sig');

    // 3. When Console OAuth is configured, SSR reads standalone cookie iff ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK=1
    const consoleCookieKey = Buffer.alloc(32, 7).toString('base64');
    process.env.ARCHWAY_CONSOLE_URL = 'https://console.example.com';
    process.env.ARCHWAY_CONSOLE_CLIENT_ID = 'crm-client';
    process.env.ARCHWAY_CONSOLE_REDIRECT_URI = 'https://crm.example.com/api/auth/callback';
    process.env.ARCHWAY_CONSOLE_COOKIE_KEYS = consoleCookieKey;

    const consoleStrict = await resolveRequestConsoleAuth({
      getCookie: (name) => (name === cookieName ? cookieValue : undefined),
      getHeader: () => null,
    });
    assert.equal(consoleStrict.consoleConfigured, true);
    assert.equal(consoleStrict.allowStandaloneFallback, false);
    assert.equal(consoleStrict.standaloneSession, null);

    process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK = '1';
    const consoleWithFallback = await resolveRequestConsoleAuth({
      getCookie: (name) => (name === cookieName ? cookieValue : undefined),
      getHeader: () => null,
    });
    assert.equal(consoleWithFallback.consoleConfigured, true);
    assert.equal(consoleWithFallback.allowStandaloneFallback, true);
    assert.equal(consoleWithFallback.standaloneSession?.token, 'acrm_usr.proxy_payload.proxy_sig');
  });
});
