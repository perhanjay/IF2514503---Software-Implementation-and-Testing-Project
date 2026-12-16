import assert from 'node:assert/strict'
import { it } from 'node:test'
import { normalizeValidatedIp, resolveClientIp } from '../src/utils/clientIp.js'

function setCloudflareTrust(t, value) {
  const previous = process.env.TRUST_CLOUDFLARE_PROXY
  t.after(() => {
    if (previous === undefined) delete process.env.TRUST_CLOUDFLARE_PROXY
    else process.env.TRUST_CLOUDFLARE_PROXY = previous
  })
  process.env.TRUST_CLOUDFLARE_PROXY = value
}

it('normalizes IPv4 and IPv6 literals and rejects missing or malformed addresses', () => {
  assert.equal(normalizeValidatedIp(' ::ffff:192.0.2.10 '), '192.0.2.10')
  assert.equal(normalizeValidatedIp(' 2001:db8::10 '), '2001:db8::10')
  assert.equal(normalizeValidatedIp(undefined), '')
  assert.equal(normalizeValidatedIp('   '), '')
  assert.equal(normalizeValidatedIp('studio.example.test'), '')
})

it('uses Express then the socket address and defaults to loopback when addresses are unavailable', (t) => {
  setCloudflareTrust(t, 'false')
  const socket = { remoteAddress: '::ffff:192.0.2.20' }

  assert.equal(resolveClientIp({
    headers: { 'cf-connecting-ip': '198.51.100.30' },
    ip: '2001:db8::20',
    socket,
  }), '2001:db8::20')
  assert.equal(resolveClientIp({ socket }), '192.0.2.20')
  assert.equal(resolveClientIp({}), '127.0.0.1')
  assert.equal(resolveClientIp(undefined), '127.0.0.1')
})

it('prefers the validated Cloudflare address when proxy trust is enabled', (t) => {
  setCloudflareTrust(t, 'true')
  const ip = '192.0.2.20'

  assert.equal(resolveClientIp({
    headers: { 'cf-connecting-ip': '2001:db8::30' },
    ip,
  }), '2001:db8::30')
  assert.equal(resolveClientIp({
    headers: { 'cf-connecting-ip': ['::ffff:198.51.100.30', '198.51.100.31'] },
    ip,
  }), '198.51.100.30')
  assert.equal(resolveClientIp({
    headers: { 'cf-connecting-ip': 'studio.example.test' },
    ip,
  }), ip)
  assert.equal(resolveClientIp({ ip }), ip)
})
