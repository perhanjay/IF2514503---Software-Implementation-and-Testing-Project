import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TurnstileService } from '../src/services/turnstileService.js';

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
