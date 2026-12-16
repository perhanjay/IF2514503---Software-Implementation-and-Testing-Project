import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { describe, it } from 'node:test'
import { runPythonWorker, spawnPythonWorker, WorkerExecutionError } from '../src/services/pythonWorkerClient.js'

function configureWorker(t, { mode, url, token } = {}) {
  setEnvironment(t, {
    PYTHON_WORKER_MODE: mode,
    PYTHON_WORKER_URL: url,
    PYTHON_WORKER_TOKEN: token,
  })
}

function setEnvironment(t, variables) {
  for (const [name, value] of Object.entries(variables)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function mockWorkerProcesses(t, ...handlers) {
  const spawn = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, 'python3')
    assert.deepEqual(args.slice(0, 2), ['-m', 'worker.src.worker'])
    const handler = handlers.shift()
    assert.ok(handler, `Unexpected subprocess for ${args[2]}`)
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.exitCode = null
    child.killed = false
    child.kill = t.mock.fn(() => { child.killed = true })
    let input = ''
    child.stdin = {
      write(chunk) { input += chunk },
      end() { queueMicrotask(() => handler(child, { args, options, input: JSON.parse(input) })) },
    }
    if (args[2] === '--serve') queueMicrotask(() => handler(child, { args, options }))
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  return spawn
}

function returnFromCli(child, value) {
  child.stdout.emit('data', Buffer.from(JSON.stringify(value)))
  child.emit('close', 0)
}

describe('Python worker client recovery', () => {
  it('starts a managed daemon by default in production and runs its registered shutdown hooks', async (t) => {
    configureWorker(t)
    setEnvironment(t, { NODE_ENV: 'production' })
    const shutdownEvents = ['exit', 'SIGINT', 'SIGTERM']
    const existingHooks = new Map(shutdownEvents.map((event) => [event, process.rawListeners(event)]))
    const newHooks = (event) => process.rawListeners(event).filter((hook) => !existingHooks.get(event).includes(hook))
    t.after(() => {
      for (const event of shutdownEvents) {
        for (const hook of newHooks(event)) process.removeListener(event, hook)
      }
    })
    let daemon
    const spawn = mockWorkerProcesses(t, (child, { args }) => {
      assert.equal(args[2], '--serve')
      daemon = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29006\n'))
    })
    t.after(() => daemon?.emit('exit', 0))
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, 'http://127.0.0.1:29006/run')
      return Response.json({ worker: 'managed' })
    })

    assert.deepEqual(await runPythonWorker({}), { worker: 'managed' })
    assert.equal(spawn.mock.callCount(), 1)
    for (const event of shutdownEvents) assert.equal(newHooks(event).length, 1)

    const exit = t.mock.method(process, 'exit', () => {})
    daemon.kill.mock.mockImplementationOnce(() => {
      throw Object.assign(new Error('could not signal daemon'), { code: 'EPERM' })
    })

    newHooks('exit')[0].call(process)
    assert.deepEqual(daemon.kill.mock.calls[0].arguments, ['SIGTERM'])
    assert.equal(exit.mock.callCount(), 0)

    newHooks('SIGINT')[0].call(process)
    assert.deepEqual(daemon.kill.mock.calls[1].arguments, ['SIGTERM'])
    assert.equal(daemon.killed, true)
    assert.deepEqual(exit.mock.calls[0].arguments, [0])

    newHooks('SIGTERM')[0].call(process)
    assert.equal(daemon.kill.mock.callCount(), 2)
    assert.deepEqual(exit.mock.calls[1].arguments, [0])
  })

  it('defaults to the CLI when the Node invocation indicates a test run', async (t) => {
    configureWorker(t)
    setEnvironment(t, { NODE_ENV: undefined })
    const originalExecArgv = process.execArgv
    const originalArgv = process.argv
    t.after(() => {
      process.execArgv = originalExecArgv
      process.argv = originalArgv
    })
    const testInvocations = [
      { execArgv: ['--test'], argv: [] },
      { execArgv: [], argv: ['--test'] },
      { execArgv: [], argv: ['node', '/fixtures/pythonWorkerClient.test.mjs'] },
    ]
    const cli = (child, { args, input }) => {
      assert.equal(args[2], '--repair-stdin')
      returnFromCli(child, input)
    }
    const spawn = mockWorkerProcesses(t, ...testInvocations.map(() => cli))
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected HTTP request'))

    for (const invocation of testInvocations) {
      process.execArgv = invocation.execArgv
      process.argv = invocation.argv
      const payload = { sessionId: 'node-test-runner' }
      assert.deepEqual(await runPythonWorker(payload, '--repair-stdin'), payload)
    }
    assert.equal(spawn.mock.callCount(), testInvocations.length)
    assert.equal(fetch.mock.callCount(), 0)
  })

  it('uses an external URL without explicit mode, normalizes it, and sends no header for an empty token', async (t) => {
    configureWorker(t, { url: ' http://daemon.test/// ', token: ' ' })
    const spawn = mockWorkerProcesses(t)
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'http://daemon.test/run')
      assert.deepEqual(options.headers, { 'Content-Type': 'application/json' })
      assert.equal(options.method, 'POST')
      assert.deepEqual(JSON.parse(options.body), { mode: '--classify-stdin', payload: { tracks: [] } })
      return Response.json({ classifiedTracks: [] })
    })

    assert.deepEqual(await runPythonWorker({ tracks: [] }), { classifiedTracks: [] })
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(spawn.mock.callCount(), 0)
  })

  it('reports HTTP validation errors without invoking the CLI when the body has no JSON message', async (t) => {
    configureWorker(t, { mode: 'daemon', url: 'http://daemon.test' })
    const spawn = mockWorkerProcesses(t)
    t.mock.method(globalThis, 'fetch', async () => new Response('Unprocessable', { status: 422 }))

    await assert.rejects(runPythonWorker({ regions: [] }, '--split-stdin'), (error) => {
      assert.ok(error instanceof WorkerExecutionError)
      assert.equal(error.statusCode, 422)
      assert.equal(error.message, 'Worker HTTP 422')
      return true
    })
    assert.equal(spawn.mock.callCount(), 0)
  })

  it('falls back to the CLI on a non-JSON daemon 503 and preserves the operation and payload', async (t) => {
    configureWorker(t, { mode: 'daemon', url: 'http://daemon.test' })
    const payload = { sessionId: 'retry-session', tracks: [{ id: 'kick' }] }
    const result = { tracksRepaired: [{ trackId: 'kick' }] }
    const spawn = mockWorkerProcesses(t, (child, { args, input }) => {
      assert.equal(args[2], '--repair-stdin')
      assert.deepEqual(input, payload)
      returnFromCli(child, result)
    })
    t.mock.method(globalThis, 'fetch', async () => new Response('Service unavailable', { status: 503 }))
    const warn = t.mock.method(console, 'warn', () => {})

    assert.deepEqual(await runPythonWorker(payload, '--repair-stdin'), result)
    assert.equal(spawn.mock.callCount(), 1)
    assert.match(warn.mock.calls[0].arguments[0], /Worker HTTP 503/)
  })

  it('aborts a stalled HTTP call and retries the operation through the CLI', async (t) => {
    configureWorker(t, { mode: 'daemon', url: 'http://daemon.test' })
    const result = { ok: true }
    let signal
    t.mock.method(globalThis, 'fetch', (url, options) => {
      signal = options.signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const warn = t.mock.method(console, 'warn', () => {})
    const spawn = mockWorkerProcesses(t, (child) => returnFromCli(child, result))

    assert.deepEqual(await runPythonWorker({}, '--repair-stdin', 25), result)
    assert.equal(signal.aborted, true)
    assert.equal(spawn.mock.callCount(), 1)
    assert.match(warn.mock.calls[0].arguments[0], /--repair-stdin melebihi batas waktu \(25 ms\)/)
  })

  it('shares a managed daemon startup across parallel calls and restarts after the child exits', async (t) => {
    configureWorker(t, { mode: 'daemon', token: 'fixture-token' })
    let firstDaemon
    let secondDaemon
    const spawn = mockWorkerProcesses(t, (child, { args, options }) => {
      assert.equal(args[2], '--serve')
      assert.equal(options.env.PYTHON_WORKER_TOKEN, 'fixture-token')
      assert.equal(options.env.PYTHON_WORKER_PRINT_READY, '1')
      firstDaemon = child
      child.stdout.emit('data', Buffer.from('Starting daemon\nPOLARIS_WORKER_'))
      child.stdout.emit('data', Buffer.from('READY 29001\n'))
    }, (child, { args }) => {
      assert.equal(args[2], '--serve')
      secondDaemon = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29002\n'))
    })
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(options.headers['X-Polaris-Worker-Token'], 'fixture-token')
      const { payload } = JSON.parse(options.body)
      return Response.json({ url, id: payload.id })
    })
    t.after(() => {
      firstDaemon?.emit('exit', 0)
      secondDaemon?.emit('exit', 0)
    })

    assert.deepEqual(await Promise.all([runPythonWorker({ id: 1 }), runPythonWorker({ id: 2 })]), [
      { url: 'http://127.0.0.1:29001/run', id: 1 },
      { url: 'http://127.0.0.1:29001/run', id: 2 },
    ])
    assert.deepEqual(await runPythonWorker({ id: 3 }), { url: 'http://127.0.0.1:29001/run', id: 3 })
    assert.equal(spawn.mock.callCount(), 1)
    firstDaemon.emit('exit', 2)
    assert.deepEqual(await runPythonWorker({ id: 4 }), { url: 'http://127.0.0.1:29002/run', id: 4 })
    assert.equal(spawn.mock.callCount(), 2)
    assert.equal(fetch.mock.callCount(), 4)
  })

  it('reports a managed daemon early exit and still runs the repair through the CLI', async (t) => {
    configureWorker(t, { mode: 'daemon' })
    const spawn = mockWorkerProcesses(t, (child, { args, options }) => {
      assert.equal(args[2], '--serve')
      assert.match(options.env.PYTHON_WORKER_TOKEN, /^[0-9a-f]{48}$/)
      child.stderr.emit('data', Buffer.from('x'.repeat(9000) + 'boot failed'))
      child.emit('exit', 3)
    }, (child, { args }) => {
      assert.equal(args[2], '--repair-stdin')
      returnFromCli(child, { tracksRepaired: [] })
    })
    const warn = t.mock.method(console, 'warn', () => {})

    assert.deepEqual(await runPythonWorker({}, '--repair-stdin'), { tracksRepaired: [] })
    assert.equal(spawn.mock.callCount(), 2)
    const message = warn.mock.calls[0].arguments[0]
    assert.match(message, /exited early \(code 3\):/)
    assert.match(message, /boot failed$/)
    assert.ok(message.length < 5000)
  })

  it('discards a refused managed endpoint and starts a new daemon on the next request', async (t) => {
    configureWorker(t, { mode: 'daemon' })
    let replacement
    const spawn = mockWorkerProcesses(t, (child, { args }) => {
      assert.equal(args[2], '--serve')
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29003\n'))
    }, (child, { args }) => {
      assert.equal(args[2], '--repair-stdin')
      returnFromCli(child, { worker: 'cli' })
    }, (child, { args }) => {
      assert.equal(args[2], '--serve')
      replacement = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29004\n'))
    })
    const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
      if (url === 'http://127.0.0.1:29003/run') {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      }
      assert.equal(url, 'http://127.0.0.1:29004/run')
      return Response.json({ worker: 'replacement' })
    })
    t.mock.method(console, 'warn', () => {})
    t.after(() => replacement?.emit('exit', 0))

    assert.deepEqual(await runPythonWorker({}, '--repair-stdin'), { worker: 'cli' })
    assert.deepEqual(await runPythonWorker({}, '--repair-stdin'), { worker: 'replacement' })
    assert.equal(spawn.mock.callCount(), 3)
    assert.equal(fetch.mock.callCount(), 2)
  })

  it('falls back after a managed daemon cannot start and allows another startup attempt', async (t) => {
    configureWorker(t, { mode: 'daemon' })
    let replacement
    const spawn = mockWorkerProcesses(t, (child, { args }) => {
      assert.equal(args[2], '--serve')
      child.emit('error', new Error('spawn unavailable'))
    }, (child) => returnFromCli(child, { worker: 'cli' }), (child, { args }) => {
      assert.equal(args[2], '--serve')
      replacement = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29005\n'))
    })
    const warn = t.mock.method(console, 'warn', () => {})
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, 'http://127.0.0.1:29005/run')
      return Response.json({ worker: 'replacement' })
    })
    t.after(() => replacement?.emit('exit', 0))

    assert.deepEqual(await runPythonWorker({}), { worker: 'cli' })
    assert.match(warn.mock.calls[0].arguments[0], /spawn unavailable/)
    assert.deepEqual(await runPythonWorker({}), { worker: 'replacement' })
    assert.equal(spawn.mock.callCount(), 3)
  })

  it('kills a managed daemon that never becomes ready and invokes the CLI fallback', async (t) => {
    configureWorker(t, { mode: 'daemon' })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const warn = t.mock.method(console, 'warn', () => {})
    let daemon
    const spawn = mockWorkerProcesses(t, (child, { args }) => {
      assert.equal(args[2], '--serve')
      daemon = child
      child.stderr.emit('data', Buffer.from('worker initializing'))
    }, (child, { args }) => {
      assert.equal(args[2], '--repair-stdin')
      returnFromCli(child, { worker: 'cli' })
    })
    const pending = runPythonWorker({}, '--repair-stdin')
    await Promise.resolve()
    t.mock.timers.tick(25000)

    assert.deepEqual(await pending, { worker: 'cli' })
    assert.equal(spawn.mock.callCount(), 2)
    assert.deepEqual(daemon.kill.mock.calls[0].arguments, ['SIGKILL'])
    assert.match(warn.mock.calls[0].arguments[0], /gagal siap dalam 25000 ms: worker initializing/)
    daemon.emit('exit', 1)
  })

  it('falls back and allows a fresh daemon startup when stopping a timed-out child fails', async (t) => {
    configureWorker(t, { mode: 'daemon' })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let timedOutDaemon
    let replacement
    const spawn = mockWorkerProcesses(t, (child, { args }) => {
      assert.equal(args[2], '--serve')
      timedOutDaemon = child
      child.kill.mock.mockImplementationOnce(() => {
        throw Object.assign(new Error('could not stop daemon'), { code: 'EPERM' })
      })
    }, (child, { args }) => {
      assert.equal(args[2], '--repair-stdin')
      returnFromCli(child, { worker: 'cli' })
    }, (child, { args }) => {
      assert.equal(args[2], '--serve')
      replacement = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29007\n'))
    })
    t.after(() => {
      timedOutDaemon?.emit('exit', 0)
      replacement?.emit('exit', 0)
    })
    const warn = t.mock.method(console, 'warn', () => {})
    const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, 'http://127.0.0.1:29007/run')
      return Response.json({ worker: 'replacement' })
    })

    const pending = runPythonWorker({}, '--repair-stdin')
    await Promise.resolve()
    t.mock.timers.tick(25000)

    assert.deepEqual(await pending, { worker: 'cli' })
    assert.deepEqual(timedOutDaemon.kill.mock.calls[0].arguments, ['SIGKILL'])
    assert.match(warn.mock.calls[0].arguments[0], /gagal siap dalam 25000 ms/)
    timedOutDaemon.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29008\n'))
    assert.deepEqual(await runPythonWorker({}, '--repair-stdin'), { worker: 'replacement' })
    assert.equal(spawn.mock.callCount(), 3)
    assert.equal(fetch.mock.callCount(), 1)
  })

  it('reports the CLI exit code when the process fails without a diagnostic message', async (t) => {
    configureWorker(t, { mode: ' spawn ', url: 'http://daemon.test' })
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected HTTP request'))
    mockWorkerProcesses(t, (child) => child.emit('close', 13))

    await assert.rejects(runPythonWorker({}), { message: 'Worker exited with code 13: ' })
    assert.equal(fetch.mock.callCount(), 0)
  })

  it('kills a stalled CLI invocation and ignores subsequent child errors and closure', async (t) => {
    let subprocess
    mockWorkerProcesses(t, (child) => { subprocess = child })
    const result = spawnPythonWorker({}, '--repair-stdin', 15)

    await assert.rejects(result, /melebihi batas waktu \(15 ms\)/)
    assert.deepEqual(subprocess.kill.mock.calls[0].arguments, ['SIGKILL'])
    subprocess.emit('error', new Error('subprocess termination failed'))
    subprocess.emit('close', 0)
  })

  it('propagates the original CLI process error without waiting for a close event', async (t) => {
    const launchError = Object.assign(new Error('python3 unavailable'), { code: 'ENOENT' })
    mockWorkerProcesses(t, (child) => child.emit('error', launchError))

    await assert.rejects(spawnPythonWorker({}, '--repair-stdin'), (error) => error === launchError)
  })

  it('clears the CLI, daemon startup, and HTTP request deadlines after successful repair', async (t) => {
    const originalClearTimeout = globalThis.clearTimeout
    const scheduled = t.mock.method(globalThis, 'setTimeout')
    const cleared = t.mock.method(globalThis, 'clearTimeout')
    t.after(() => {
      for (const call of scheduled.mock.calls) originalClearTimeout(call.result)
    })
    let daemon
    const spawn = mockWorkerProcesses(t, (child) => returnFromCli(child, { worker: 'cli' }), (child) => {
      daemon = child
      child.stdout.emit('data', Buffer.from('POLARIS_WORKER_READY 29009\n'))
    })
    t.after(() => daemon?.emit('exit', 0))
    t.mock.method(globalThis, 'fetch', async () => Response.json({ worker: 'daemon' }))

    configureWorker(t, { mode: 'daemon' })
    assert.deepEqual(await spawnPythonWorker({}, '--repair-stdin', 3456), { worker: 'cli' })
    assert.deepEqual(await runPythonWorker({}, '--repair-stdin', 4567), { worker: 'daemon' })
    assert.equal(spawn.mock.callCount(), 2)

    const clearedHandles = cleared.mock.calls.map(({ arguments: [handle] }) => handle)
    for (const delay of [3456, 25000, 4567]) {
      const deadline = scheduled.mock.calls.find(({ arguments: [, duration] }) => duration === delay)
      assert.ok(deadline, `Expected a ${delay} ms deadline`)
      assert.ok(clearedHandles.includes(deadline.result), `Expected the ${delay} ms deadline to be cleared`)
    }
    assert.equal(daemon.kill.mock.callCount(), 0)
  })
})
