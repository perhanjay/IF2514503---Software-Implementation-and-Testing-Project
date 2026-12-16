import assert from 'node:assert/strict'
import { it } from 'node:test'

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

function observeStreams(t, redis) {
  const stream = redis.stream
  const connectorStream = redis.connector.stream
  t.after(() => {
    redis.stream = stream
    redis.connector.stream = connectorStream
  })

  const streamUnref = t.mock.fn()
  const connectorUnref = t.mock.fn()
  redis.stream = { unref: streamUnref }
  redis.connector.stream = { unref: connectorUnref }
  return [streamUnref, connectorUnref]
}

it('defaults to local Redis and leaves the connection lazy', async (t) => {
  setEnvironment(t, { REDIS_HOST: undefined, REDIS_PORT: 'invalid' })
  const { default: client, redis } = await import('../src/config/redis.js')
  assert.equal(client, redis)
  assert.equal(redis.options.host, 'localhost')
  assert.equal(redis.options.port, 6379)
  assert.equal(redis.options.maxRetriesPerRequest, null)
  assert.equal(redis.options.lazyConnect, true)
  assert.equal(redis.status, 'wait')
})

it('logs Redis errors outside test mode and absorbs them in test mode', async (t) => {
  const { redis } = await import('../src/config/redis.js')
  setEnvironment(t, { NODE_ENV: 'development' })
  const warn = t.mock.method(console, 'warn', () => {})

  redis.emit('error', new Error('connection unavailable'))
  process.env.NODE_ENV = 'test'
  redis.emit('error', new Error('test connection unavailable'))

  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
    ['[Redis Warning]', 'connection unavailable'],
  ])
})

it('unrefs both Redis streams when test mode is detected and retains them in server mode', async (t) => {
  const { redis } = await import('../src/config/redis.js')
  setEnvironment(t, { NODE_ENV: 'development' })
  const originalExecArgv = process.execArgv
  const originalArgv = process.argv
  t.after(() => {
    process.execArgv = originalExecArgv
    process.argv = originalArgv
  })

  const [streamUnref, connectorUnref] = observeStreams(t, redis)

  const runtimes = [
    { mode: 'test', flags: [], args: ['server.js'], shouldUnref: true },
    { mode: 'development', flags: ['--test'], args: ['server.js'], shouldUnref: true },
    { mode: 'development', flags: [], args: ['tests/redis.test.mjs'], shouldUnref: true },
    { mode: 'development', flags: [], args: ['server.js', '--test'], shouldUnref: true },
    { mode: 'development', flags: [], args: ['server.js'], shouldUnref: false },
    { mode: 'production', flags: ['--test'], args: ['tests/redis.test.js'], shouldUnref: false },
  ]
  for (const { mode, flags, args, shouldUnref } of runtimes) {
    process.env.NODE_ENV = mode
    process.execArgv = flags
    process.argv = [process.execPath, ...args]
    streamUnref.mock.resetCalls()
    connectorUnref.mock.resetCalls()

    redis.emit('ready')

    const runtime = `${mode} with ${[...flags, ...args].join(' ')}`
    assert.equal(streamUnref.mock.callCount(), Number(shouldUnref), `Redis stream in ${runtime}`)
    assert.equal(connectorUnref.mock.callCount(), Number(shouldUnref), `Connector stream in ${runtime}`)
  }
})

it('returns false on lazy connection failure and reports readiness after a successful retry', async (t) => {
  const { redis, isRedisReady } = await import('../src/config/redis.js')
  setEnvironment(t, { NODE_ENV: 'test' })
  const originalStatus = redis.status
  t.after(() => { redis.status = originalStatus })
  const connect = t.mock.method(redis, 'connect', async () => {
    throw new Error('connection closed')
  })

  assert.equal(await isRedisReady(), false)
  assert.equal(connect.mock.callCount(), 1)

  const [streamUnref, connectorUnref] = observeStreams(t, redis)
  connect.mock.mockImplementation(async () => {
    redis.status = 'ready'
  })

  assert.equal(await isRedisReady(), true)
  assert.equal(streamUnref.mock.callCount(), 1)
  assert.equal(connectorUnref.mock.callCount(), 1)
  assert.equal(await isRedisReady(), true)
  assert.equal(connect.mock.callCount(), 2)

  redis.status = 'wait'
  process.env.NODE_ENV = 'production'
  assert.equal(await isRedisReady(), true)
  assert.equal(connect.mock.callCount(), 3)
  assert.equal(streamUnref.mock.callCount(), 1)
  assert.equal(connectorUnref.mock.callCount(), 1)
})
