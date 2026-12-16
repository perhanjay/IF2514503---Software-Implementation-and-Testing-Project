import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import dotenv from 'dotenv'
import { TurnstileService } from '../src/services/turnstileService.js'

function setEnvironment(t, updates) {
  for (const [name, value] of Object.entries(updates)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

describe('Midtrans configuration with credentials unset', () => {
  it('configures both SDK clients for the demo sandbox and requires a real server key in production', async (t) => {
    setEnvironment(t, {
      NODE_ENV: 'test',
      MIDTRANS_SERVER_KEY: undefined,
      MIDTRANS_CLIENT_KEY: undefined,
      MIDTRANS_IS_PRODUCTION: undefined,
    })
    t.mock.method(dotenv, 'config', () => ({ parsed: {} }))

    const {
      snap, coreApi, getMidtransServerKey,
      MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY, MIDTRANS_DEMO_PLACEHOLDER_CLIENT_KEY,
    } = await import('../src/config/midtrans.js')

    for (const client of [snap, coreApi]) {
      assert.deepEqual(client.apiConfig.get(), {
        isProduction: false,
        serverKey: MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY,
        clientKey: MIDTRANS_DEMO_PLACEHOLDER_CLIENT_KEY,
      })
    }
    assert.equal(snap.apiConfig.getSnapApiBaseUrl(), 'https://app.sandbox.midtrans.com/snap/v1')
    assert.equal(coreApi.apiConfig.getCoreApiBaseUrl(), 'https://api.sandbox.midtrans.com')
    assert.equal(getMidtransServerKey(), MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY)

    process.env.NODE_ENV = 'production'
    assert.throws(getMidtransServerKey, { statusCode: 503, code: 'midtrans_misconfigured' })
    process.env.MIDTRANS_SERVER_KEY = MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY
    assert.throws(getMidtransServerKey, { statusCode: 503, code: 'midtrans_misconfigured' })
    process.env.MIDTRANS_SERVER_KEY = '  server-test-fixture  '
    assert.equal(getMidtransServerKey(), 'server-test-fixture')
  })
})

describe('Turnstile request metadata and provider response defaults', () => {
  it('uses the first value of a repeated IP header and normalizes a mapped IPv4 address', () => {
    const request = {
      headers: {
        'cf-connecting-ip': [' ::ffff:192.0.2.10 ', '192.0.2.11'],
        'x-forwarded-for': ['198.51.100.12, 198.51.100.13'],
      },
      ip: '192.0.2.14',
    }
    assert.equal(TurnstileService.extractClientIp(request), '192.0.2.10')
    request.headers['cf-connecting-ip'] = []
    assert.equal(TurnstileService.extractClientIp(request), '198.51.100.12')
  })

  it('uses the socket address without header metadata and omits IP when it is unavailable', () => {
    assert.equal(TurnstileService.extractClientIp(undefined), '')
    assert.equal(TurnstileService.extractClientIp({}), '')
    assert.equal(TurnstileService.extractClientIp({
      socket: { remoteAddress: '::ffff:192.0.2.15' },
    }), '192.0.2.15')
    assert.equal(TurnstileService.extractClientIp({
      headers: { 'cf-connecting-ip': 42, 'x-forwarded-for': {} },
      ip: '192.0.2.16',
    }), '192.0.2.16')
  })

  it('uses the standard fetch path and forwards a normalized IP to Siteverify', async (t) => {
    setEnvironment(t, { TURNSTILE_SITE_KEY: 'site-test-fixture', TURNSTILE_SECRET_KEY: 'secret-test-fixture' })
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
      success: true, action: 'login', hostname: 'studio.example.test',
    }))
    const remoteIp = TurnstileService.extractClientIp({
      socket: { remoteAddress: '::ffff:192.0.2.17' },
    })
    const res = await TurnstileService.verifyToken({ token: ' fixture-token ', remoteIp, expectedAction: 'login' })
    assert.deepEqual(res, { success: true, bypassed: false, action: 'login', hostname: 'studio.example.test' })
    assert.equal(fetch.mock.callCount(), 1)
    const [url, options] = fetch.mock.calls[0].arguments
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(options.method, 'POST')
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded')
    assert.ok(options.signal instanceof AbortSignal)
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
      secret: 'secret-test-fixture', response: 'fixture-token', remoteip: '192.0.2.17',
    })
  })

  it('omits non-string client IP metadata from Siteverify without rejecting a valid token', async (t) => {
    setEnvironment(t, { TURNSTILE_SITE_KEY: 'site-test-fixture', TURNSTILE_SECRET_KEY: 'secret-test-fixture' })
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true, action: 'login' }))

    const result = await TurnstileService.verifyToken({ token: 'fixture-token', remoteIp: 42, expectedAction: 'login' })

    assert.deepEqual(result, { success: true, bypassed: false, action: 'login', hostname: null })
    assert.equal(fetch.mock.callCount(), 1)
    const [, { body }] = fetch.mock.calls[0].arguments
    assert.deepEqual(Object.fromEntries(new URLSearchParams(body)), {
      secret: 'secret-test-fixture', response: 'fixture-token',
    })
  })

  it('reports rejected challenges with an empty error list when the provider omits structured codes', async (t) => {
    setEnvironment(t, { TURNSTILE_SITE_KEY: 'site-test-fixture', TURNSTILE_SECRET_KEY: 'secret-test-fixture' })
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(null))
    for (const payload of [null, { success: false, 'error-codes': 'not-an-array' }]) {
      fetch.mock.mockImplementation(async () => Response.json(payload))
      await assert.rejects(
        TurnstileService.verifyToken({ token: 'fixture-token', expectedAction: 'login' }),
        { statusCode: 403, code: 'turnstile_failed', errorCodes: [] },
      )
    }
    assert.equal(fetch.mock.callCount(), 2)
    for (const { arguments: [, options] } of fetch.mock.calls) {
      assert.equal(new URLSearchParams(options.body).has('remoteip'), false)
    }
  })
})
