import assert from 'node:assert/strict'
import { it } from 'node:test'
import { emitToUser, setSocketServer } from '../src/utils/socketEmitter.js'

it('absorbs a transport failure and delivers the next event only to its user room', (t) => {
  const emit = t.mock.fn()
  const to = t.mock.fn(() => ({ emit }))
  emit.mock.mockImplementationOnce(() => { throw new Error('transport disconnected') })
  setSocketServer({ to })
  t.after(() => setSocketServer(null))

  assert.doesNotThrow(() => emitToUser('first', 'session:progress', { progress: 25 }))
  emitToUser('second', 'session:progress', { progress: 50 })

  assert.deepEqual(to.mock.calls.map(({ arguments: args }) => args), [['user:first'], ['user:second']])
  assert.deepEqual(emit.mock.calls.map(({ arguments: args }) => args), [
    ['session:progress', { progress: 25 }],
    ['session:progress', { progress: 50 }],
  ])
})
