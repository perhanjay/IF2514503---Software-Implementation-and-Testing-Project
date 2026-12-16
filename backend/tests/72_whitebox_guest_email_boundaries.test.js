import assert from 'node:assert/strict'
import { it } from 'node:test'
import { isGuestEmail } from '../src/config/guest.js'

it('rejects blank addresses and recognizes only the reserved guest addresses after normalization', () => {
  assert.equal(isGuestEmail(' \t\n '), false)
  assert.equal(isGuestEmail(' Guest@Polaris.Audio '), true)
  assert.equal(isGuestEmail(' Guest-Session@Guest.Polaris.Audio '), true)
  assert.equal(isGuestEmail('engineer@guest.polaris.audio.example.test'), false)
})
