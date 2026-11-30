import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import TokenRevocationService from '../src/services/tokenRevocationService.js';
import { getJwtSecret } from '../src/config/jwt.js';

describe('Wave 2 API perimeter: CORS, Socket.IO auth, security headers, and production sanitization', () => {
  it('sets helmet security headers and disables x-powered-by', async () => {
    const res = await request(app).get('/api/v1/auth/providers');
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['x-frame-options']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  it('enforces strict CORS origin allowlist across dev and production environments', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllowed = process.env.ALLOWED_ORIGINS;
    const prevClient = process.env.CLIENT_URL;
    const origConnect = redis.connect;
    try {
      process.env.NODE_ENV = 'production';
      process.env.ALLOWED_ORIGINS = 'https://studio.polaris.audio';
      process.env.CLIENT_URL = 'https://studio.polaris.audio';
      redis.connect = async () => {};

      const allowed = await request(app)
        .get('/api/v1/auth/providers')
        .set('Origin', 'https://studio.polaris.audio');
      assert.equal(allowed.headers['access-control-allow-origin'], 'https://studio.polaris.audio');

      const rejectedEvil = await request(app)
        .get('/api/v1/auth/providers')
        .set('Origin', 'https://evil.example');
      assert.equal(rejectedEvil.headers['access-control-allow-origin'], undefined);

      const rejectedLocalhostInProd = await request(app)
        .get('/api/v1/auth/providers')
        .set('Origin', 'http://localhost:5174');
      assert.equal(rejectedLocalhostInProd.headers['access-control-allow-origin'], undefined);
    } finally {
      redis.connect = origConnect;
      process.env.NODE_ENV = prevEnv;
      if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGINS;
      else process.env.ALLOWED_ORIGINS = prevAllowed;
      if (prevClient === undefined) delete process.env.CLIENT_URL;
      else process.env.CLIENT_URL = prevClient;
    }
  });

  it('sanitizes /api/health errors in NODE_ENV=production without leaking internal exception messages', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origQueryRaw = prisma.$queryRaw;
    const origPing = redis.ping;
    const origStatus = redis.status;

    try {
      process.env.NODE_ENV = 'production';
      prisma.$queryRaw = async () => {
        throw new Error('SECRET_DB_DSN_CREDENTIALS_LEAK');
      };
      redis.status = 'ready';
      redis.ping = async () => {
        throw new Error('SECRET_REDIS_HOST_LEAK');
      };

      const res = await request(app).get('/api/health');
      assert.equal(res.status, 503);
      assert.equal(res.body.services.database, 'DISCONNECTED');
      assert.equal(res.body.services.redis, 'DISCONNECTED');
      assert.equal(JSON.stringify(res.body).includes('SECRET_'), false);

      // Verify global error handler hides 5xx details in production while keeping 4xx client messages
      const { globalErrorHandler } = await import('../src/app.js');
      const rec = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
      const origErrLog = console.error;
      console.error = () => {};
      try {
        const res500 = rec();
        globalErrorHandler(new Error('INTERNAL_SQL_SYNTAX_LEAK'), {}, res500, () => {});
        assert.equal(res500.statusCode, 500);
        assert.equal(res500.body.error, 'Terjadi kesalahan pada server');

        const err400 = new Error('Input tidak valid');
        err400.statusCode = 400;
        const res400 = rec();
        globalErrorHandler(err400, {}, res400, () => {});
        assert.equal(res400.statusCode, 400);
        assert.equal(res400.body.error, 'Input tidak valid');
      } finally {
        console.error = origErrLog;
      }
    } finally {
      process.env.NODE_ENV = prevEnv;
      prisma.$queryRaw = origQueryRaw;
      redis.ping = origPing;
      redis.status = origStatus;
    }
  });

  it('authenticates Socket.IO handshakes via JWT, active user status, and token revocation', async () => {
    const { authenticateSocket } = await import('../src/server.js');
    assert.equal(typeof authenticateSocket, 'function');

    // Missing token
    await new Promise((resolve) => {
      authenticateSocket({ handshake: { auth: {}, headers: {} } }, (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Unauthorized/i);
        resolve();
      });
    });

    // Forged JWT
    await new Promise((resolve) => {
      authenticateSocket({ handshake: { auth: { token: 'forged.jwt.token' }, headers: {} } }, (err) => {
        assert.ok(err instanceof Error);
        resolve();
      });
    });

    // Suspended and valid user checks
    const origFindUnique = prisma.user.findUnique;
    const origIsRevoked = TokenRevocationService.isTokenRevoked;
    try {
      const validToken = jwt.sign(
        { userId: 'sock-user-1', role: 'AUDIO_ENGINEER', authTime: Date.now() },
        getJwtSecret()
      );

      prisma.user.findUnique = async () => ({
        id: 'sock-user-1',
        email: 'sock@example.test',
        role: 'AUDIO_ENGINEER',
        status: 'SUSPENDED'
      });
      await new Promise((resolve) => {
        authenticateSocket({ handshake: { auth: { token: validToken }, headers: {} } }, (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /ditangguhkan/i);
          resolve();
        });
      });

      prisma.user.findUnique = async () => ({
        id: 'sock-user-1',
        email: 'sock@example.test',
        role: 'AUDIO_ENGINEER',
        status: 'ACTIVE'
      });
      TokenRevocationService.isTokenRevoked = async () => true;
      await new Promise((resolve) => {
        authenticateSocket({ handshake: { auth: { token: validToken }, headers: {} } }, (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /kedaluwarsa/i);
          resolve();
        });
      });

      TokenRevocationService.isTokenRevoked = async () => false;
      const socket = { handshake: { auth: {}, headers: { authorization: `Bearer ${validToken}` } } };
      await new Promise((resolve) => {
        authenticateSocket(socket, (err) => {
          assert.equal(err, undefined);
          assert.equal(socket.user.id, 'sock-user-1');
          assert.equal(socket.user.isGuest, false);
          resolve();
        });
      });
    } finally {
      prisma.user.findUnique = origFindUnique;
      TokenRevocationService.isTokenRevoked = origIsRevoked;
    }
  });

  it('enforces IP rate limits on guest-session, forgot-password, and login plus silent per-email forgot-password cooldown', async () => {
    const { clearAllRateLimitStores } = await import('../src/middlewares/rateLimit.js');
    const { EmailDeliveryService } = await import('../src/services/emailDeliveryService.js');
    const prevRateTest = process.env.ENABLE_RATE_LIMIT_IN_TESTS;
    process.env.ENABLE_RATE_LIMIT_IN_TESTS = '1';
    clearAllRateLimitStores();
    EmailDeliveryService.clearCapturedEmails();

    const createdGuestEmails = [];
    const origFindUnique = prisma.user.findUnique;
    const origTx = prisma.$transaction;
    try {
      // 1. guest-session limited to 5 req / 15 min per IP
      prisma.$transaction = async (cb) =>
        cb({
          user: { create: async ({ data }) => (createdGuestEmails.push(data.email), { id: `g-${createdGuestEmails.length}`, ...data }) },
          wallet: { create: async () => ({ id: 'w-g', balance: 3 }) },
          tokenTransaction: { create: async () => ({}) }
        });

      for (let i = 0; i < 5; i++) {
        const okRes = await request(app)
          .post('/api/v1/auth/guest-session')
          .set('X-Forwarded-For', '203.0.113.81');
        assert.equal(okRes.status, 200);
      }
      const throttledGuest = await request(app)
        .post('/api/v1/auth/guest-session')
        .set('X-Forwarded-For', '203.0.113.81');
      assert.equal(throttledGuest.status, 429);
      assert.ok(throttledGuest.headers['retry-after']);

      // 2. forgot-password limited to 5 req / 15 min per IP + silent per-email cooldown (1 email per 60s)
      prisma.user.findUnique = async ({ where }) => ({
        id: 'fp-u1',
        name: 'FP User',
        email: where.email,
        status: 'ACTIVE'
      });
      for (let i = 0; i < 5; i++) {
        const okFp = await request(app)
          .post('/api/v1/auth/forgot-password')
          .set('X-Forwarded-For', '203.0.113.82')
          .send({ email: 'cooldown-target@example.test' });
        assert.equal(okFp.status, 200);
      }
      assert.equal(EmailDeliveryService.getCapturedEmails({ to: 'cooldown-target@example.test' }).length, 1);

      const throttledFp = await request(app)
        .post('/api/v1/auth/forgot-password')
        .set('X-Forwarded-For', '203.0.113.82')
        .send({ email: 'another@example.test' });
      assert.equal(throttledFp.status, 429);

      // 3. credential stuffing across 20 distinct emails from one IP throttles the 21st request
      prisma.user.findUnique = async () => null;
      for (let i = 0; i < 20; i++) {
        const res = await request(app)
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', '203.0.113.83')
          .send({ email: `stuff-${i}@example.test`, password: 'WrongPassword1!' });
        assert.equal(res.status, 401);
      }
      const stuffed429 = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '203.0.113.83')
        .send({ email: 'stuff-21@example.test', password: 'WrongPassword1!' });
      assert.equal(stuffed429.status, 429);
    } finally {
      if (prevRateTest === undefined) delete process.env.ENABLE_RATE_LIMIT_IN_TESTS;
      else process.env.ENABLE_RATE_LIMIT_IN_TESTS = prevRateTest;
      clearAllRateLimitStores();
      EmailDeliveryService.clearCapturedEmails();
      prisma.user.findUnique = origFindUnique;
      prisma.$transaction = origTx;
    }
  });

  it('prevents IP spoofing via CF-Connecting-IP and leftmost X-Forwarded-For, separates polling limits, and enforces live Socket.IO + 5xx sanitization', async () => {
    const { clearAllRateLimitStores } = await import('../src/middlewares/rateLimit.js');
    const { createDiskUploadMiddleware, UPLOAD_TEMP_DIR } = await import('../src/middlewares/upload.js');
    const express = (await import('express')).default;
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const http = await import('node:http');
    const { io } = await import('../src/server.js');
    const { SessionController } = await import('../src/controllers/sessionController.js');
    const { WorkbenchController } = await import('../src/controllers/workbenchController.js');
    const { SessionService } = await import('../src/services/sessionService.js');
    const { WorkbenchService } = await import('../src/services/workbenchService.js');

    const prevRateTest = process.env.ENABLE_RATE_LIMIT_IN_TESTS;
    const prevEnv = process.env.NODE_ENV;
    process.env.ENABLE_RATE_LIMIT_IN_TESTS = '1';
    clearAllRateLimitStores();

    const origTx = prisma.$transaction;
    const origFindUnique = prisma.user.findUnique;
    const origGetStatus = WorkbenchService.getJobStatus;
    try {
      // 1. Spoofing CF-Connecting-IP or prepending spoofed X-Forwarded-For MUST NOT bypass rate limit
      prisma.$transaction = async (cb) =>
        cb({
          user: { create: async ({ data }) => ({ id: 'g-spoof', ...data }) },
          wallet: { create: async () => ({ id: 'w-spoof', balance: 3 }) },
          tokenTransaction: { create: async () => ({}) }
        });

      for (let i = 0; i < 5; i++) {
        const res = await request(app)
          .post('/api/v1/auth/guest-session')
          .set('CF-Connecting-IP', `198.51.100.${10 + i}`)
          .set('X-Forwarded-For', `198.51.100.${50 + i}, 203.0.113.99`);
        assert.equal(res.status, 200);
      }
      const blockedSpoof = await request(app)
        .post('/api/v1/auth/guest-session')
        .set('CF-Connecting-IP', '198.51.100.250')
        .set('X-Forwarded-For', '198.51.100.251, 203.0.113.99');
      assert.equal(blockedSpoof.status, 429);

      // 2. Polling endpoints do not get starved by globalApiLimiter 300/15m cap
      prisma.user.findUnique = async () => ({
        id: 'poll-user-1',
        email: 'poll@example.test',
        role: 'AUDIO_ENGINEER',
        status: 'ACTIVE'
      });
      WorkbenchService.getJobStatus = async () => ({ jobId: 'j-poll', status: 'PROCESSING', progress: 50 });
      const pollToken = jwt.sign({ userId: 'poll-user-1', role: 'AUDIO_ENGINEER', authTime: Date.now() }, getJwtSecret());
      for (let i = 0; i < 305; i++) {
        const pollRes = await request(app)
          .get('/api/v1/workbench/jobs/j-poll')
          .set('X-Forwarded-For', '203.0.113.105')
          .set('Authorization', `Bearer ${pollToken}`);
        assert.equal(pollRes.status, 200);
      }

      // 3. /register, /resend-verification, /reset-password enforce per-IP rate limits (10 / 15m)
      for (const [endpoint, payload] of [
        ['/api/v1/auth/register', { name: '', email: 'bad' }],
        ['/api/v1/auth/resend-verification', { email: 'bad' }],
        ['/api/v1/auth/reset-password', { token: '' }]
      ]) {
        const ip = `203.0.113.${endpoint.length}`;
        for (let i = 0; i < 10; i++) {
          const r = await request(app).post(endpoint).set('X-Forwarded-For', ip).send(payload);
          assert.equal(r.status, 400);
        }
        const throttled = await request(app).post(endpoint).set('X-Forwarded-For', ip).send(payload);
        assert.equal(throttled.status, 429);
      }

      // 4. Streaming bounded disk upload aborts cumulative > maxTotalSizeBytes mid-stream and leaves 0 orphan files
      const beforeUploadFiles = await fs.readdir(UPLOAD_TEMP_DIR).catch(() => []);
      const uploadTestApp = express();
      uploadTestApp.post(
        '/upload',
        createDiskUploadMiddleware({
          mode: 'array',
          fieldName: 'files',
          maxFiles: 5,
          maxFileSizeBytes: 10000,
          maxTotalSizeBytes: 4000,
          totalSizeErrorMessage: 'Total ukuran unggahan melebihi batas maksimal test'
        }),
        (_req, res) => res.status(200).json({ ok: true })
      );
      const streamRes = await request(uploadTestApp)
        .post('/upload')
        .attach('files', Buffer.alloc(3000, 1), 'a.wav')
        .attach('files', Buffer.alloc(3000, 2), 'b.wav');
      assert.equal(streamRes.status, 400);
      await new Promise((r) => setTimeout(r, 40));
      const afterUploadFiles = await fs.readdir(UPLOAD_TEMP_DIR).catch(() => []);
      assert.equal(afterUploadFiles.length, beforeUploadFiles.length);

      // 5. Production 5xx sanitization in SessionController and WorkbenchController
      process.env.NODE_ENV = 'production';
      const origList = SessionService.getUserSessions;
      const origGetSplitZip = WorkbenchService.downloadSplitZip;
      const rec = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
      const origErr = console.error;
      console.error = () => {};
      try {
        SessionService.getUserSessions = async () => { throw new Error('LEAK_PRISMA_HOST_SECRET'); };
        const sRes = rec();
        await SessionController.listSessions({ user: { id: 'u1' } }, sRes);
        assert.equal(sRes.statusCode, 500);
        assert.equal(JSON.stringify(sRes.body).includes('LEAK_'), false);

        WorkbenchService.downloadSplitZip = async () => { throw new Error('LEAK_MINIO_ENDPOINT_SECRET'); };
        const wRes = rec();
        await WorkbenchController.downloadSplitZip({ params: { splitId: 's1' }, user: { id: 'u1' } }, wRes);
        assert.equal(wRes.statusCode, 500);
        assert.equal(JSON.stringify(wRes.body).includes('LEAK_'), false);
      } finally {
        console.error = origErr;
        SessionService.getUserSessions = origList;
        WorkbenchService.downloadSplitZip = origGetSplitZip;
      }

      // 6. Live Socket.IO server CORS & JWT handshake rejection over HTTP Engine.IO polling
      process.env.NODE_ENV = prevEnv;
      const liveServer = http.createServer(app);
      io.attach(liveServer);
      await new Promise((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
      const port = liveServer.address().port;
      try {
        const evilOriginRes = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, {
          headers: { Origin: 'https://evil.example' }
        });
        assert.equal(evilOriginRes.headers.get('access-control-allow-origin'), null);

        const allowedHandshakeOpen = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, {
          headers: { Origin: 'http://localhost:5174' }
        });
        assert.equal(allowedHandshakeOpen.headers.get('access-control-allow-origin'), 'http://localhost:5174');
        const openBody = await allowedHandshakeOpen.text();
        const sidMatch = openBody.match(/"sid":"([^"]+)"/);
        assert.ok(sidMatch?.[1]);

        // Send Engine.IO namespace connect packet WITHOUT auth token -> expect Socket.IO auth error packet (44...)
        await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sidMatch[1]}`, {
          method: 'POST',
          body: '40'
        });
        const pollErr = await (await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sidMatch[1]}`)).text();
        assert.match(pollErr, /44\{.*"message":"Unauthorized/);

        // Authenticated connections auto-join user:<id> rooms and enforce per-user isolation
        const { emitToUser } = await import('../src/server.js');
        prisma.user.findUnique = async ({ where }) => ({
          id: where.id,
          email: `${where.id}@example.test`,
          role: 'AUDIO_ENGINEER',
          status: 'ACTIVE'
        });
        const connectAuthedPolling = async (userId) => {
          const jwtToken = jwt.sign({ userId, role: 'AUDIO_ENGINEER', authTime: Date.now() }, getJwtSecret());
          const hs = await (await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`)).text();
          const sid = hs.match(/"sid":"([^"]+)"/)?.[1];
          assert.ok(sid);
          await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
            method: 'POST',
            body: `40${JSON.stringify({ token: jwtToken })}`
          });
          const connAck = await (await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sid}`)).text();
          assert.match(connAck, /^40/);
          return sid;
        };

        const sidUserA = await connectAuthedPolling('room-user-a');
        const sidUserB = await connectAuthedPolling('room-user-b');
        emitToUser('room-user-a', 'session:progress', { sessionId: 's-1', percent: 42 });
        emitToUser('room-user-b', 'session:progress', { sessionId: 's-2', percent: 99 });

        const pktA = await (await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sidUserA}`)).text();
        const pktB = await (await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling&sid=${sidUserB}`)).text();
        assert.match(pktA, /"sessionId":"s-1"/);
        assert.equal(pktA.includes('"sessionId":"s-2"'), false);
        assert.match(pktB, /"sessionId":"s-2"/);
        assert.equal(pktB.includes('"sessionId":"s-1"'), false);
      } finally {
        await new Promise((resolve) => io.close(() => liveServer.close(() => resolve())));
      }
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevRateTest === undefined) delete process.env.ENABLE_RATE_LIMIT_IN_TESTS;
      else process.env.ENABLE_RATE_LIMIT_IN_TESTS = prevRateTest;
      clearAllRateLimitStores();
      prisma.$transaction = origTx;
      prisma.user.findUnique = origFindUnique;
      WorkbenchService.getJobStatus = origGetStatus;
    }
  });
});
