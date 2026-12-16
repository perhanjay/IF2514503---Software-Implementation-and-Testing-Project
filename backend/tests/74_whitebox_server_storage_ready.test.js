import assert from 'node:assert/strict'
import http from 'node:http'
import { it } from 'node:test'
import { HeadBucketCommand } from '@aws-sdk/client-s3'
import dotenv from 'dotenv'
import { BUCKET_NAME, s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'

it('starts production cleanup after confirming the configured storage bucket is ready', async (t) => {
  const settings = {
    NODE_ENV: 'production',
    PORT: '43121',
    JWT_SECRET: 'storage-ready-test-fixture',
  }
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }

  t.mock.method(dotenv, 'config', () => ({ parsed: {} }))
  const listen = t.mock.method(http.Server.prototype, 'listen', function () { return this })
  t.mock.method(console, 'log', () => {})
  const warn = t.mock.method(console, 'warn', () => {})
  const cleanup = t.mock.method(SessionService, 'cleanupAbandonedUploads', async () => {})
  const recover = t.mock.method(SessionService, 'recoverInterruptedStudioJobs', async () => {})
  let confirmBucket
  const bucketReady = new Promise((resolve) => { confirmBucket = resolve })
  const storage = t.mock.method(s3Client, 'send', () => bucketReady)

  const { server } = await import('../src/server.js')
  assert.equal(listen.mock.callCount(), 1)
  const { arguments: [port, onListening], this: listener } = listen.mock.calls[0]
  assert.equal(port, settings.PORT)
  assert.equal(listener, server)

  const unref = t.mock.fn()
  const schedule = t.mock.method(globalThis, 'setInterval', () => ({ unref }))
  const startup = onListening()
  assert.equal(cleanup.mock.callCount(), 0)
  assert.equal(recover.mock.callCount(), 1)
  assert.equal(schedule.mock.callCount(), 1)

  confirmBucket({})
  await startup

  assert.equal(storage.mock.callCount(), 1)
  const [command] = storage.mock.calls[0].arguments
  assert.ok(command instanceof HeadBucketCommand)
  assert.deepEqual(command.input, { Bucket: BUCKET_NAME })
  assert.deepEqual(cleanup.mock.calls.map(({ arguments: args }) => args), [[{ maxAgeHours: 24 }]])
  assert.equal(schedule.mock.callCount(), 2)
  const [runCleanup, delay] = schedule.mock.calls[1].arguments
  assert.equal(delay, 6 * 60 * 60 * 1000)
  assert.equal(unref.mock.callCount(), 2)
  assert.equal(recover.mock.callCount(), 1)
  const [runRecovery, recoveryDelay] = schedule.mock.calls[0].arguments
  assert.equal(recoveryDelay, 5_000)

  runCleanup()
  assert.equal(cleanup.mock.callCount(), 2)
  await runRecovery()
  assert.equal(recover.mock.callCount(), 2)
  assert.deepEqual(cleanup.mock.calls[1].arguments, [{ maxAgeHours: 24 }])
  assert.equal(warn.mock.callCount(), 0)
})
