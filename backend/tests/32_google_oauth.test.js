import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { GoogleOAuthService } from '../src/services/googleOAuthService.js';
import { createTestUser, cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

describe('Task 2.1: GoogleOAuthService PKCE, State, ID Token & Opaque Exchange', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    await GoogleOAuthService.clearAll();
    GoogleOAuthService._setNowForTest(null);
    GoogleOAuthService._setOAuthClientForTest(null);
    process.env.GOOGLE_CLIENT_ID = 'google-client-id-test';
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret-test';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:5000/api/v1/auth/google/callback';
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    GoogleOAuthService._setNowForTest(null);
    GoogleOAuthService._setOAuthClientForTest(null);
    await GoogleOAuthService.clearAll();
  });

  it('fails closed when Google OAuth config is incomplete and reports availability accurately', async () => {
    assert.equal(GoogleOAuthService.isConfigured(), true);
    delete process.env.GOOGLE_CLIENT_SECRET;
    assert.equal(GoogleOAuthService.isConfigured(), false);

    await assert.rejects(
      () => GoogleOAuthService.createAuthorizationUrl(),
      (err) => err?.statusCode === 503
    );
  });

  it('generates S256 PKCE authorization URL, enforces single-claim 10m state, and validates ID token claims', async () => {
    let now = 1_700_000_000_000;
    GoogleOAuthService._setNowForTest(() => now);

    const { url, state } = await GoogleOAuthService.createAuthorizationUrl();
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(parsed.searchParams.get('client_id'), 'google-client-id-test');
    assert.equal(parsed.searchParams.get('redirect_uri'), 'http://localhost:5000/api/v1/auth/google/callback');
    assert.equal(parsed.searchParams.get('state'), state);
    assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
    const challenge = parsed.searchParams.get('code_challenge');
    assert.ok(challenge && challenge.length > 20);

    let capturedGetTokenArgs = null;
    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async (args) => {
        capturedGetTokenArgs = args;
        return { tokens: { id_token: 'mock-id-token-1' } };
      },
      verifyIdToken: async ({ idToken, audience }) => {
        assert.equal(idToken, 'mock-id-token-1');
        assert.equal(audience, 'google-client-id-test');
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: 'google-client-id-test',
            sub: 'google-sub-001',
            email: 'OAuth.User@Polaris-Test.local',
            email_verified: true,
            name: 'OAuth Engineer'
          })
        };
      }
    }));

    const profile = await GoogleOAuthService.verifyCallbackAndExtractProfile({
      code: 'auth-code-xyz',
      state
    });
    assert.equal(profile.providerAccountId, 'google-sub-001');
    assert.equal(profile.email, 'oauth.user@polaris-test.local');
    assert.equal(profile.name, 'OAuth Engineer');
    assert.ok(capturedGetTokenArgs?.codeVerifier);
    const expectedChallenge = crypto
      .createHash('sha256')
      .update(capturedGetTokenArgs.codeVerifier)
      .digest('base64url');
    assert.equal(expectedChallenge, challenge);

    // State replay must be rejected
    await assert.rejects(
      () => GoogleOAuthService.verifyCallbackAndExtractProfile({ code: 'auth-code-xyz', state }),
      (err) => err?.code === 'invalid_state'
    );

    // Expired state (>10m) must be rejected
    const { state: expiredState } = await GoogleOAuthService.createAuthorizationUrl();
    now += 10 * 60 * 1000 + 1;
    await assert.rejects(
      () => GoogleOAuthService.verifyCallbackAndExtractProfile({ code: 'c2', state: expiredState }),
      (err) => err?.code === 'invalid_state'
    );
  });

  it('rejects unverified Google email, reserved guest email, and expired or replayed exchange codes', async () => {
    let now = 1_700_000_000_000;
    GoogleOAuthService._setNowForTest(() => now);

    const { state: s1 } = await GoogleOAuthService.createAuthorizationUrl();
    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'tok-unverified' } }),
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: 'google-client-id-test',
          sub: 'sub-unverified',
          email: `unverified${TEST_EMAIL_DOMAIN}`,
          email_verified: false
        })
      })
    }));
    await assert.rejects(
      () => GoogleOAuthService.verifyCallbackAndExtractProfile({ code: 'c1', state: s1 }),
      (err) => err?.code === 'unverified_email'
    );

    const { state: s2 } = await GoogleOAuthService.createAuthorizationUrl();
    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'tok-guest' } }),
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: 'google-client-id-test',
          sub: 'sub-guest',
          email: 'guest@polaris.audio',
          email_verified: true
        })
      })
    }));
    await assert.rejects(
      () => GoogleOAuthService.verifyCallbackAndExtractProfile({ code: 'c2', state: s2 }),
      (err) => err?.code === 'unverified_email'
    );

    // Single-claim 2m opaque exchange code
    const exchangeCode = await GoogleOAuthService.createExchangeCode({ userId: 'u-123' });
    const [claim1, claim2] = await Promise.all([
      GoogleOAuthService.consumeExchangeCode(exchangeCode),
      GoogleOAuthService.consumeExchangeCode(exchangeCode)
    ]);
    assert.equal([claim1, claim2].filter(Boolean).length, 1);

    const expiredCode = await GoogleOAuthService.createExchangeCode({ userId: 'u-456' });
    now += 2 * 60 * 1000 + 1;
    assert.equal(await GoogleOAuthService.consumeExchangeCode(expiredCode), null);
  });
});

describe('Tasks 2.2 & 2.3: Google Account Resolution, Auto-Linking & HTTP Endpoints', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    await cleanupTestData();
    await GoogleOAuthService.clearAll();
    GoogleOAuthService._setNowForTest(null);
    GoogleOAuthService._setOAuthClientForTest(null);
    process.env.APP_BASE_URL = 'http://localhost:5173';
    process.env.GOOGLE_CLIENT_ID = 'google-client-id-http';
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret-http';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:5000/api/v1/auth/google/callback';
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    GoogleOAuthService._setNowForTest(null);
    GoogleOAuthService._setOAuthClientForTest(null);
    await GoogleOAuthService.clearAll();
    await cleanupTestData();
  });

  it('reports provider status and fails closed (503) on GET /api/v1/auth/google when unconfigured', async () => {
    const enabledRes = await request(app).get('/api/v1/auth/providers');
    assert.equal(enabledRes.status, 200);
    assert.equal(enabledRes.body.googleEnabled, true);

    delete process.env.GOOGLE_CLIENT_ID;
    const disabledRes = await request(app).get('/api/v1/auth/providers');
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.body.googleEnabled, false);

    const initDisabledRes = await request(app).get('/api/v1/auth/google');
    assert.equal(initDisabledRes.status, 503);
  });

  it('provisions new verified Google user once, grants 5 tokens, logs in repeat sign-ins, and prevents exchange replay', async () => {
    const email = `google-new-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const sub = `google-sub-new-${Date.now()}`;

    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'id-tok-new' } }),
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: 'google-client-id-http',
          sub,
          email,
          email_verified: true,
          name: 'Google New Engineer'
        })
      })
    }));

    // 1. Initiate OAuth -> 302 redirect to Google with state
    const initRes = await request(app).get('/api/v1/auth/google');
    assert.equal(initRes.status, 302);
    const googleUrl = new URL(initRes.headers.location);
    const state = googleUrl.searchParams.get('state');
    assert.ok(state);

    // 2. Callback -> 302 redirect to frontend /auth/google/callback?code=... (no raw JWT in URL)
    const cbRes = await request(app).get(`/api/v1/auth/google/callback?code=google-code-1&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 302);
    const appRedirect = new URL(cbRes.headers.location);
    assert.equal(appRedirect.origin + appRedirect.pathname, 'http://localhost:5173/auth/google/callback');
    assert.equal(appRedirect.searchParams.get('token'), null);
    const exchangeCode = appRedirect.searchParams.get('code');
    assert.ok(exchangeCode);

    // 3. Exchange single-use code -> 200 JWT + user + 5 tokens
    const exchangeRes = await request(app)
      .post('/api/v1/auth/google/exchange')
      .send({ code: exchangeCode });
    assert.equal(exchangeRes.status, 200);
    assert.ok(exchangeRes.body.token);
    assert.equal(exchangeRes.body.user.email, email);
    assert.equal(exchangeRes.body.user.hasPassword, false);
    assert.equal(exchangeRes.body.user.emailVerified, true);
    assert.equal(exchangeRes.body.wallet.balance, 5);

    // Replay exchange must return 400
    const replayRes = await request(app)
      .post('/api/v1/auth/google/exchange')
      .send({ code: exchangeCode });
    assert.equal(replayRes.status, 400);

    // 4. Repeat Google sign-in for same sub -> no extra welcome grants
    const init2 = await request(app).get('/api/v1/auth/google');
    const state2 = new URL(init2.headers.location).searchParams.get('state');
    const cb2 = await request(app).get(`/api/v1/auth/google/callback?code=google-code-2&state=${encodeURIComponent(state2)}`);
    const code2 = new URL(cb2.headers.location).searchParams.get('code');
    const exchange2 = await request(app).post('/api/v1/auth/google/exchange').send({ code: code2 });
    assert.equal(exchange2.status, 200);
    assert.equal(exchange2.body.wallet.balance, 5);

    const txCount = await prisma.tokenTransaction.count({ where: { userId: exchangeRes.body.user.id } });
    assert.equal(txCount, 1);
  });

  it('auto-links verified Google account to existing local user without resetting passwordHash or duplicating welcome grant', async () => {
    const existing = await createTestUser({
      name: 'Local First User',
      email: `local-first-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'LocalPassword1!',
      balance: 9
    });
    const sub = `google-sub-link-${Date.now()}`;

    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'id-tok-link' } }),
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: 'google-client-id-http',
          sub,
          email: existing.user.email,
          email_verified: true,
          name: 'Google Display Name'
        })
      })
    }));

    const initRes = await request(app).get('/api/v1/auth/google');
    const state = new URL(initRes.headers.location).searchParams.get('state');
    const cbRes = await request(app).get(`/api/v1/auth/google/callback?code=link-code&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 302);
    const code = new URL(cbRes.headers.location).searchParams.get('code');
    const exchangeRes = await request(app).post('/api/v1/auth/google/exchange').send({ code });

    assert.equal(exchangeRes.status, 200);
    assert.equal(exchangeRes.body.user.id, existing.user.id);
    assert.equal(exchangeRes.body.user.hasPassword, true);
    assert.equal(exchangeRes.body.wallet.balance, 9);

    const linkedAuth = await prisma.authAccount.findUnique({
      where: { provider_providerAccountId: { provider: 'google', providerAccountId: sub } }
    });
    assert.equal(linkedAuth?.userId, existing.user.id);

    // Local password still works after Google linking
    const localLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: existing.user.email, password: existing.rawPassword });
    assert.equal(localLoginRes.status, 200);
  });

  it('redirects cleanly on callback error/invalid state and blocks SUSPENDED users', async () => {
    const deniedCb = await request(app).get('/api/v1/auth/google/callback?error=access_denied');
    assert.equal(deniedCb.status, 302);
    assert.match(deniedCb.headers.location, /\/login\?oauthError=access_denied/);

    const badStateCb = await request(app).get('/api/v1/auth/google/callback?code=abc&state=tampered');
    assert.equal(badStateCb.status, 302);
    assert.match(badStateCb.headers.location, /\/login\?oauthError=invalid_state/);

    const suspended = await createTestUser({
      email: `suspended-google-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      status: 'SUSPENDED',
      statusReason: 'Abuse'
    });
    const sub = `sub-susp-${Date.now()}`;
    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'id-tok-susp' } }),
      verifyIdToken: async () => ({
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          aud: 'google-client-id-http',
          sub,
          email: suspended.user.email,
          email_verified: true
        })
      })
    }));

    const initRes = await request(app).get('/api/v1/auth/google');
    const state = new URL(initRes.headers.location).searchParams.get('state');
    const suspCb = await request(app).get(`/api/v1/auth/google/callback?code=susp-code&state=${encodeURIComponent(state)}`);
    assert.equal(suspCb.status, 302);
    assert.match(suspCb.headers.location, /\/login\?oauthError=suspended/);
  });

  it('rolls back user and wallet creation if AuthAccount linking fails mid-transaction', async () => {
    const email = `rollback-oauth-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const sub = `sub-rollback-${Date.now()}`;
    const originalTransaction = prisma.$transaction.bind(prisma);

    prisma.$transaction = (cb, ...opts) =>
      originalTransaction(async (tx) => {
        const proxyTx = new Proxy(tx, {
          get(target, prop) {
            if (prop === 'authAccount') {
              return new Proxy(target.authAccount, {
                get(del, method) {
                  if (method === 'create') {
                    return async () => {
                      throw new Error('Injected authAccount create failure');
                    };
                  }
                  const val = Reflect.get(del, method, del);
                  return typeof val === 'function' ? val.bind(del) : val;
                }
              });
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          }
        });
        return cb(proxyTx);
      }, ...opts);

    try {
      await assert.rejects(
        () =>
          GoogleOAuthService.resolveOrProvisionGoogleUser(
            { providerAccountId: sub, email, name: 'Rollback OAuth' },
            prisma
          ),
        /Injected authAccount create failure/
      );
    } finally {
      prisma.$transaction = originalTransaction;
    }

    const leaked = await prisma.user.findUnique({ where: { email } });
    assert.equal(leaked, null);
  });
});
