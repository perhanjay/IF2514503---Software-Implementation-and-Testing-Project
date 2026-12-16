import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3'
import multer from 'multer'
import request from 'supertest'
import app, { globalErrorHandler } from '../src/app.js'
import prisma from '../src/config/prisma.js'
import redis from '../src/config/redis.js'
import { BUCKET_NAME, s3Client } from '../src/config/s3.js'

function useEnvironment(t, mode) {
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = mode
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  })
}

function mockHealthChecks(t, {
  redisStatus = 'ready',
  query = async () => [{ '?column?': 1 }],
  ping = async () => 'PONG',
  storage = async (command) => {
    assert.ok(command instanceof HeadBucketCommand)
    assert.equal(command.input.Bucket, BUCKET_NAME)
    return {}
  },
} = {}) {
  const originalQuery = prisma.$queryRaw
  const originalRedisStatus = redis.status
  const database = t.mock.fn(query)
  prisma.$queryRaw = database
  redis.status = redisStatus
  t.after(() => {
    prisma.$queryRaw = originalQuery
    redis.status = originalRedisStatus
  })
  const connect = t.mock.method(redis, 'connect', async () => { redis.status = 'ready' })
  const pingMock = t.mock.method(redis, 'ping', ping)
  const send = t.mock.method(s3Client, 'send', storage)
  const log = t.mock.method(console, 'error', () => {})
  return { database, connect, ping: pingMock, send, log }
}

describe('backend health endpoint', () => {
  it('connects to a lazy Redis client and reports each healthy dependency', async (t) => {
    useEnvironment(t, 'test')
    const health = mockHealthChecks(t, { redisStatus: 'wait' })
    const { body } = await request(app).get('/api/health').expect(200)
    assert.equal(body.status, 'healthy')
    assert.equal(body.services.database, 'CONNECTED')
    assert.equal(body.services.redis, 'CONNECTED')
    assert.equal(body.services.storage, 'CONNECTED')
    assert.ok(body.services.uptime >= 0)
    assert.ok(Number.isFinite(Date.parse(body.services.timestamp)))
    assert.equal(health.database.mock.callCount(), 1)
    assert.equal(health.connect.mock.callCount(), 1)
    assert.equal(health.ping.mock.callCount(), 1)
    assert.equal(health.send.mock.callCount(), 1)
    assert.equal(health.log.mock.callCount(), 0)
  })

  it('reports Redis as disconnected when ping returns a non-PONG reply', async (t) => {
    useEnvironment(t, 'test')
    const health = mockHealthChecks(t, { ping: async () => 'BUSY' })
    const { body } = await request(app).get('/api/health').expect(503)
    assert.equal(body.status, 'degraded')
    assert.equal(body.services.redis, 'DISCONNECTED')
    assert.equal(body.services.database, 'CONNECTED')
    assert.equal(body.services.storage, 'CONNECTED')
    assert.equal(health.connect.mock.callCount(), 0)
    assert.equal(health.ping.mock.callCount(), 1)
  })

  it('shows individual dependency errors in development', async (t) => {
    useEnvironment(t, 'development')
    const fail = (message) => async () => { throw new Error(message) }
    const health = mockHealthChecks(t, {
      query: fail('database offline'),
      ping: fail('Redis offline'),
      storage: async (command) => {
        if (command instanceof HeadBucketCommand) {
          throw Object.assign(new Error('bucket missing'), { name: 'NotFound' })
        }
        assert.ok(command instanceof CreateBucketCommand)
        throw new Error('storage bootstrap failed')
      },
    })
    const { body } = await request(app).get('/api/health').expect(503)
    assert.equal(body.status, 'degraded')
    assert.equal(body.services.database, 'ERROR: database offline')
    assert.equal(body.services.redis, 'ERROR: Redis offline')
    assert.equal(body.services.storage, 'ERROR: storage bootstrap failed')
    assert.equal(health.log.mock.callCount(), 3)
  })

  it('marks storage unready when bucket creation fails and returns a sanitized production status', async (t) => {
    useEnvironment(t, 'production')
    const health = mockHealthChecks(t, {
      storage: async (command) => {
        assert.equal(command.input.Bucket, BUCKET_NAME)
        if (command instanceof HeadBucketCommand) {
          throw Object.assign(new Error('bucket missing'), { $metadata: { httpStatusCode: 404 } })
        }
        assert.ok(command instanceof CreateBucketCommand)
        throw new Error('internal storage location')
      },
    })
    const { body } = await request(app).get('/api/health').expect(503)
    assert.equal(body.status, 'degraded')
    assert.equal(body.services.database, 'CONNECTED')
    assert.equal(body.services.redis, 'CONNECTED')
    assert.equal(body.services.storage, 'DISCONNECTED')
    assert.doesNotMatch(JSON.stringify(body), /internal storage location/)
    assert.equal(health.send.mock.callCount(), 2)
  })
})

function recordError(error) {
  const response = {
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
  globalErrorHandler(error, {}, response, () => assert.fail('error handler forwarded the error'))
  return response
}

describe('backend global error responses', () => {
  it('normalizes both upload-count errors and retains other Multer client errors', () => {
    const countMessage = 'Maksimal 50 berkas audio per sesi'
    for (const code of ['LIMIT_UNEXPECTED_FILE', 'LIMIT_FILE_COUNT']) {
      const res = recordError(new multer.MulterError(code))
      assert.equal(res.statusCode, 400)
      assert.deepEqual(res.body, { error: countMessage })
    }
    const fileSize = new multer.MulterError('LIMIT_FILE_SIZE')
    const res = recordError(fileSize)
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { error: fileSize.message })
    const missingMessage = recordError(new multer.MulterError('UNKNOWN_MULTIPART_ERROR'))
    assert.equal(missingMessage.statusCode, 400)
    assert.deepEqual(missingMessage.body, { error: 'Gagal memproses unggahan berkas' })
  })

  it('accepts numeric middleware status and supplies a generic response for a missing error message', (t) => {
    useEnvironment(t, 'test')
    const log = t.mock.method(console, 'error', () => {})
    const invalid = recordError(Object.assign(new Error('invalid request body'), { status: 422 }))
    assert.equal(invalid.statusCode, 422)
    assert.deepEqual(invalid.body, { error: 'invalid request body' })
    const fallback = recordError({})
    assert.equal(fallback.statusCode, 500)
    assert.deepEqual(fallback.body, { error: 'Terjadi kesalahan pada server' })
    assert.equal(log.mock.callCount(), 1)
  })
})
