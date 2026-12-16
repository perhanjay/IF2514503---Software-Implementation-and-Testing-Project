import assert from 'node:assert/strict'
import http from 'node:http'
import { it } from 'node:test'
import dotenv from 'dotenv'

it('keeps standalone HTTP startup disabled when the Node test runner flag is present outside test mode', async (t) => {
  const previousMode = process.env.NODE_ENV
  const previousFlags = process.execArgv
  process.env.NODE_ENV = 'development'
  process.execArgv = ['--test']
  t.after(() => {
    process.execArgv = previousFlags
    if (previousMode === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousMode
  })
  t.mock.method(dotenv, 'config', () => ({ parsed: {} }))
  const listen = t.mock.method(http.Server.prototype, 'listen', function () { return this })

  const { server } = await import('../src/server.js')
  assert.equal(server.listening, false)
  assert.equal(listen.mock.callCount(), 0)
})
