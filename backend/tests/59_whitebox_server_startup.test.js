import assert from 'node:assert/strict'
import http from 'node:http'
import { describe, it } from 'node:test'
import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3'
import dotenv from 'dotenv'
import jwt from 'jsonwebtoken'
import prisma from '../src/config/prisma.js'
import { s3Client } from '../src/config/s3.js'
import { SessionService } from '../src/services/sessionService.js'
import TokenRevocationService from '../src/services/tokenRevocationService.js'

function configureRuntime(t, { mode = 'development', argv = [] } = {}) {
  const originalEnv = Object.fromEntries(['NODE_ENV', 'PORT', 'JWT_SECRET'].map((key) => [key, process.env[key]]))
  const originalExecArgv = process.execArgv
  const originalArgv = process.argv
  process.env.NODE_ENV = mode
  delete process.env.PORT
  process.env.JWT_SECRET = 'socket-startup-test-fixture'
  process.execArgv = []
  process.argv = [process.execPath, ...argv]
  t.mock.method(dotenv, 'config', () => ({ parsed: {} }))
  t.after(() => {
    process.execArgv = originalExecArgv
    process.argv = originalArgv
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function observeListen(t) {
  return t.mock.method(http.Server.prototype, 'listen', function () { return this })
}

describe('backend server startup and Socket.IO handshake boundaries', () => {
  it('uses the default port and keeps abandoned-upload cleanup scheduled when storage initialization fails', async (t) => {
    configureRuntime(t, { argv: ['server.js'] })
    const listen = observeListen(t)
    const { server } = await import('../src/server.js')
    assert.equal(listen.mock.callCount(), 1)
    const [port, onListening] = listen.mock.calls[0].arguments
    assert.equal(port, 5000)
    assert.equal(listen.mock.calls[0].this, server)

    const warn = t.mock.method(console, 'warn', () => {})
    t.mock.method(console, 'log', () => {})
    const storage = t.mock.method(s3Client, 'send', async (command) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('bucket missing'), { name: 'NotFound' })
      }
      assert.ok(command instanceof CreateBucketCommand)
      throw new Error('storage unavailable')
    })
    const cleanup = t.mock.method(SessionService, 'cleanupAbandonedUploads', async () => {
      throw new Error('cleanup unavailable')
    })
    const recover = t.mock.method(SessionService, 'recoverInterruptedStudioJobs', async () => {})
    const unref = t.mock.fn()
    const schedule = t.mock.method(globalThis, 'setInterval', () => ({ unref }))
    await onListening()
    assert.equal(storage.mock.callCount(), 2)
    assert.equal(schedule.mock.callCount(), 2)
    assert.equal(recover.mock.callCount(), 1)
    const [, recoveryDelay] = schedule.mock.calls[0].arguments
    assert.equal(recoveryDelay, 5_000)
    const [runCleanup, delay] = schedule.mock.calls[1].arguments
    assert.equal(delay, 6 * 60 * 60 * 1000)
    assert.equal(unref.mock.callCount(), 2)
    runCleanup()
    await Promise.resolve()
    assert.deepEqual(cleanup.mock.calls.map(({ arguments: args }) => args), [
      [{ maxAgeHours: 24 }],
      [{ maxAgeHours: 24 }],
    ])
    assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
      ['[Storage Initialization]', 'storage unavailable'],
      ['[Abandoned Upload Cleanup]', 'cleanup unavailable'],
      ['[Abandoned Upload Cleanup]', 'cleanup unavailable'],
    ])
  })

  it('rejects a vanished user even when a stored token still carries the legacy id claim', async (t) => {
    configureRuntime(t, { mode: 'test' })
    const { authenticateSocket } = await import('../src/server.js')
    const userId = 'deleted-socket-user'
    const lookup = t.mock.fn(async () => null)
    const original = prisma.user.findUnique
    prisma.user.findUnique = lookup
    t.after(() => { prisma.user.findUnique = original })
    const verifyRevocation = t.mock.method(TokenRevocationService, 'isTokenRevoked', async () => false)

    const token = jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' })
    const socket = { handshake: { auth: { token } } }
    const next = t.mock.fn()
    await authenticateSocket(socket, next)
    assert.deepEqual(lookup.mock.calls[0].arguments, [{ where: { id: userId } }])
    assert.equal(next.mock.callCount(), 1)
    assert.match(next.mock.calls[0].arguments[0].message, /Pengguna tidak ditemukan/)
    assert.equal(verifyRevocation.mock.callCount(), 0)
    assert.equal(socket.user, undefined)
  })

  it('fails closed on a Socket.IO handshake when production has no JWT secret', async (t) => {
    configureRuntime(t, { mode: 'production' })
    const { authenticateSocket } = await import('../src/server.js')
    const original = prisma.user.findUnique
    const findUser = t.mock.fn(async () => assert.fail('misconfigured authentication queried a user'))
    prisma.user.findUnique = findUser
    t.after(() => { prisma.user.findUnique = original })

    delete process.env.JWT_SECRET
    const next = t.mock.fn()
    await authenticateSocket({ handshake: { auth: { token: 'placeholder-token' } } }, next)
    assert.equal(next.mock.callCount(), 1)
    assert.equal(next.mock.calls[0].arguments[0].message, 'Authentication service is not configured')
    assert.equal(findUser.mock.callCount(), 0)
  })
})
