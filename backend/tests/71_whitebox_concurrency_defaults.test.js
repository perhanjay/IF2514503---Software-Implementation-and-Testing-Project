import assert from 'node:assert/strict'
import { it } from 'node:test'
import { runWithConcurrency } from '../src/utils/concurrency.js'

it('returns an empty result without starting work when the input is absent', async (t) => {
  const iteratee = t.mock.fn()

  assert.deepEqual(await runWithConcurrency(undefined, 4, iteratee), [])
  assert.equal(iteratee.mock.callCount(), 0)
})

it('processes an iterable serially in input order when no concurrency limit is supplied', async () => {
  const starts = []
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  let firstStarted
  const started = new Promise((resolve) => { firstStarted = resolve })
  const completed = runWithConcurrency(new Set(['kick', 'snare']), undefined, async (track, index) => {
    starts.push(track)
    if (index === 0) {
      firstStarted()
      await firstGate
    }
    return `${index}:${track}`
  })

  await started
  const startsBeforeRelease = [...starts]
  releaseFirst()
  const results = await completed

  assert.deepEqual(startsBeforeRelease, ['kick'])
  assert.deepEqual(results, ['0:kick', '1:snare'])
  assert.deepEqual(starts, ['kick', 'snare'])
})
