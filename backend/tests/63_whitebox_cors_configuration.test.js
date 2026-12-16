import assert from 'node:assert/strict'
import { it } from 'node:test'
import { promisify } from 'node:util'
import { createCorsOptions, resolveAllowedOrigins } from '../src/config/cors.js'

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

it('resolves production allowlist entries as unique HTTP and HTTPS origins', (t) => {
  setEnvironment(t, {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: ' https://studio.example.test/workspace ,http://preview.example.test:8080/,https://studio.example.test,ftp://files.example.test,invalid-url,, ',
    CLIENT_URL: undefined,
    APP_BASE_URL: undefined,
  })

  assert.deepEqual(resolveAllowedOrigins(), new Set([
    'https://studio.example.test',
    'http://preview.example.test:8080',
  ]))
})

it('includes all local frontend origins in development without configured origins', (t) => {
  setEnvironment(t, {
    NODE_ENV: 'development',
    ALLOWED_ORIGINS: undefined,
    CLIENT_URL: undefined,
    APP_BASE_URL: undefined,
  })

  assert.deepEqual(resolveAllowedOrigins(), new Set([
    'http://localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
  ]))
})

it('uses the configured client and application origins when validating CORS requests', async (t) => {
  setEnvironment(t, {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: undefined,
    CLIENT_URL: 'https://studio.example.test/workspace',
    APP_BASE_URL: 'https://app.example.test/',
  })

  const validateOrigin = promisify(createCorsOptions().origin)

  assert.equal(await validateOrigin('https://studio.example.test'), true)
  assert.equal(await validateOrigin('https://app.example.test'), true)
  assert.equal(await validateOrigin('https://other.example.test'), false)
  assert.equal(await validateOrigin(undefined), true)
})
