import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3'
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js'

function applyEnvironment(updates) {
  const original = {}
  for (const [name, value] of Object.entries(updates)) {
    original[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  return () => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function setEnvironment(t, updates) {
  t.after(applyEnvironment(updates))
}

describe('Storage configuration for session and workbench objects', () => {
  let storage

  before(async () => {
    const restore = applyEnvironment({
      S3_REGION: undefined,
      S3_ENDPOINT: undefined,
      S3_PUBLIC_ENDPOINT: undefined,
      S3_ACCESS_KEY_ID: undefined,
      S3_SECRET_ACCESS_KEY: undefined,
      S3_BUCKET_NAME: undefined,
    })
    try {
      storage = await import('../src/config/s3.js')
    } finally {
      restore()
    }
  })

  after(() => {
    storage?.s3Client.destroy()
    storage?.s3PublicClient.destroy()
  })

  it('uses the local MinIO endpoint for both object access and browser signing by default', async () => {
    assert.equal(storage.BUCKET_NAME, 'polaris-audio-stems')
    for (const client of [storage.s3Client, storage.s3PublicClient]) {
      assert.equal(await client.config.region(), 'us-east-1')
      const { protocol, hostname, port } = await client.config.endpoint()
      assert.equal(`${protocol}//${hostname}:${port}`, 'http://localhost:9000')
      assert.equal(client.config.forcePathStyle, true)
      const credentials = await client.config.credentials()
      assert.equal(credentials.accessKeyId, 'minioadmin')
      assert.equal(credentials.secretAccessKey, 'minioadmin')
    }
  })

  for (const [label, failure] of [
    ['NotFound name', Object.assign(new Error('missing bucket'), { name: 'NotFound' })],
    ['HTTP 404 metadata', Object.assign(new Error('missing bucket'), { $metadata: { httpStatusCode: 404 } })],
  ]) {
    it(`creates the bucket when HeadBucket returns ${label} and reuses it afterward`, async (t) => {
      let exists = false
      const send = t.mock.method(storage.s3Client, 'send', async (command) => {
        assert.equal(command.input.Bucket, storage.BUCKET_NAME)
        if (command instanceof HeadBucketCommand && !exists) throw failure
        if (command instanceof CreateBucketCommand) {
          assert.equal(exists, false)
          exists = true
        }
        return {}
      })
      t.mock.method(console, 'log', () => {})

      await storage.ensureBucketExists()
      await storage.ensureBucketExists()
      assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => command.constructor), [
        HeadBucketCommand, CreateBucketCommand, HeadBucketCommand,
      ])
    })
  }

  it('preserves buckets when probing fails with access denied instead of treating them as missing', async (t) => {
    const denied = Object.assign(new Error('bucket access denied'), {
      name: 'AccessDenied', $metadata: { httpStatusCode: 403 },
    })
    const send = t.mock.method(storage.s3Client, 'send', async (command) => {
      assert.ok(command instanceof HeadBucketCommand)
      throw denied
    })
    const warn = t.mock.method(console, 'warn', () => {})

    await storage.ensureBucketExists()
    assert.equal(send.mock.callCount(), 1)
    assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
      ['[Storage] HeadBucket warning:', 'bucket access denied'],
    ])
  })
})

describe('Email delivery transport and provider fallback', () => {
  it('captures messages by default in tests, keeps the latest 200 and uses fallback names and URLs', async (t) => {
    setEnvironment(t, {
      NODE_ENV: 'test', EMAIL_TRANSPORT: undefined, RESEND_API_KEY: undefined,
      APP_BASE_URL: undefined, CLIENT_URL: undefined,
    })
    t.after(() => EmailDeliveryService.clearCapturedEmails())
    assert.equal(EmailDeliveryService.isCaptureEnabled(), true)
    assert.equal(EmailDeliveryService.getLastCapturedEmail(), null)

    const first = await EmailDeliveryService.sendVerificationEmail({ to: 'first@example.test', token: 'first' })
    assert.equal(first.name, '')
    assert.match(first.html, /Halo Audio Engineer/)
    assert.equal(first.url, 'http://localhost:5173/verify-email?token=first')
    for (let index = 0; index < 200; index++) {
      await EmailDeliveryService.sendPasswordResetEmail({ to: ' reset@Example.test ', token: `reset-${index}` })
    }
    assert.equal(EmailDeliveryService.getCapturedEmails().length, 200)
    assert.deepEqual(EmailDeliveryService.getCapturedEmails({ to: 'first@example.test' }), [])
    const latest = EmailDeliveryService.getLastCapturedEmail({ to: 'RESET@example.test', type: 'reset' })
    assert.equal(latest.token, 'reset-199')
    assert.match(latest.text, /Halo Audio Engineer/)
    assert.equal(latest.url, 'http://localhost:5173/login?resetToken=reset-199')
  })

  it('uses the development console fallback when the provider is explicitly selected without credentials', async (t) => {
    setEnvironment(t, {
      NODE_ENV: 'development', EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: undefined,
      APP_BASE_URL: undefined, CLIENT_URL: 'https://frontend.example.test///',
    })
    const warn = t.mock.method(console, 'warn', () => {})
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected provider request'))

    const result = await EmailDeliveryService.sendPasswordResetEmail({ to: ' Mix@Example.test ', token: 'fixture+/' })
    assert.match(result.id, /^dev-console-/)
    assert.equal(result.name, '')
    assert.equal(result.to, 'mix@example.test')
    assert.equal(result.url, 'https://frontend.example.test/login?resetToken=fixture%2B%2F')
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(warn.mock.callCount(), 1)
  })

  it('uses real provider request formatting with a default sender, and supports key rotation', async (t) => {
    setEnvironment(t, {
      NODE_ENV: 'production', EMAIL_TRANSPORT: undefined, RESEND_API_KEY: 'fixture-key-one',
      RESEND_FROM_EMAIL: undefined, APP_BASE_URL: 'https://frontend.example.test/',
    })
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(new URL(url).pathname, '/emails')
      const { to, from, html } = JSON.parse(options.body)
      assert.deepEqual(to, ['mix@example.test'])
      assert.equal(from, 'Polaris Audio <onboarding@resend.dev>')
      assert.match(html, /Mix &amp; &lt;Master&gt;/)
      const currentKey = options.headers.get('Authorization')
      if (currentKey === 'Bearer fixture-key-one') return Response.json({})
      assert.equal(currentKey, 'Bearer fixture-key-two')
      return Response.json({ id: 'rotated-provider-id' })
    })
    const send = () => EmailDeliveryService.sendVerificationEmail({
      to: ' mix@EXAMPLE.test ', name: 'Mix & <Master>', token: 'fixture',
    })

    assert.equal((await send()).id, 'resend-sent')
    assert.equal((await send()).id, 'resend-sent')
    process.env.RESEND_API_KEY = 'fixture-key-two'
    assert.equal((await send()).id, 'rotated-provider-id')
    assert.equal(fetch.mock.callCount(), 3)
  })

  it('surfaces a generic delivery error when the provider supplies no detailed message', async (t) => {
    setEnvironment(t, { NODE_ENV: 'test', EMAIL_TRANSPORT: 'resend' })
    EmailDeliveryService._setResendClientForTest({ emails: { send: async () => ({ error: {} }) } })
    t.after(() => EmailDeliveryService._setResendClientForTest(null))

    await assert.rejects(EmailDeliveryService.sendVerificationEmail({
      to: 'mix@example.test', name: 'Mix', token: 'fixture',
    }), { message: 'Gagal mengirim email melalui Resend' })
  })
})
