import assert from 'node:assert/strict'
import { it } from 'node:test'
import redis from '../src/config/redis.js'
import { LoginRateLimiter } from '../src/services/loginRateLimiter.js'

const email = 'runtime@example.test'
const clientIp = '192.0.2.25'

function configureRuntime(t, { nodeEnv, execArgv = [], scriptArgs = ['server.js'] }) {
  const originalEnv = process.env.NODE_ENV
  const originalExecArgv = process.execArgv
  const originalArgv = process.argv
  const originalRedisStatus = redis.status
  t.after(() => {
    if (originalEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = originalEnv
    process.execArgv = originalExecArgv
    process.argv = originalArgv
    redis.status = originalRedisStatus
  })

  process.env.NODE_ENV = nodeEnv
  process.execArgv = execArgv
  process.argv = [process.execPath, ...scriptArgs]
  redis.status = 'ready'
}

for (const runtime of [
  { label: 'NODE_ENV=test', nodeEnv: 'test' },
  { label: 'the Node test flag', nodeEnv: 'development', execArgv: ['--test'] },
  { label: 'a test script path', nodeEnv: 'development', scriptArgs: ['/tests/login.test.mjs'] },
  { label: 'the test flag in script arguments', nodeEnv: 'development', scriptArgs: ['runner.js', '--test'] },
]) {
  it(`keeps login attempts local under ${runtime.label} even when Redis is ready`, async (t) => {
    configureRuntime(t, runtime)
    const redisCommands = ['get', 'keys', 'incr', 'expire', 'ttl', 'set', 'del'].map((command) =>
      t.mock.method(redis, command, async () => { throw new Error(`Unexpected Redis command ${command}`) }),
    )

    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        assert.deepEqual(await LoginRateLimiter.recordFailedAttempt(email, clientIp), {
          count: attempt,
          isLocked: attempt === 5,
        })
      }
      assert.equal(await LoginRateLimiter.isLocked(email, clientIp), true)
      await LoginRateLimiter.resetAttempts(email, clientIp)
      assert.equal(await LoginRateLimiter.isLocked(email, clientIp), false)
    } finally {
      await LoginRateLimiter.clearAll()
    }

    for (const command of redisCommands) {
      assert.equal(command.mock.callCount(), 0, `${command.name} should remain unused in test mode`)
    }
  })
}

for (const runtime of [
  { label: 'an ordinary development process', nodeEnv: 'development' },
  { label: 'production with test flags', nodeEnv: 'production', execArgv: ['--test'], scriptArgs: ['login.test.js'] },
]) {
  it(`recognizes a Redis login lock in ${runtime.label}`, async (t) => {
    configureRuntime(t, runtime)
    const get = t.mock.method(redis, 'get', async () => '1')

    assert.equal(await LoginRateLimiter.isLocked(email, clientIp), true)
    assert.deepEqual(get.mock.calls.map(({ arguments: args }) => args), [[`login:lock:${email}|${clientIp}`]])
  })
}
