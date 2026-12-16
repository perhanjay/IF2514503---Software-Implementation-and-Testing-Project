import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import redis from '../src/config/redis.js';
import { GoogleOAuthService } from '../src/services/googleOAuthService.js';

const clientId = 'polaris-google-fixture';
const redirectUri = 'http://localhost:5000/api/v1/auth/google/callback';
const statePrefix = 'auth:oauth:state:';
const exchangePrefix = 'auth:oauth:code:';
const storageKey = (prefix, token) => `${prefix}${createHash('sha256').update(token).digest('hex')}`;

function installRedis(t) {
  const records = new Map();
  t.mock.property(redis, 'status', 'ready');
  const set = t.mock.method(redis, 'set', async (key, value) => {
    records.set(key, value);
    return 'OK';
  });
  const getdel = t.mock.method(redis, 'getdel', async (key) => {
    const value = records.get(key) ?? null;
    records.delete(key);
    return value;
  });
  const keys = t.mock.method(redis, 'keys', async (pattern) =>
    [...records.keys()].filter((key) => key.startsWith(pattern.slice(0, -1)))
  );
  t.mock.method(redis, 'del', async (...keysToDelete) =>
    keysToDelete.filter((key) => records.delete(key)).length
  );
  process.env.NODE_ENV = 'production';
  return { records, set, getdel, keys };
}

describe('Google OAuth validation and storage edge cases', () => {
  const environmentKeys = [
    'NODE_ENV', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI',
    'APP_BASE_URL', 'CLIENT_URL'
  ];
  let savedEnv;

  beforeEach(() => {
    savedEnv = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
    process.env.NODE_ENV = 'test';
    process.env.GOOGLE_CLIENT_ID = clientId;
    process.env.GOOGLE_CLIENT_SECRET = 'fixture-client-secret';
    process.env.GOOGLE_REDIRECT_URI = redirectUri;
  });

  afterEach(async () => {
    process.env.NODE_ENV = 'test';
    try {
      await GoogleOAuthService.clearAll();
    } finally {
      GoogleOAuthService._setNowForTest(null);
      GoogleOAuthService._setOAuthClientForTest(null);
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('resolves the legacy frontend URL and defaults when the configured URL cannot be parsed', () => {
    delete process.env.APP_BASE_URL;
    process.env.CLIENT_URL = 'https://studio.example.test/mixing///?ignored=yes#dashboard';
    assert.equal(GoogleOAuthService.getAppBaseUrl(), 'https://studio.example.test/mixing');

    delete process.env.CLIENT_URL;
    assert.equal(GoogleOAuthService.getAppBaseUrl(), 'http://localhost:5173');

    process.env.APP_BASE_URL = 'studio.example.test/mixing';
    assert.equal(GoogleOAuthService.getAppBaseUrl(), 'http://localhost:5173');
  });

  it('rejects malformed callback codes before claiming state and normalizes accepted Google claims', async (t) => {
    const { state, url } = await GoogleOAuthService.createAuthorizationUrl();
    const getToken = t.mock.method(OAuth2Client.prototype, 'getToken', async () => ({
      tokens: { id_token: 'signed-id-token-fixture' }
    }));
    const verifyIdToken = t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({
      getPayload: () => ({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub: '  google-subject-123  ',
        email: '  Mixer@Example.TEST  ',
        email_verified: true,
        name: ' < > '
      })
    }));

    for (const code of [undefined, ['first', 'second'], '   ']) {
      await assert.rejects(GoogleOAuthService.verifyCallbackAndExtractProfile({ code, state }), {
        code: 'invalid_code', statusCode: 400
      });
    }
    assert.equal(getToken.mock.callCount(), 0);

    const profile = await GoogleOAuthService.verifyCallbackAndExtractProfile({ code: ' one-time-code ', state });
    assert.deepEqual(profile, {
      providerAccountId: 'google-subject-123',
      email: 'mixer@example.test',
      name: 'Audio Engineer',
      emailVerified: true
    });
    assert.equal(getToken.mock.callCount(), 1);
    const [{ code, codeVerifier, redirect_uri }] = getToken.mock.calls[0].arguments;
    assert.equal(code, 'one-time-code');
    assert.equal(redirect_uri, redirectUri);
    assert.equal(
      createHash('sha256').update(codeVerifier).digest('base64url'),
      new URL(url).searchParams.get('code_challenge')
    );
    assert.deepEqual(verifyIdToken.mock.calls[0].arguments, [
      { idToken: 'signed-id-token-fixture', audience: clientId }
    ]);
  });

  it('rejects an SDK ticket with no claims and invalidates the callback state', async () => {
    GoogleOAuthService._setOAuthClientForTest(() => ({
      getToken: async () => ({ tokens: { id_token: 'token-without-claims' } }),
      verifyIdToken: async () => ({ getPayload: () => undefined })
    }));
    const { state } = await GoogleOAuthService.createAuthorizationUrl();
    const request = { code: 'verification-code', state };
    await assert.rejects(GoogleOAuthService.verifyCallbackAndExtractProfile(request), {
      code: 'oauth_failed', statusCode: 400
    });
    await assert.rejects(GoogleOAuthService.verifyCallbackAndExtractProfile(request), {
      code: 'invalid_state', statusCode: 400
    });
  });

  it('fails closed when OAuth credentials are removed while the callback claims Redis state', async (t) => {
    const { records, getdel } = installRedis(t);
    const { state } = await GoogleOAuthService.createAuthorizationUrl();
    getdel.mock.mockImplementationOnce(async (key) => {
      const value = records.get(key);
      records.delete(key);
      delete process.env.GOOGLE_CLIENT_SECRET;
      return value;
    });
    GoogleOAuthService._setOAuthClientForTest(() => assert.fail('OAuth client requires configured credentials'));

    await assert.rejects(GoogleOAuthService.verifyCallbackAndExtractProfile({ code: 'valid-code', state }), {
      code: 'oauth_unconfigured', statusCode: 503
    });
    assert.equal(records.has(storageKey(statePrefix, state)), false);
  });

  it('uses the in-memory exchange record once after an interrupted Redis write and readiness check', async (t) => {
    const { records, set } = installRedis(t);
    set.mock.mockImplementationOnce(async () => { throw new Error('Redis write interrupted'); });
    const code = await GoogleOAuthService.createExchangeCode({ userId: 'local-exchange-user' });
    assert.equal(records.size, 0);

    const readyStatus = Object.getOwnPropertyDescriptor(redis, 'status');
    Object.defineProperty(redis, 'status', {
      configurable: true,
      get() { throw new Error('Redis readiness unavailable'); }
    });
    try {
      assert.equal((await GoogleOAuthService.consumeExchangeCode(` ${code} `)).userId, 'local-exchange-user');
      assert.equal(await GoogleOAuthService.consumeExchangeCode(code), null);
    } finally {
      Object.defineProperty(redis, 'status', readyStatus);
    }
  });

  it('rejects invalid exchange codes and discards Redis records past their application expiry', async (t) => {
    const { records, getdel } = installRedis(t);
    let now = 1_800_000_000_000;
    GoogleOAuthService._setNowForTest(() => now);
    const code = await GoogleOAuthService.createExchangeCode({ userId: 'expired-exchange-user' });

    for (const invalidCode of [null, { code }, '  ']) {
      assert.equal(await GoogleOAuthService.consumeExchangeCode(invalidCode), null);
    }
    assert.equal(getdel.mock.callCount(), 0);

    now += 120_001;
    assert.equal(await GoogleOAuthService.consumeExchangeCode(code), null);
    assert.equal(records.has(storageKey(exchangePrefix, code)), false);
    assert.equal(await GoogleOAuthService.consumeExchangeCode(code), null);
  });

  it('clears state and exchange records from Redis while preserving other keys', async (t) => {
    const { records } = installRedis(t);
    records.set('auth:unrelated:key', 'keep-me');
    const { state } = await GoogleOAuthService.createAuthorizationUrl();
    const code = await GoogleOAuthService.createExchangeCode({ userId: 'cleanup-user' });

    assert.equal(records.has(storageKey(statePrefix, state)), true);
    assert.equal(records.has(storageKey(exchangePrefix, code)), true);
    await GoogleOAuthService.clearAll();
    await GoogleOAuthService.clearAll();
    assert.deepEqual([...records], [['auth:unrelated:key', 'keep-me']]);
  });

  it('clears in-memory tokens despite a failure while listing persisted keys', async (t) => {
    const code = await GoogleOAuthService.createExchangeCode({ userId: 'cleanup-user' });
    const { keys } = installRedis(t);
    keys.mock.mockImplementationOnce(async () => { throw new Error('Redis cleanup unavailable'); });

    await GoogleOAuthService.clearAll();
    assert.equal(keys.mock.callCount(), 2);
    assert.equal(await GoogleOAuthService.consumeExchangeCode(code), null);
  });

  it('uses memory for either Node test-runner flag when NODE_ENV is unset', async (t) => {
    const { set } = installRedis(t);
    delete process.env.NODE_ENV;
    const originalExecArgv = process.execArgv;
    const originalArgv = process.argv;

    try {
      for (const flags of [
        { execArgv: ['--test'], argv: [] },
        { execArgv: [], argv: ['--test'] }
      ]) {
        process.execArgv = flags.execArgv;
        process.argv = flags.argv;
        const code = await GoogleOAuthService.createExchangeCode({ userId: 'node-test-runner' });
        assert.equal((await GoogleOAuthService.consumeExchangeCode(code)).userId, 'node-test-runner');
      }
    } finally {
      process.execArgv = originalExecArgv;
      process.argv = originalArgv;
    }
    assert.equal(set.mock.callCount(), 0);
  });

  it('marks a linked local account verified and returns its known wallet if the update omits it', async (t) => {
    const profile = { providerAccountId: 'google-sub-legacy', email: 'mixer@example.test', name: 'Google Mixer' };
    const user = {
      id: 'local-user', email: profile.email, name: 'Local Mixer', passwordHash: 'existing-hash',
      status: 'ACTIVE', emailVerifiedAt: null
    };
    const wallet = { userId: user.id, balance: 8 };
    const link = t.mock.fn(async ({ data }) => data);
    const updateUser = t.mock.fn(async ({ data }) => ({ ...user, ...data }));
    const transaction = {
      user: { findUnique: async () => ({ ...user, wallet }), update: updateUser },
      authAccount: { create: link }
    };
    const database = {
      authAccount: { findUnique: async () => null },
      $transaction: async (resolve) => resolve(transaction)
    };

    const result = await GoogleOAuthService.resolveOrProvisionGoogleUser(profile, database);
    assert.equal(result.created, false);
    assert.equal(result.linked, true);
    assert.deepEqual(result.wallet, wallet);
    assert.equal(result.user.passwordHash, user.passwordHash);
    assert.ok(result.user.emailVerifiedAt instanceof Date);
    assert.deepEqual(link.mock.calls[0].arguments, [{
      data: { userId: user.id, provider: 'google', providerAccountId: profile.providerAccountId }
    }]);
    assert.deepEqual(updateUser.mock.calls[0].arguments, [{
      where: { id: user.id }, data: { emailVerifiedAt: result.user.emailVerifiedAt }, include: { wallet: true }
    }]);
  });
});
