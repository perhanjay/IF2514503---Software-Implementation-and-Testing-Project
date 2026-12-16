import assert from 'node:assert/strict'
import { it } from 'node:test'
import redis from '../src/config/redis.js'
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js'
import { EmailVerificationService } from '../src/services/emailVerificationService.js'

const email = 'engineer@example.test'
const signup = { name: 'Engineer', email, passwordHash: 'fixture-hash' }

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

for (const invocation of [
  { label: 'Node executable flag', execArgv: ['--test'], scriptArgs: [] },
  { label: 'script argument', execArgv: [], scriptArgs: ['--test'] },
]) {
  it(`keeps emails and verification state in test mode when the ${invocation.label} is set`, async (t) => {
    setEnvironment(t, {
      NODE_ENV: undefined,
      EMAIL_TRANSPORT: undefined,
      RESEND_API_KEY: undefined,
    })
    t.mock.property(process, 'execArgv', invocation.execArgv)
    t.mock.property(process, 'argv', [process.execPath, process.argv[1], ...invocation.scriptArgs])
    t.mock.property(redis, 'status', 'ready')
    const redisCalls = ['get', 'set', 'getdel', 'keys'].map((method) =>
      t.mock.method(redis, method, async () => assert.fail(`unexpected Redis call: ${method}`)),
    )
    t.after(async () => {
      EmailDeliveryService.clearCapturedEmails()
      await EmailVerificationService.clearAll()
    })

    const { token } = await EmailVerificationService.createPendingSignup(signup)
    const message = await EmailDeliveryService.sendVerificationEmail({ to: email, name: signup.name, token })

    assert.equal(EmailDeliveryService.getLastCapturedEmail({ to: email, type: 'verification' }), message)
    assert.equal(await EmailVerificationService.rotateVerificationToken(), null)
    assert.equal((await EmailVerificationService.consumeVerificationToken(token)).email, email)
    assert.equal(await EmailVerificationService.consumeVerificationToken(token), null)
    for (const call of redisCalls) assert.equal(call.mock.callCount(), 0)
  })
}

it('surfaces the delivery provider error when the recipient is missing', async (t) => {
  setEnvironment(t, { EMAIL_TRANSPORT: 'resend' })
  const provider = { send: async () => ({ error: { message: 'Recipient is required' } }) }
  const send = t.mock.method(provider, 'send')
  EmailDeliveryService._setResendClientForTest({ emails: provider })
  t.after(() => EmailDeliveryService._setResendClientForTest(null))

  await assert.rejects(EmailDeliveryService.sendVerificationEmail({ name: signup.name, token: 'fixture' }), {
    message: 'Recipient is required',
  })
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(send.mock.calls[0].arguments[0].to, [''])
  assert.equal(EmailDeliveryService.getLastCapturedEmail(), null)
})
