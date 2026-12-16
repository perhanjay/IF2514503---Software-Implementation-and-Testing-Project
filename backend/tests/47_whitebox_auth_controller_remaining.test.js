import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../src/config/prisma.js';
import { getJwtSecret } from '../src/config/jwt.js';
import { AuthController } from '../src/controllers/authController.js';
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js';
import { EmailVerificationService } from '../src/services/emailVerificationService.js';
import { GoogleOAuthService } from '../src/services/googleOAuthService.js';
import LoginRateLimiter from '../src/services/loginRateLimiter.js';
import PasswordResetService from '../src/services/passwordResetService.js';

async function request(action, body) {
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  await action({ body }, response);
  return { status: response.statusCode, body: response.body };
}

function mockPrisma(t, target, name, implementation) {
  const original = target[name];
  const method = t.mock.fn(implementation);
  target[name] = method;
  t.after(() => { target[name] = original; });
  return method;
}

function useDefaultTokenLifetime(t) {
  const previous = process.env.JWT_EXPIRES_IN;
  delete process.env.JWT_EXPIRES_IN;
  t.after(() => {
    if (previous !== undefined) process.env.JWT_EXPIRES_IN = previous;
  });
}

const account = {
  id: 'engineer-1',
  name: 'Studio Engineer',
  email: 'engineer@example.test',
  role: 'AUDIO_ENGINEER',
  status: 'ACTIVE',
  emailVerifiedAt: new Date('2026-01-01T00:00:00Z')
};

describe('auth controller validation, recovery and session defaults', () => {
  it('rejects a whitespace-only registration name before checking the account', async (t) => {
    const lookup = mockPrisma(t, prisma.user, 'findUnique', async () => null);
    const response = await request(AuthController.register, {
      name: ' \t ', email: account.email, password: 'StrongPass1'
    });

    assert.deepEqual(response, {
      status: 400,
      body: { error: 'Nama, email, dan kata sandi wajib diisi' }
    });
    assert.equal(lookup.mock.callCount(), 0);
  });

  it('rejects malformed email verification tokens before asking storage to consume them', async (t) => {
    const consume = t.mock.method(EmailVerificationService, 'consumeVerificationToken', async () => null);

    for (const token of [undefined, { value: 'verification-token' }, ' \t ']) {
      assert.deepEqual(await request(AuthController.verifyEmail, { token }), {
        status: 400,
        body: { error: 'Token verifikasi tidak valid atau telah kedaluwarsa' }
      });
    }
    assert.equal(consume.mock.callCount(), 0);
  });

  it('returns the same conflict for an existing verification account and a concurrent duplicate insert', async (t) => {
    const pending = { name: account.name, email: account.email, passwordHash: 'pending-hash' };
    const consume = t.mock.method(EmailVerificationService, 'consumeVerificationToken', async () => pending);
    const lookup = mockPrisma(t, prisma.user, 'findUnique', async () => account);
    const transaction = mockPrisma(t, prisma, '$transaction', async () => {
      throw Object.assign(new Error('Unique constraint violation'), { code: 'P2002' });
    });
    const sign = t.mock.method(jwt, 'sign', () => 'unexpected-auth-token');
    const conflict = {
      status: 409,
      body: { error: 'Alamat email sudah terdaftar. Silakan login' }
    };

    assert.deepEqual(await request(AuthController.verifyEmail, { token: ' existing-token ' }), conflict);
    assert.equal(transaction.mock.callCount(), 0);

    lookup.mock.mockImplementationOnce(async () => null);
    assert.deepEqual(await request(AuthController.verifyEmail, { token: ' racing-token ' }), conflict);
    assert.equal(transaction.mock.callCount(), 1);
    assert.deepEqual(consume.mock.calls.map(({ arguments: args }) => args), [
      ['existing-token'], ['racing-token']
    ]);
    assert.equal(sign.mock.callCount(), 0);
  });

  it('validates resend addresses and uses the same response for existing, guest and unknown accounts', async (t) => {
    const lookup = mockPrisma(t, prisma.user, 'findUnique', async ({ where }) =>
      where.email === account.email ? account : null
    );
    const rotate = t.mock.method(EmailVerificationService, 'rotateVerificationToken', async () => null);
    const send = t.mock.method(EmailDeliveryService, 'sendVerificationEmail', async () => {});

    for (const email of [undefined, 123]) {
      assert.deepEqual(await request(AuthController.resendVerification, { email }), {
        status: 400,
        body: { error: 'Alamat email wajib diisi' }
      });
    }
    assert.equal(lookup.mock.callCount(), 0);

    const unknown = await request(AuthController.resendVerification, { email: 'unknown@example.test' });
    assert.equal(unknown.status, 200);
    assert.match(unknown.body.message, /masih menunggu verifikasi/);
    assert.deepEqual(await request(AuthController.resendVerification, { email: account.email }), unknown);
    assert.deepEqual(await request(AuthController.resendVerification, { email: ' GUEST@POLARIS.AUDIO ' }), unknown);
    assert.deepEqual(rotate.mock.calls.map(({ arguments: args }) => args), [['unknown@example.test']]);
    assert.equal(send.mock.callCount(), 0);
  });

  it('uses the seven-day JWT lifetime for a regular password login when the environment has no override', async (t) => {
    useDefaultTokenLifetime(t);
    t.mock.method(LoginRateLimiter, 'isLocked', async () => false);
    const resetAttempts = t.mock.method(LoginRateLimiter, 'resetAttempts', async () => {});
    mockPrisma(t, prisma.user, 'findUnique', async () => ({
      ...account, passwordHash: 'stored-hash', wallet: { balance: 5 }
    }));
    const compare = t.mock.method(bcrypt, 'compare', async () => true);

    const response = await request(AuthController.login, {
      email: ' ENGINEER@EXAMPLE.TEST ', password: 'StrongPass1', rememberMe: false
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.wallet, { balance: 5 });
    const token = jwt.verify(response.body.token, getJwtSecret());
    assert.equal(token.userId, account.id);
    assert.equal(token.exp - token.iat, 7 * 24 * 60 * 60);
    assert.deepEqual(compare.mock.calls[0].arguments, ['StrongPass1', 'stored-hash']);
    assert.equal(resetAttempts.mock.calls[0].arguments[0], account.email);
  });

  it('releases the normalized password-reset cooldown when email delivery fails so the user can retry', async (t) => {
    let cooldown = false;
    let issuedTokens = 0;
    t.mock.method(console, 'error', () => {});
    mockPrisma(t, prisma.user, 'findUnique', async () => account);
    const claim = t.mock.method(PasswordResetService, 'claimEmailCooldown', async () => {
      if (cooldown) return false;
      cooldown = true;
      return true;
    });
    const clear = t.mock.method(PasswordResetService, 'clearEmailCooldown', async () => { cooldown = false; });
    t.mock.method(PasswordResetService, 'createResetToken', async () => ({
      token: `reset-token-${++issuedTokens}`
    }));
    const send = t.mock.method(EmailDeliveryService, 'sendPasswordResetEmail', async () => {});
    send.mock.mockImplementationOnce(async () => { throw new Error('Email delivery interrupted'); });
    const body = { email: ' ENGINEER@EXAMPLE.TEST ' };

    assert.deepEqual(await request(AuthController.forgotPassword, body), {
      status: 500,
      body: { error: 'Terjadi kesalahan saat memproses permintaan pemulihan kata sandi' }
    });
    assert.equal(clear.mock.callCount(), 1);
    assert.deepEqual(clear.mock.calls[0].arguments, [account.email]);

    const retry = await request(AuthController.forgotPassword, body);
    assert.equal(retry.status, 200);
    assert.match(retry.body.message, /Jika email terdaftar/);
    assert.equal(retry.body.resetToken, undefined);
    assert.deepEqual(claim.mock.calls.map(({ arguments: args }) => args), [[account.email], [account.email]]);
    assert.deepEqual(send.mock.calls.map(({ arguments: [message] }) => message), [
      { to: account.email, name: account.name, token: 'reset-token-1' },
      { to: account.email, name: account.name, token: 'reset-token-2' }
    ]);
    assert.equal(clear.mock.callCount(), 1);
  });

  it('exchanges a Google code for a seven-day session with zero balance when the wallet is absent', async (t) => {
    useDefaultTokenLifetime(t);
    const consume = t.mock.method(GoogleOAuthService, 'consumeExchangeCode', async () => ({ userId: account.id }));
    const lookup = mockPrisma(t, prisma.user, 'findUnique', async () => ({
      ...account, passwordHash: null, wallet: null
    }));

    const response = await request(AuthController.googleExchange, { code: ' oauth-handoff-code ' });

    assert.equal(response.status, 200);
    assert.deepEqual(consume.mock.calls[0].arguments, ['oauth-handoff-code']);
    assert.deepEqual(lookup.mock.calls[0].arguments, [{ where: { id: account.id }, include: { wallet: true } }]);
    assert.deepEqual(response.body.wallet, { balance: 0 });
    assert.equal(response.body.user.hasPassword, false);
    assert.equal(response.body.user.emailVerified, true);
    const token = jwt.verify(response.body.token, getJwtSecret());
    assert.equal(token.userId, account.id);
    assert.equal(token.exp - token.iat, 7 * 24 * 60 * 60);
  });

  it('returns a generic Google exchange error when account lookup fails after the handoff is claimed', async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.method(GoogleOAuthService, 'consumeExchangeCode', async () => ({ userId: account.id }));
    mockPrisma(t, prisma.user, 'findUnique', async () => { throw new Error('Database unavailable'); });
    const sign = t.mock.method(jwt, 'sign', () => 'unexpected-auth-token');

    assert.deepEqual(await request(AuthController.googleExchange, { code: 'oauth-handoff-code' }), {
      status: 500,
      body: { error: 'Gagal menyelesaikan autentikasi Google' }
    });
    assert.equal(sign.mock.callCount(), 0);
  });
});
