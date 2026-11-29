import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import app from '../src/app.js';
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js';
import { EmailVerificationService } from '../src/services/emailVerificationService.js';
import { GoogleOAuthService } from '../src/services/googleOAuthService.js';
import { TurnstileService } from '../src/services/turnstileService.js';
import { TEST_EMAIL_DOMAIN, cleanupTestData } from './helpers/testDb.js';

describe('Task 2.1: TurnstileService configuration, siteverify, action binding, & outage handling', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    TurnstileService._setFetchForTest(null);
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    TurnstileService._setFetchForTest(null);
  });

  it('reports disabled and bypasses verification when both keys are unset', async () => {
    assert.equal(TurnstileService.isConfigured(), false);
    assert.equal(TurnstileService.isPartiallyConfigured(), false);
    assert.deepEqual(TurnstileService.getPublicConfig(), {
      turnstileEnabled: false,
      turnstileSiteKey: null
    });

    let fetchCalled = false;
    TurnstileService._setFetchForTest(async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    });

    const result = await TurnstileService.verifyToken({ token: '', expectedAction: 'login' });
    assert.equal(result.success, true);
    assert.equal(result.bypassed, true);
    assert.equal(fetchCalled, false);
  });

  it('fails closed with 503 when only one Turnstile key is configured', async () => {
    process.env.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
    assert.equal(TurnstileService.isConfigured(), false);
    assert.equal(TurnstileService.isPartiallyConfigured(), true);
    assert.deepEqual(TurnstileService.getPublicConfig(), {
      turnstileEnabled: false,
      turnstileSiteKey: null
    });

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'any-token', expectedAction: 'register' }),
      (err) => err?.statusCode === 503
    );

    delete process.env.TURNSTILE_SITE_KEY;
    process.env.TURNSTILE_SECRET_KEY = 'secret-only';
    assert.equal(TurnstileService.isPartiallyConfigured(), true);

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'any-token', expectedAction: 'register' }),
      (err) => err?.statusCode === 503
    );
  });

  it('rejects missing or whitespace-only token with 400 when enabled', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: '   ', expectedAction: 'login' }),
      (err) => err?.statusCode === 400 && err?.code === 'turnstile_missing'
    );
  });

  it('calls Cloudflare siteverify with form body + client IP and accepts matching action', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    let capturedUrl = null;
    let capturedOptions = null;
    TurnstileService._setFetchForTest(async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return new Response(
        JSON.stringify({ success: true, action: 'register', hostname: 'localhost' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const result = await TurnstileService.verifyToken({
      token: 'cf-token-abc',
      remoteIp: '203.0.113.10',
      expectedAction: 'register'
    });

    assert.equal(capturedUrl, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(capturedOptions.method, 'POST');
    const bodyParams = new URLSearchParams(capturedOptions.body);
    assert.equal(bodyParams.get('secret'), 'secret-key-live');
    assert.equal(bodyParams.get('response'), 'cf-token-abc');
    assert.equal(bodyParams.get('remoteip'), '203.0.113.10');
    assert.equal(result.success, true);
    assert.equal(result.bypassed, false);
    assert.equal(result.action, 'register');
  });

  it('rejects mismatched action and failed challenges with 403', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    TurnstileService._setFetchForTest(async () =>
      new Response(JSON.stringify({ success: true, action: 'login' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'token-1', expectedAction: 'register' }),
      (err) => err?.statusCode === 403 && err?.code === 'turnstile_action_mismatch'
    );

    TurnstileService._setFetchForTest(async () =>
      new Response(
        JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'token-1', expectedAction: 'register' }),
      (err) => err?.statusCode === 403 && err?.code === 'turnstile_failed'
    );
  });

  it('fails closed with 503 on upstream siteverify HTTP failure, malformed JSON, or timeout', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    TurnstileService._setFetchForTest(async () => new Response('Bad Gateway', { status: 502 }));
    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'token-1', expectedAction: 'login' }),
      (err) => err?.statusCode === 503 && err?.code === 'turnstile_unavailable'
    );

    TurnstileService._setFetchForTest(async () => {
      throw new DOMException('Aborted', 'AbortError');
    });
    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'token-1', expectedAction: 'login' }),
      (err) => err?.statusCode === 503 && err?.code === 'turnstile_unavailable'
    );
  });

  it('extracts client IP cleanly from cf-connecting-ip, x-forwarded-for, or req.ip', () => {
    assert.equal(
      TurnstileService.extractClientIp({
        headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '10.0.0.1' },
        ip: '127.0.0.1'
      }),
      '198.51.100.7'
    );
    assert.equal(
      TurnstileService.extractClientIp({
        headers: { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' },
        ip: '127.0.0.1'
      }),
      '198.51.100.9'
    );
    assert.equal(
      TurnstileService.extractClientIp({
        headers: {},
        ip: '::ffff:192.0.2.4'
      }),
      '192.0.2.4'
    );
  });
});

describe('Task 2.2: Turnstile /providers exposure, route guards, & non-interference', () => {
  const originalEnv = { ...process.env };
  const createdEmails = [];

  beforeEach(async () => {
    TurnstileService._setFetchForTest(null);
    EmailDeliveryService.clearCapturedEmails();
    await EmailVerificationService.clearAll();
    await GoogleOAuthService.clearAll();
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
    process.env.EMAIL_TRANSPORT = 'capture';
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    TurnstileService._setFetchForTest(null);
    EmailDeliveryService.clearCapturedEmails();
    await EmailVerificationService.clearAll();
    await GoogleOAuthService.clearAll();
    if (createdEmails.length > 0) {
      await cleanupTestData({ emails: createdEmails.splice(0, createdEmails.length) });
    }
  });

  it('GET /api/v1/auth/providers exposes turnstileEnabled and turnstileSiteKey safely', async () => {
    const offRes = await request(app).get('/api/v1/auth/providers');
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.turnstileEnabled, false);
    assert.equal(offRes.body.turnstileSiteKey, null);

    process.env.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
    process.env.TURNSTILE_SECRET_KEY = 'turnstile-super-secret-value';

    const onRes = await request(app).get('/api/v1/auth/providers');
    assert.equal(onRes.status, 200);
    assert.equal(onRes.body.turnstileEnabled, true);
    assert.equal(onRes.body.turnstileSiteKey, '1x00000000000000000000AA');
    assert.equal('turnstileSecretKey' in onRes.body, false);
    assert.equal(JSON.stringify(onRes.body).includes('turnstile-super-secret-value'), false);
  });

  it('guards register, resend-verification, forgot-password, and login across missing (400), failed/mismatched (403), and partial-config/outage (503)', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    const targets = [
      { path: '/api/v1/auth/register', action: 'register', body: { name: 'Bot', email: `bot${TEST_EMAIL_DOMAIN}`, password: 'Password123!' } },
      { path: '/api/v1/auth/resend-verification', action: 'resend_verification', body: { email: `bot${TEST_EMAIL_DOMAIN}` } },
      { path: '/api/v1/auth/forgot-password', action: 'forgot_password', body: { email: `bot${TEST_EMAIL_DOMAIN}` } },
      { path: '/api/v1/auth/login', action: 'login', body: { email: `bot${TEST_EMAIL_DOMAIN}`, password: 'Password123!' } }
    ];

    for (const target of targets) {
      const missingRes = await request(app).post(target.path).send(target.body);
      assert.equal(missingRes.status, 400, `${target.path} should reject missing token with 400`);
    }

    TurnstileService._setFetchForTest(async () =>
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    for (const target of targets) {
      const failRes = await request(app)
        .post(target.path)
        .send({ ...target.body, turnstileToken: 'bad-token' });
      assert.equal(failRes.status, 403, `${target.path} should reject invalid token with 403`);
    }

    TurnstileService._setFetchForTest(async () =>
      new Response(JSON.stringify({ success: true, action: 'wrong_action' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    for (const target of targets) {
      const mismatchRes = await request(app)
        .post(target.path)
        .send({ ...target.body, turnstileToken: 'mismatch-token' });
      assert.equal(mismatchRes.status, 403, `${target.path} should reject action mismatch with 403`);
    }

    TurnstileService._setFetchForTest(async () => new Response('Unavailable', { status: 503 }));
    const outageRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ ...targets[3].body, turnstileToken: 'token-during-outage' });
    assert.equal(outageRes.status, 503);

    delete process.env.TURNSTILE_SECRET_KEY;
    const partialRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...targets[0].body, turnstileToken: 'token-partial' });
    assert.equal(partialRes.status, 503);
    assert.equal(EmailDeliveryService.getCapturedEmails().length, 0);
  });

  it('forwards valid tokens with matching action into all 4 auth endpoints and leaves guest-session & Google OAuth ungated', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';
    process.env.GOOGLE_CLIENT_ID = 'google-client-id-test';
    process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret-test';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:5000/api/v1/auth/google/callback';

    TurnstileService._setFetchForTest(async (_url, options) => {
      const params = new URLSearchParams(options.body);
      const token = params.get('response') || '';
      const action = token.replace(/^valid-/, '');
      return new Response(JSON.stringify({ success: true, action }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const signupEmail = `turnstile_pass_${Date.now()}${TEST_EMAIL_DOMAIN}`;
    createdEmails.push(signupEmail);

    const registerRes = await request(app).post('/api/v1/auth/register').send({
      name: 'Turnstile User',
      email: signupEmail,
      password: 'Password123!',
      turnstileToken: 'valid-register'
    });
    assert.equal(registerRes.status, 202);
    assert.equal(EmailDeliveryService.getCapturedEmails({ to: signupEmail, type: 'verification' }).length, 1);

    const resendEmail = `turnstile_resend_${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const resendRes = await request(app).post('/api/v1/auth/resend-verification').send({
      email: resendEmail,
      turnstileToken: 'valid-resend_verification'
    });
    assert.equal(resendRes.status, 200);

    const forgotRes = await request(app).post('/api/v1/auth/forgot-password').send({
      email: signupEmail,
      turnstileToken: 'valid-forgot_password'
    });
    assert.equal(forgotRes.status, 200);

    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: signupEmail,
      password: 'WrongPassword123!',
      turnstileToken: 'valid-login'
    });
    // Middleware allowed through; AuthController rejected unverified/nonexistent user with 401
    assert.equal(loginRes.status, 401);

    // Non-interference: guest-session and Google OAuth do not require Turnstile
    const guestRes = await request(app).post('/api/v1/auth/guest-session').send({});
    assert.equal(guestRes.status, 200);
    assert.ok(guestRes.body.token);

    const googleRes = await request(app).get('/api/v1/auth/google');
    assert.equal(googleRes.status, 302);
  });
});

describe('Review Fixes: Production Action Strictness, Malformed JSON/Timeout Signal, Fallbacks & Test Env Isolation', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    TurnstileService._setFetchForTest(null);
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    TurnstileService._setFetchForTest(null);
  });

  it('rejects omitted action with 403 for real keys while permitting omitted action for Cloudflare dummy secret', async () => {
    process.env.TURNSTILE_SITE_KEY = '0x4AAAAAARealSiteKey';
    process.env.TURNSTILE_SECRET_KEY = '0x4AAAAAARealSecretKey';

    TurnstileService._setFetchForTest(async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'real-tok', expectedAction: 'register' }),
      (err) => err?.statusCode === 403 && err?.code === 'turnstile_action_mismatch'
    );

    process.env.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';

    const dummyRes = await TurnstileService.verifyToken({
      token: 'dummy-tok',
      expectedAction: 'register'
    });
    assert.equal(dummyRes.success, true);
    assert.equal(dummyRes.bypassed, false);
  });

  it('fails closed with 503 on HTTP 200 malformed JSON and wires AbortSignal to fetch', async () => {
    process.env.TURNSTILE_SITE_KEY = 'site-key-live';
    process.env.TURNSTILE_SECRET_KEY = 'secret-key-live';

    let seenSignal = null;
    TurnstileService._setFetchForTest(async (_url, options) => {
      seenSignal = options?.signal;
      return new Response('<html>not-json</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    });

    await assert.rejects(
      () => TurnstileService.verifyToken({ token: 'tok-json', expectedAction: 'login' }),
      (err) => err?.statusCode === 503 && err?.code === 'turnstile_unavailable'
    );
    assert.ok(seenSignal instanceof AbortSignal);
  });

  it('accepts cf-turnstile-response fallback and rejects array/non-string bodies with 400', async () => {
    process.env.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';

    TurnstileService._setFetchForTest(async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const arrayBodyRes = await request(app).post('/api/v1/auth/login').send(['not-an-object']);
    assert.equal(arrayBodyRes.status, 400);
    assert.equal(arrayBodyRes.body.code, 'turnstile_missing');

    const nonStringTokenRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.com', password: 'Password123!', turnstileToken: 12345 });
    assert.equal(nonStringTokenRes.status, 400);
    assert.equal(nonStringTokenRes.body.code, 'turnstile_missing');

    const fallbackRes = await request(app).post('/api/v1/auth/forgot-password').send({
      email: 'nobody@polaris-test.local',
      'cf-turnstile-response': 'cf-fallback-tok'
    });
    assert.equal(fallbackRes.status, 200);
  });

  it('clears TURNSTILE env keys in backend package.json test scripts so local .env dummy keys do not break legacy suites', () => {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.match(pkg.scripts.test, /TURNSTILE_SITE_KEY=/);
    assert.match(pkg.scripts.test, /TURNSTILE_SECRET_KEY=/);
    assert.match(pkg.scripts['test:coverage'], /TURNSTILE_SITE_KEY=/);
    assert.match(pkg.scripts['test:coverage'], /TURNSTILE_SECRET_KEY=/);
  });
});
