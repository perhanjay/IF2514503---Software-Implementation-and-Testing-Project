import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { redis } from '../src/config/redis.js';
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js';
import { EmailVerificationService } from '../src/services/emailVerificationService.js';
import { createVerifiedUserWithWelcomeGrant } from '../src/services/verifiedUserService.js';
import { cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

describe('Task 2.1: EmailDeliveryService', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    EmailDeliveryService.clearCapturedEmails();
    EmailDeliveryService._setResendClientForTest(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    EmailDeliveryService._setResendClientForTest(null);
    EmailDeliveryService.clearCapturedEmails();
  });

  it('captures verification and reset emails in test capture mode without calling Resend', async () => {
    process.env.EMAIL_TRANSPORT = 'capture';
    process.env.APP_BASE_URL = 'http://localhost:5174';

    await EmailDeliveryService.sendVerificationEmail({
      to: 'User@Example.com',
      name: 'Studio Tester',
      token: 'verif-token-123'
    });

    await EmailDeliveryService.sendPasswordResetEmail({
      to: 'User@Example.com',
      name: 'Studio Tester',
      token: 'reset-token-456'
    });

    const all = EmailDeliveryService.getCapturedEmails();
    assert.equal(all.length, 2);

    const lastVerif = EmailDeliveryService.getLastCapturedEmail({
      to: 'user@example.com',
      type: 'verification'
    });
    assert.ok(lastVerif);
    assert.equal(lastVerif.token, 'verif-token-123');
    assert.equal(lastVerif.url, 'http://localhost:5174/verify-email?token=verif-token-123');

    const lastReset = EmailDeliveryService.getLastCapturedEmail({
      to: 'user@example.com',
      type: 'reset'
    });
    assert.ok(lastReset);
    assert.equal(lastReset.token, 'reset-token-456');
    assert.equal(lastReset.url, 'http://localhost:5174/login?resetToken=reset-token-456');

    EmailDeliveryService.clearCapturedEmails();
    assert.equal(EmailDeliveryService.getCapturedEmails().length, 0);
  });

  it('dispatches via Resend SDK when RESEND_API_KEY is configured and not in capture mode', async () => {
    process.env.NODE_ENV = 'production';
    process.env.EMAIL_TRANSPORT = 'resend';
    process.env.RESEND_API_KEY = 're_test_key_123';
    process.env.RESEND_FROM_EMAIL = 'Polaris <noreply@polarisaudio.test>';
    process.env.APP_BASE_URL = 'https://polaris.example';

    const sentPayloads = [];
    EmailDeliveryService._setResendClientForTest({
      emails: {
        send: async (payload) => {
          sentPayloads.push(payload);
          return { data: { id: 'email_123' }, error: null };
        }
      }
    });

    const result = await EmailDeliveryService.sendVerificationEmail({
      to: 'engineer@polaris.example',
      name: 'Audio Engineer',
      token: 'tok-live-789'
    });

    assert.equal(result.id, 'email_123');
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].from, 'Polaris <noreply@polarisaudio.test>');
    assert.deepEqual(sentPayloads[0].to, ['engineer@polaris.example']);
    assert.match(sentPayloads[0].html, /https:\/\/polaris\.example\/verify-email\?token=tok-live-789/);
    assert.equal(EmailDeliveryService.getCapturedEmails().length, 0);
  });

  it('fails closed in production when RESEND_API_KEY is missing and propagates Resend API errors', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.EMAIL_TRANSPORT;
    delete process.env.RESEND_API_KEY;

    await assert.rejects(
      () => EmailDeliveryService.sendPasswordResetEmail({
        to: 'engineer@polaris.example',
        name: 'Audio Engineer',
        token: 'tok-fail'
      }),
      /RESEND_API_KEY/i
    );

    process.env.RESEND_API_KEY = 're_test_key_123';
    EmailDeliveryService._setResendClientForTest({
      emails: {
        send: async () => ({ data: null, error: { message: 'Invalid sender domain' } })
      }
    });

    await assert.rejects(
      () => EmailDeliveryService.sendPasswordResetEmail({
        to: 'engineer@polaris.example',
        name: 'Audio Engineer',
        token: 'tok-fail-2'
      }),
      /Invalid sender domain/
    );
  });
});

describe('Task 2.2: EmailVerificationService', () => {
  beforeEach(async () => {
    await EmailVerificationService.clearAll();
    EmailVerificationService._setNowForTest(null);
  });

  afterEach(async () => {
    EmailVerificationService._setNowForTest(null);
    await EmailVerificationService.clearAll();
  });

  it('creates pending signup, enforces single-claim consume, and rejects expired tokens (>60m)', async () => {
    let now = 1_700_000_000_000;
    EmailVerificationService._setNowForTest(() => now);

    const { token } = await EmailVerificationService.createPendingSignup({
      name: 'Pending Engineer',
      email: `pending-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      passwordHash: 'hashed-pw-1'
    });
    assert.ok(token);

    // Concurrent claim yields at most one winner
    const [claimA, claimB] = await Promise.all([
      EmailVerificationService.consumeVerificationToken(token),
      EmailVerificationService.consumeVerificationToken(token)
    ]);
    const winners = [claimA, claimB].filter(Boolean);
    assert.equal(winners.length, 1);
    assert.equal(winners[0].name, 'Pending Engineer');

    // Expiry > 60 minutes rejected
    const { token: expToken } = await EmailVerificationService.createPendingSignup({
      name: 'Expiring User',
      email: `exp-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      passwordHash: 'hashed-pw-2'
    });
    now += 60 * 60 * 1000 + 1;
    const expiredClaim = await EmailVerificationService.consumeVerificationToken(expToken);
    assert.equal(expiredClaim, null);
  });

  it('rotates verification tokens and enforces 60-second resend cooldown', async () => {
    let now = 1_700_000_000_000;
    EmailVerificationService._setNowForTest(() => now);

    const email = `rotate-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const first = await EmailVerificationService.createPendingSignup({
      name: 'Rotate Tester',
      email,
      passwordHash: 'hash-1'
    });

    // Immediate resend triggers 429 cooldown
    await assert.rejects(
      () => EmailVerificationService.rotateVerificationToken(email),
      (err) => err.statusCode === 429
    );

    // After 60 seconds, rotation succeeds and invalidates the old token
    now += 60 * 1000;
    const rotated = await EmailVerificationService.rotateVerificationToken(email);
    assert.ok(rotated);
    assert.notEqual(rotated.token, first.token);

    assert.equal(await EmailVerificationService.consumeVerificationToken(first.token), null);
    const secondClaim = await EmailVerificationService.consumeVerificationToken(rotated.token);
    assert.ok(secondClaim);
    assert.equal(secondClaim.email, email.toLowerCase());
  });
});

describe('Task 2.3: VerifiedUserService atomicity & rollback', () => {
  beforeEach(async () => {
    await cleanupTestData();
  });

  afterEach(async () => {
    await cleanupTestData();
  });

  it('creates User, Wallet (5 tokens), +5 WELCOME_GRANT, and optional AuthAccount atomically, rolling back on failure', async () => {
    const email = `verified-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const created = await createVerifiedUserWithWelcomeGrant(prisma, {
      name: 'OAuth Ready User',
      email,
      passwordHash: null,
      authAccount: {
        provider: 'google',
        providerAccountId: `google-sub-${Date.now()}`
      }
    });

    assert.equal(created.user.passwordHash, null);
    assert.ok(created.user.emailVerifiedAt instanceof Date);
    assert.equal(created.wallet.balance, 5);
    assert.equal(created.authAccount.provider, 'google');

    const failEmail = `rollback-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    await assert.rejects(
      () => prisma.$transaction(async (tx) => {
        const res = await createVerifiedUserWithWelcomeGrant(tx, {
          name: 'Rollback User',
          email: failEmail,
          passwordHash: 'hash-123'
        });
        assert.ok(res.user.id);
        throw new Error('Injected post-user failure');
      }),
      /Injected post-user failure/
    );

    const leakedUser = await prisma.user.findUnique({ where: { email: failEmail } });
    assert.equal(leakedUser, null);
  });
});

describe('Tasks 2.4 & 2.5: AuthController Verification Endpoints, Null-Password Guards & Capture Inspection', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env.EMAIL_TRANSPORT = 'capture';
    EmailDeliveryService.clearCapturedEmails();
    await EmailVerificationService.clearAll();
    EmailVerificationService._setNowForTest(null);
    await cleanupTestData();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    EmailVerificationService._setNowForTest(null);
    EmailDeliveryService.clearCapturedEmails();
    await EmailVerificationService.clearAll();
    await cleanupTestData();
  });

  it('enforces 429 cooldown on resend-verification and handles invalid/unknown verify-email tokens cleanly', async () => {
    let now = 1_700_000_000_000;
    EmailVerificationService._setNowForTest(() => now);

    const email = `resend-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Resend User', email, password: 'ValidPassword123!' });
    assert.equal(regRes.status, 202);

    const cooldownRes = await request(app)
      .post('/api/v1/auth/resend-verification')
      .send({ email });
    assert.equal(cooldownRes.status, 429);
    assert.equal(Number.isInteger(cooldownRes.body.retryAfterSeconds), true);
    assert.equal(cooldownRes.headers['retry-after'], String(cooldownRes.body.retryAfterSeconds));

    // Duplicate POST /register while inside cooldown must also enforce 429
    const duplicateRegCooldown = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Resend User', email, password: 'ValidPassword123!' });
    assert.equal(duplicateRegCooldown.status, 429);
    assert.equal(Number.isInteger(duplicateRegCooldown.body.retryAfterSeconds), true);

    now += 60 * 1000;
    const resendOk = await request(app)
      .post('/api/v1/auth/resend-verification')
      .send({ email });
    assert.equal(resendOk.status, 200);

    const badVerify = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: 'bad-token' });
    assert.equal(badVerify.status, 400);

    // Non-pending email returns the exact same HTTP 200 message without enumerating pending state
    const unknownResend = await request(app)
      .post('/api/v1/auth/resend-verification')
      .send({ email: `ghost-${Date.now()}${TEST_EMAIL_DOMAIN}` });
    assert.equal(unknownResend.status, 200);
    assert.equal(unknownResend.body.message, resendOk.body.message);

    // Reserved guest emails cannot be registered even before DB seeding
    const guestRegRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Fake Guest', email: 'guest@polaris.audio', password: 'ValidPassword123!' });
    assert.equal(guestRegRes.status, 409);

    const isolatedGuestRegRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Fake Isolated Guest', email: 'someone@guest.polaris.audio', password: 'ValidPassword123!' });
    assert.equal(isolatedGuestRegRes.status, 409);
  });

  it('guards login and change-password safely when user.passwordHash is null (OAuth-ready)', async () => {
    const email = `oauth-only-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    const created = await createVerifiedUserWithWelcomeGrant(prisma, {
      name: 'Google OAuth User',
      email,
      passwordHash: null,
      authAccount: { provider: 'google', providerAccountId: `g-${Date.now()}` }
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'SomePassword123!' });
    assert.equal(loginRes.status, 400);
    assert.match(loginRes.body.error, /penyedia|kata sandi/i);

    const token = jwt.sign(
      { userId: created.user.id, role: created.user.role, authTime: Date.now() },
      process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
      { expiresIn: '1h' }
    );

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.hasPassword, false);
    assert.equal(meRes.body.user.emailVerified, true);

    const changePwRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({
        currentPassword: 'AnyOldPassword1!',
        newPassword: 'BrandNewPassword1!',
        confirmPassword: 'BrandNewPassword1!'
      });
    assert.equal(changePwRes.status, 400);
    assert.match(changePwRes.body.error, /belum memiliki kata sandi/i);
  });

  it('exposes test-outbox only in non-production capture mode and returns 404 in production or resend mode', async () => {
    const email = `outbox-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Outbox Tester', email, password: 'ValidPassword123!' });

    const outboxRes = await request(app)
      .get(`/api/v1/auth/test-outbox?to=${encodeURIComponent(email)}&type=verification`);
    assert.equal(outboxRes.status, 200);
    assert.ok(outboxRes.body.latest?.token);

    process.env.NODE_ENV = 'production';
    const prodRes = await request(app).get('/api/v1/auth/test-outbox');
    assert.equal(prodRes.status, 404);

    process.env.NODE_ENV = 'test';
    delete process.env.EMAIL_TRANSPORT;
    const unsetTransportRes = await request(app).get('/api/v1/auth/test-outbox');
    assert.equal(unsetTransportRes.status, 404);

    process.env.EMAIL_TRANSPORT = 'resend';
    const resendModeRes = await request(app).get('/api/v1/auth/test-outbox');
    assert.equal(resendModeRes.status, 404);
  });

  it('rolls back pending signup cooldown if initial email delivery fails', async () => {
    const email = `rollback-${Date.now()}${TEST_EMAIL_DOMAIN}`;
    process.env.EMAIL_TRANSPORT = 'resend';
    process.env.RESEND_API_KEY = 're_test_rollback_123';
    EmailDeliveryService._setResendClientForTest({
      emails: {
        send: async () => ({ data: null, error: { message: 'Temporary outage' } })
      }
    });

    const failedReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Rollback Tester', email, password: 'ValidPassword123!' });
    assert.equal(failedReg.status, 500);

    // Switch back to capture mode and retry immediately: must NOT be stuck with 429
    process.env.EMAIL_TRANSPORT = 'capture';
    EmailDeliveryService._setResendClientForTest(null);
    const retryReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Rollback Tester', email, password: 'ValidPassword123!' });
    assert.equal(retryReg.status, 202);
  });

  after(async () => {
    await cleanupTestData();
    if (redis.status === 'ready' || redis.status === 'connecting') {
      await redis.quit().catch(() => redis.disconnect());
    }
    await prisma.$disconnect();
  });
});
