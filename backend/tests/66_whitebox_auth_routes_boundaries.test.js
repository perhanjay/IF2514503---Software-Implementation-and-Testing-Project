import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import request from 'supertest';
import authRoutes from '../src/routes/authRoutes.js';
import { EmailDeliveryService } from '../src/services/emailDeliveryService.js';

const outboxPath = '/api/v1/auth/test-outbox';
const recipient = 'engineer@example.test';

function useCaptureMode(t) {
  const originalEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    EMAIL_TRANSPORT: process.env.EMAIL_TRANSPORT
  };
  process.env.NODE_ENV = 'test';
  process.env.EMAIL_TRANSPORT = 'capture';
  EmailDeliveryService.clearCapturedEmails();

  t.after(() => {
    EmailDeliveryService.clearCapturedEmails();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe('auth test outbox routes', () => {
  let server;

  before(async () => {
    const app = express();
    app.use('/api/v1/auth', authRoutes);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  after(async () => {
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('ignores a repeated filter and still applies the other scalar filter', async (t) => {
    useCaptureMode(t);
    const verification = await EmailDeliveryService.sendVerificationEmail({
      to: recipient,
      token: 'verify-engineer'
    });
    const reset = await EmailDeliveryService.sendPasswordResetEmail({
      to: recipient,
      token: 'reset-engineer'
    });
    const otherVerification = await EmailDeliveryService.sendVerificationEmail({
      to: 'other@example.test',
      token: 'verify-other'
    });

    const byType = await request(server)
      .get(outboxPath)
      .query('to=missing%40example.test&to=missing%40example.test&type=verification')
      .expect(200);
    assert.deepEqual(byType.body, {
      emails: [verification, otherVerification],
      latest: otherVerification
    });

    const byRecipient = await request(server)
      .get(outboxPath)
      .query(`to=${encodeURIComponent(recipient)}&type=reset&type=reset`)
      .expect(200);
    assert.deepEqual(byRecipient.body, { emails: [verification, reset], latest: reset });
  });

  it('returns a null latest email when the filters match no messages', async (t) => {
    useCaptureMode(t);
    await EmailDeliveryService.sendVerificationEmail({ to: recipient, token: 'verify-only' });

    await request(server)
      .get(outboxPath)
      .query({ to: recipient, type: 'reset' })
      .expect(200, { emails: [], latest: null });
  });

  it('clears captured emails only in non-production capture mode', async (t) => {
    useCaptureMode(t);
    const email = await EmailDeliveryService.sendVerificationEmail({
      to: recipient,
      token: 'verify-before-clearing'
    });

    process.env.NODE_ENV = 'production';
    await request(server).delete(outboxPath).expect(404);

    process.env.NODE_ENV = 'test';
    delete process.env.EMAIL_TRANSPORT;
    await request(server).delete(outboxPath).expect(404);

    process.env.EMAIL_TRANSPORT = ' Capture ';
    await request(server).get(outboxPath).expect(200, { emails: [email], latest: email });
    await request(server).delete(outboxPath).expect(200, { cleared: true });
    await request(server).get(outboxPath).expect(200, { emails: [], latest: null });
  });
});
