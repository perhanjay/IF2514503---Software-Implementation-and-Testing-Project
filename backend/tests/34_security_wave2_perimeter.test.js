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
    try {
      process.env.NODE_ENV = 'production';
      process.env.ALLOWED_ORIGINS = 'https://studio.polaris.audio';
      process.env.CLIENT_URL = 'https://studio.polaris.audio';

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
});
