import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js';
import { EmailVerificationService } from '../src/services/emailVerificationService.js';
import { createTestUser, cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

describe('Phase T1: Auth, User Security & Guest Session (UC-01, UC-02, UC-04, UC-05)', () => {
  let baselineFixture;

  before(async () => {
    await cleanupTestData();
    await EmailVerificationService.clearAll();
    EmailDeliveryService.clearCapturedEmails();
    // Hermetic baseline fixture for testing existing-account negative cases (wrong password, duplicates)
    baselineFixture = await createTestUser({
      name: 'Baseline Security User',
      email: `baseline-auth-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'SecurePassword2026!'
    });
  });

  after(async () => {
    await EmailVerificationService.clearAll();
    EmailDeliveryService.clearCapturedEmails();
    await cleanupTestData();
  });

  // ==========================================
  // SECTION 1: NEGATIVE & VALIDATION TESTS FIRST
  // ==========================================
  describe('1. Negative & Validation Tests (Happy Path Last Principle)', () => {
    it('NV-01: harus menolak registrasi dengan body kosong (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({});

      assert.equal(res.status, 400);
      assert.match(res.body.error, /wajib diisi/i);
    });

    it('NV-02: harus menolak registrasi jika kolom email tidak disertakan (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Anonymous User',
          password: 'ValidPassword123'
        });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /wajib diisi/i);
    });

    it('NV-03: harus menolak registrasi kata sandi pendek < 8 karakter (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Short Password Tester',
          email: `shortpass-${Date.now()}${TEST_EMAIL_DOMAIN}`,
          password: 'Pass1'
        });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /minimal 8 karakter/i);
    });

    it('NV-04: harus menolak registrasi kata sandi tanpa kombinasi angka (400 Bad Request)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Alpha Only Tester',
          email: `alphaonly-${Date.now()}${TEST_EMAIL_DOMAIN}`,
          password: 'OnlyLettersPassword'
        });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /kombinasi huruf serta angka/i);
    });

    it('NV-05: harus menolak login dengan email yang tidak terdaftar (401 Unauthorized)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: `nonexistent-${Date.now()}@polaris-test.local`,
          password: 'AnyPassword123'
        });

      assert.equal(res.status, 401);
      assert.match(res.body.error, /tidak valid/i);
    });

    it('NV-06: harus menolak login dengan kata sandi yang salah pada akun terdaftar (401 Unauthorized)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: baselineFixture.user.email,
          password: 'WrongPasswordMismatch999!'
        });

      assert.equal(res.status, 401);
      assert.match(res.body.error, /tidak valid/i);
    });

    it('NV-07: harus menolak akses rute terproteksi (/api/v1/auth/me) tanpa header Authorization (401)', async () => {
      const res = await request(app).get('/api/v1/auth/me');

      assert.equal(res.status, 401);
      assert.match(res.body.error, /token tidak disertakan/i);
    });

    it('NV-08: harus menolak akses dengan token JWT bertanda-tangan palsu/tampered (401)', async () => {
      const tamperedToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiJmYWtlLWlkIn0.invalid_signature_here';

      const res = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${tamperedToken}`);

      assert.equal(res.status, 401);
      assert.match(res.body.error, /token tidak valid/i);
    });
  });

  // ==========================================
  // SECTION 2: EDGE & SECURITY BOUNDARY CASES
  // ==========================================
  describe('2. Edge & Security Boundary Cases', () => {
    it('ED-01: harus menolak registrasi duplikat dengan email yang sudah ada (409 Conflict)', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          name: 'Duplicate Register Attempt',
          email: baselineFixture.user.email,
          password: 'AnotherValidPass123'
        });

      assert.equal(res.status, 409);
      assert.match(res.body.error, /sudah terdaftar/i);
    });

    it('ED-02: harus menolak perubahan nama profil dengan string kosong atau spasi saja (400)', async () => {
      // Login fixture first to obtain valid token
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: baselineFixture.user.email,
          password: baselineFixture.rawPassword
        });

      const token = loginRes.body.token;

      const res = await request(app)
        .put('/api/v1/auth/profile')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: '    ' });

      assert.equal(res.status, 400);
      assert.match(res.body.error, /nama lengkap wajib diisi/i);
    });

    it('ED-03: harus menerbitkan sesi Tamu instan terisolasi per pengunjung dengan jatah saldo demo 3 token', async () => {
      const resA = await request(app).post('/api/v1/auth/guest-session');
      const resB = await request(app).post('/api/v1/auth/guest-session');

      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      assert.ok(resA.body.token);
      assert.ok(resB.body.token);
      assert.equal(resA.body.user.isGuest, true);
      assert.equal(resB.body.user.isGuest, true);
      assert.match(resA.body.user.email, /^guest-[0-9a-f-]+@guest\.polaris\.audio$/);
      assert.match(resB.body.user.email, /^guest-[0-9a-f-]+@guest\.polaris\.audio$/);
      assert.notEqual(resA.body.user.id, resB.body.user.id);
      assert.notEqual(resA.body.user.email, resB.body.user.email);
      assert.equal(resA.body.wallet.balance, 3);
      assert.equal(resB.body.wallet.balance, 3);

      // Guest A creates a session; Guest B must not see or access it
      const initRes = await request(app)
        .post('/api/v1/sessions/upload-init')
        .set('Authorization', `Bearer ${resA.body.token}`)
        .send({
          title: 'Guest A Private Mix',
          files: [{ name: 'kick.wav', fileName: 'kick.wav', size: 1024, type: 'audio/wav' }]
        });
      assert.equal(initRes.status, 201);
      const guestASessionId = initRes.body.session.id;

      const listB = await request(app)
        .get('/api/v1/sessions')
        .set('Authorization', `Bearer ${resB.body.token}`);
      assert.equal(listB.status, 200);
      assert.equal(listB.body.sessions.some((s) => s.id === guestASessionId), false);

      const getB = await request(app)
        .get(`/api/v1/sessions/${guestASessionId}`)
        .set('Authorization', `Bearer ${resB.body.token}`);
      assert.ok(getB.status === 403 || getB.status === 404);
    });
  });

  // ==========================================
  // SECTION 3: HAPPY PATH VERIFICATION LAST
  // ==========================================
  describe('3. Happy Path Functional Verification (Last)', () => {
    const validRegistrationData = {
      name: 'Dr. Mix Master',
      email: `valid-engineer-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'ProAudio2026Master!'
    };

    let registeredJwtToken;

    it('HP-01: registrasi mengantrekan verifikasi email (202) lalu verify-email mengaktifkan akun dan memberi 5 token selamat datang', async () => {
      EmailDeliveryService.clearCapturedEmails();

      const res = await request(app)
        .post('/api/v1/auth/register')
        .send(validRegistrationData);

      assert.equal(res.status, 202);
      assert.equal(res.body.requiresVerification, true);
      assert.equal(res.body.email, validRegistrationData.email.toLowerCase());
      assert.equal(res.body.token, undefined);

      // Before clicking verification link, user MUST NOT exist in PostgreSQL
      const userBeforeVerify = await prisma.user.findUnique({
        where: { email: validRegistrationData.email.toLowerCase() }
      });
      assert.equal(userBeforeVerify, null);

      const captured = EmailDeliveryService.getLastCapturedEmail({
        to: validRegistrationData.email.toLowerCase(),
        type: 'verification'
      });
      assert.ok(captured?.token, 'Verification email token should be captured in test outbox');

      const verifyRes = await request(app)
        .post('/api/v1/auth/verify-email')
        .send({ token: captured.token });

      assert.equal(verifyRes.status, 200);
      assert.ok(verifyRes.body.token);
      assert.equal(verifyRes.body.user.name, validRegistrationData.name);
      assert.equal(verifyRes.body.user.email, validRegistrationData.email.toLowerCase());
      assert.equal(verifyRes.body.user.emailVerified, true);
      assert.equal(verifyRes.body.user.hasPassword, true);
      assert.equal(verifyRes.body.wallet.balance, 5);

      registeredJwtToken = verifyRes.body.token;

      // Token replay MUST fail cleanly
      const replayRes = await request(app)
        .post('/api/v1/auth/verify-email')
        .send({ token: captured.token });
      assert.equal(replayRes.status, 400);

      // Verifikasi di database: kata sandi tidak boleh tersimpan dalam plain text
      const dbUser = await prisma.user.findUnique({
        where: { email: validRegistrationData.email.toLowerCase() },
        include: { wallet: true, transactions: true }
      });

      assert.ok(dbUser);
      assert.ok(dbUser.emailVerifiedAt);
      assert.notEqual(dbUser.passwordHash, validRegistrationData.password);
      assert.ok(dbUser.passwordHash.startsWith('$2')); // bcrypt prefix
      assert.equal(dbUser.wallet.balance, 5);
      assert.equal(dbUser.transactions.length, 1);
      assert.equal(dbUser.transactions[0].type, 'WELCOME_GRANT');
      assert.equal(dbUser.transactions[0].amount, 5);
    });

    it('HP-02: harus berhasil login dengan kredensial yang sah dan mengembalikan JWT token', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({
          email: validRegistrationData.email,
          password: validRegistrationData.password
        });

      assert.equal(res.status, 200);
      assert.equal(res.body.message, 'Login berhasil');
      assert.ok(res.body.token);
      assert.equal(res.body.user.email, validRegistrationData.email);
      assert.equal(res.body.wallet.balance, 5);
    });

    it('HP-03: harus dapat mengakses profil pengguna terotentikasi (/api/v1/auth/me) menggunakan JWT token sah', async () => {
      const res = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${registeredJwtToken}`);

      assert.equal(res.status, 200);
      assert.equal(res.body.user.email, validRegistrationData.email);
      assert.equal(res.body.user.name, validRegistrationData.name);
      assert.equal(res.body.wallet.balance, 5);
    });

    it('HP-04: harus berhasil memperbarui nama profil pengguna terotentikasi (UC-04)', async () => {
      const updatedName = 'Chief Engineer Polaris';

      const res = await request(app)
        .put('/api/v1/auth/profile')
        .set('Authorization', `Bearer ${registeredJwtToken}`)
        .send({ name: updatedName });

      assert.equal(res.status, 200);
      assert.equal(res.body.message, 'Profil berhasil diperbarui');
      assert.equal(res.body.user.name, updatedName);

      // Verifikasi di basis data
      const dbCheck = await prisma.user.findUnique({
        where: { email: validRegistrationData.email }
      });
      assert.equal(dbCheck.name, updatedName);
    });
  });
});
