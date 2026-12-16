import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { EmailVerificationService } from '../src/services/emailVerificationService.js';
import { createTestUser, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

const api = '/api/v1/auth';
const fixtureEmails = new Set();
const verificationLifetimeMs = 60 * 60 * 1000;
const invalidVerification = 'Token verifikasi tidak valid atau telah kedaluwarsa';
const invalidReset = 'Token pemulihan tidak valid atau telah kedaluwarsa';
const invalidEmail = 'Format email tidak valid';
const nameTooLong = 'Nama tidak boleh melebihi 255 karakter';
const requiredProfileName = 'Nama lengkap wajib diisi';

before(() => {
  assert.ok(
    process.env.NODE_ENV === 'test' && process.env.EMAIL_TRANSPORT === 'capture',
    'Run with NODE_ENV=test and EMAIL_TRANSPORT=capture for the local test outbox'
  );
});

after(async () => {
  if (fixtureEmails.size) {
    await prisma.user.deleteMany({ where: { email: { in: [...fixtureEmails] } } });
  }
});

function newEmail() {
  const email = `auth-boundary-${randomUUID()}${TEST_EMAIL_DOMAIN}`;
  fixtureEmails.add(email);
  return email;
}

function register(email, fields = {}) {
  return request(app).post(`${api}/register`).send({
    email,
    name: 'Boundary Engineer',
    password: 'FixturePass123',
    ...fields
  });
}

function verify(fields) {
  return request(app).post(`${api}/verify-email`).send(fields);
}

function login(email, password) {
  return request(app).post(`${api}/login`).send({ email, password });
}

function profile(accessToken, fields) {
  return request(app)
    .patch(`${api}/profile`)
    .set('Authorization', `Bearer ${accessToken}`)
    .send(fields);
}

function getMe(accessToken) {
  return request(app).get(`${api}/me`).set('Authorization', `Bearer ${accessToken}`);
}

function reset(fields) {
  return request(app).post(`${api}/reset-password`).send(fields);
}

async function capturedMessages(email, type) {
  const response = await request(app).get(`${api}/test-outbox`).query({ to: email, type });
  assert.equal(response.status, 200);
  return response.body.emails;
}

async function pendingSignup(email, fields = {}) {
  const response = await register(email, fields);
  assert.equal(response.status, 202);
  assert.equal(response.body.requiresVerification, true);
  assert.equal(response.body.email, email);
  assert.equal(response.body.token, undefined);
  assert.equal(await prisma.user.findUnique({ where: { email } }), null);

  const messages = await capturedMessages(email, 'verification');
  assert.equal(messages.length, 1);
  assert.ok(messages[0].token);
  return messages[0].token;
}

async function assertActivatedOnce(email) {
  const account = await prisma.user.findUniqueOrThrow({
    where: { email },
    include: { wallet: true, transactions: true }
  });
  assert.ok(account.emailVerifiedAt);
  assert.equal(account.wallet?.balance, 5);
  assert.deepEqual(account.transactions.map(({ type, amount }) => ({ type, amount })), [
    { type: 'WELCOME_GRANT', amount: 5 }
  ]);
}

async function signedInFixture() {
  const fixture = await createTestUser({ email: newEmail() });
  const response = await login(fixture.user.email, fixture.rawPassword);
  assert.equal(response.status, 200);
  assert.ok(response.body.token);
  return { ...fixture, accessToken: response.body.token };
}

async function resetFixture() {
  const fixture = await signedInFixture();
  const response = await request(app).post(`${api}/forgot-password`).send({ email: fixture.user.email });
  assert.equal(response.status, 200);

  const messages = await capturedMessages(fixture.user.email, 'reset');
  assert.equal(messages.length, 1);
  assert.ok(messages[0].token);
  return { ...fixture, resetToken: messages[0].token };
}

describe('POST /api/v1/auth/register', () => {
  const invalidInputs = [
    { id: '01', title: 'rejects email without an @ or domain', email: 'bukan-email-123', error: invalidEmail },
    { id: '02', title: 'rejects email with a one-letter domain', email: 'a123@b', error: invalidEmail },
    { id: '03', title: 'rejects email with an unqualified host', email: 'engineer@localhost', error: invalidEmail },
    {
      id: '04', title: 'rejects a 7-character alphanumeric password', fields: { password: 'Abc1234' },
      error: 'Kata sandi minimal 8 karakter dan harus mengandung kombinasi huruf serta angka'
    },
    { id: '05', title: 'rejects a 256-character name', fields: { name: 'A'.repeat(256) }, error: nameTooLong }
  ];

  for (const { id, title, email, fields, error } of invalidInputs) {
    it(`AUTH-REG-${id} ${title}`, async () => {
      const submittedEmail = email ?? newEmail();
      const response = await register(submittedEmail, fields);
      assert.equal(response.status, 400);
      assert.equal(response.body.error, error);
      assert.equal(await prisma.user.findUnique({ where: { email: submittedEmail } }), null);
      assert.deepEqual(await capturedMessages(submittedEmail, 'verification'), []);
    });
  }

  it('AUTH-REG-06 accepts an 8-character alphanumeric password for verification', async () => {
    await pendingSignup(newEmail(), { password: 'Abc12345' });
  });

  it('AUTH-REG-07 accepts a 255-character name for verification', async () => {
    await pendingSignup(newEmail(), { name: 'A'.repeat(255) });
  });
});

describe('POST /api/v1/auth/verify-email', () => {
  const invalidTokens = [
    { id: '01', title: 'rejects an omitted token', fields: {} },
    { id: '02', title: 'rejects a numeric token', fields: { token: 123 } },
    { id: '03', title: 'rejects an unknown token', fields: { token: '0'.repeat(64) } }
  ];

  for (const { id, title, fields } of invalidTokens) {
    it(`AUTH-VERIFY-${id} ${title}`, async () => {
      const email = newEmail();
      const token = await pendingSignup(email);
      const denied = await verify(fields);
      assert.equal(denied.status, 400);
      assert.equal(denied.body.error, invalidVerification);
      assert.equal(await prisma.user.findUnique({ where: { email } }), null);

      const accepted = await verify({ token });
      assert.equal(accepted.status, 200);
      await assertActivatedOnce(email);
    });
  }

  it('AUTH-VERIFY-04 accepts a verification token at exactly 60 minutes', async (t) => {
    const email = newEmail();
    let now = Date.now();
    EmailVerificationService._setNowForTest(() => now);
    t.after(() => EmailVerificationService._setNowForTest(null));
    const token = await pendingSignup(email);

    now += verificationLifetimeMs;
    const response = await verify({ token });
    assert.equal(response.status, 200);
    assert.ok(response.body.token);
    assert.equal(response.body.wallet.balance, 5);
    await assertActivatedOnce(email);
  });

  it('AUTH-VERIFY-05 rejects a verification token 1 ms after 60 minutes', async (t) => {
    const email = newEmail();
    let now = Date.now();
    EmailVerificationService._setNowForTest(() => now);
    t.after(() => EmailVerificationService._setNowForTest(null));
    const token = await pendingSignup(email);

    now += verificationLifetimeMs + 1;
    const response = await verify({ token });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, invalidVerification);
    assert.equal(await prisma.user.findUnique({ where: { email } }), null);
  });

  it('AUTH-VERIFY-06 rejects a previously redeemed token without granting more credit', async () => {
    const email = newEmail();
    const token = await pendingSignup(email);
    assert.equal((await verify({ token })).status, 200);

    const response = await verify({ token });
    assert.equal(response.status, 400);
    assert.equal(response.body.error, invalidVerification);
    await assertActivatedOnce(email);
  });

  it('AUTH-VERIFY-07 grants credit once when two requests submit the same token', async () => {
    const email = newEmail();
    const token = await pendingSignup(email);
    const responses = await Promise.all([verify({ token }), verify({ token })]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 400]);
    assert.equal(responses.find(({ status }) => status === 400).body.error, invalidVerification);
    await assertActivatedOnce(email);
  });
});

describe('PATCH /api/v1/auth/profile', () => {
  it('AUTH-PROFILE-01 rejects a name update without a bearer token', async () => {
    const { user, accessToken } = await signedInFixture();
    const response = await request(app).patch(`${api}/profile`).send({ name: 'Unauthenticated Change' });
    assert.equal(response.status, 401);
    assert.equal(response.body.error, 'Unauthorized: Token tidak disertakan');

    const current = await getMe(accessToken);
    assert.equal(current.status, 200);
    assert.equal(current.body.user.name, user.name);
  });

  const invalidNames = [
    { id: '02', title: 'rejects a missing profile name', fields: {}, error: requiredProfileName },
    { id: '03', title: 'rejects a whitespace-only profile name', fields: { name: '   ' }, error: requiredProfileName },
    { id: '04', title: 'rejects a numeric profile name', fields: { name: 123 }, error: 'Nama lengkap harus berupa teks' },
    { id: '05', title: 'rejects a 256-character profile name', fields: { name: 'A'.repeat(256) }, error: nameTooLong }
  ];

  for (const { id, title, fields, error } of invalidNames) {
    it(`AUTH-PROFILE-${id} ${title}`, async () => {
      const { user, accessToken } = await signedInFixture();
      const response = await profile(accessToken, fields);
      assert.equal(response.status, 400);
      assert.equal(response.body.error, error);

      const current = await getMe(accessToken);
      assert.equal(current.status, 200);
      assert.equal(current.body.user.name, user.name);
      assert.equal(current.body.user.email, user.email);
    });
  }

  it('AUTH-PROFILE-06 saves a 255-character name and leaves the account email unchanged', async () => {
    const { user, accessToken } = await signedInFixture();
    const name = 'A'.repeat(255);
    const response = await profile(accessToken, { name, email: newEmail() });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.user, { id: user.id, name, email: user.email });

    const current = await getMe(accessToken);
    assert.equal(current.status, 200);
    assert.equal(current.body.user.name, name);
    assert.equal(current.body.user.email, user.email);
  });
});

describe('POST /api/v1/auth/reset-password', () => {
  const validNewPassword = 'ReplacementPass456';
  const invalidResets = [
    {
      id: '01', title: 'rejects an unknown reset token',
      override: { token: '0'.repeat(64) }, error: invalidReset
    },
    {
      id: '02', title: 'rejects an omitted new password',
      override: { newPassword: undefined }, error: 'Kata sandi baru wajib diisi'
    },
    {
      id: '03', title: 'rejects a nonmatching password confirmation',
      override: { confirmPassword: 'OtherPassword456' }, error: 'Konfirmasi kata sandi baru tidak cocok'
    },
    {
      id: '04', title: 'rejects a 129-character replacement password',
      override: { newPassword: `A1${'a'.repeat(127)}`, confirmPassword: `A1${'a'.repeat(127)}` },
      error: 'Kata sandi baru tidak boleh melebihi 128 karakter'
    }
  ];

  for (const { id, title, override, error } of invalidResets) {
    it(`AUTH-RESET-${id} ${title}`, async () => {
      const { user, rawPassword, resetToken, accessToken } = await resetFixture();
      const denied = await reset({
        token: resetToken,
        newPassword: validNewPassword,
        confirmPassword: validNewPassword,
        ...override
      });
      assert.equal(denied.status, 400);
      assert.equal(denied.body.error, error);
      assert.equal((await getMe(accessToken)).status, 200);
      assert.equal((await login(user.email, rawPassword)).status, 200);

      const retry = await reset({ token: resetToken, newPassword: validNewPassword, confirmPassword: validNewPassword });
      assert.equal(retry.status, 200);
    });
  }

  it('AUTH-RESET-05 accepts a 128-character replacement password and revokes prior access', async () => {
    const { user, rawPassword, resetToken, accessToken } = await resetFixture();
    const newPassword = `A1${'a'.repeat(126)}`;
    const response = await reset({ token: resetToken, newPassword, confirmPassword: newPassword });
    assert.equal(response.status, 200);
    assert.equal((await getMe(accessToken)).status, 401);
    assert.equal((await login(user.email, rawPassword)).status, 401);
    assert.equal((await login(user.email, newPassword)).status, 200);
  });

  it('AUTH-RESET-06 rejects replay with a different replacement password', async () => {
    const { user, resetToken } = await resetFixture();
    const first = await reset({ token: resetToken, newPassword: validNewPassword, confirmPassword: validNewPassword });
    assert.equal(first.status, 200);

    const replayPassword = 'SecondReplacement456';
    const replay = await reset({ token: resetToken, newPassword: replayPassword, confirmPassword: replayPassword });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, invalidReset);
    assert.equal((await login(user.email, validNewPassword)).status, 200);
    assert.equal((await login(user.email, replayPassword)).status, 401);
  });
});
