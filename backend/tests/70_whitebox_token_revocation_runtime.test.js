import assert from 'node:assert/strict'
import { it } from 'node:test'
import redis from '../src/config/redis.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'

const testRuntimes = [
  { label: 'NODE_ENV=test', nodeEnv: 'test', execArgv: [], scriptArgs: ['server.js'] },
  { label: 'the Node --test flag', nodeEnv: 'development', execArgv: ['--test'], scriptArgs: ['server.js'] },
  { label: 'a test script path', nodeEnv: 'development', execArgv: [], scriptArgs: ['tests/runtime.test.mjs'] },
  { label: 'the --test script argument', nodeEnv: 'development', execArgv: [], scriptArgs: ['server.js', '--test'] },
]

for (const { label, nodeEnv, execArgv, scriptArgs } of testRuntimes) {
  it(`isolates token revocations from Redis when test mode comes from ${label}`, async (t) => {
    const previousMode = process.env.NODE_ENV
    const previousExecArgv = process.execArgv
    const previousArgv = process.argv
    const previousStatus = redis.status
    t.after(() => {
      if (previousMode === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousMode
      process.execArgv = previousExecArgv
      process.argv = previousArgv
      redis.status = previousStatus
    })

    process.env.NODE_ENV = nodeEnv
    process.execArgv = execArgv
    process.argv = [process.execPath, ...scriptArgs]
    redis.status = 'ready'
    const redisCommands = ['set', 'get', 'keys', 'del'].map((method) => ({
      method,
      spy: t.mock.method(redis, method, async () => undefined),
    }))

    const userId = 'runtime-user'
    const changedAt = await TokenRevocationService.revokeUserTokens(userId)
    assert.ok(Number.isSafeInteger(changedAt))
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, null, changedAt - 1), true)
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, null, changedAt), false)

    await TokenRevocationService.clearAll()
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, null, changedAt - 1), false)
    for (const { method, spy } of redisCommands) {
      assert.equal(spy.mock.callCount(), 0, `Redis ${method} calls`)
    }
  })
}
