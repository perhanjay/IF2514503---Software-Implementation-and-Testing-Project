import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import AdmZip from 'adm-zip';
import { parseBuffer } from 'music-metadata';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { BUCKET_NAME, s3Client } from '../src/config/s3.js';
import { getJwtSecret } from '../src/config/jwt.js';
import { SessionService } from '../src/services/sessionService.js';
import { WalletService } from '../src/services/walletService.js';
import { spawnPythonWorker } from '../src/services/pythonWorkerClient.js';
import { createTestUser, cleanupTestData, TEST_EMAIL_DOMAIN } from './helpers/testDb.js';

function makeWavBuffer(freq = 200, durationSec = 0.5, sampleRate = 44100, invert = false) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const bytesPerSample = 2;
  const numChannels = 1;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numSamples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const sign = invert ? -1 : 1;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const val = Math.sin(2 * Math.PI * freq * t) * sign;
    const sampleInt16 = Math.max(-32768, Math.min(32767, Math.floor(val * 20000)));
    buffer.writeInt16LE(sampleInt16, 44 + (i * blockAlign));
  }

  return buffer;
}

async function pollSessionJobUntilDone(sessionId, token, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/v1/sessions/${sessionId}/job-status`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(res.status, 200);
    if (res.body.status === 'COMPLETED' || res.body.status === 'FAILED') {
      return res.body;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for session job ${sessionId}`);
}

function readToneFrequency(audio) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], { input: audio });
  assert.equal(pcm.length, 24000 * 2, '0.5 seconds of decoded mono PCM');
  let risingCrossings = 0;
  for (let offset = 2; offset < pcm.length; offset += 2) {
    if (pcm.readInt16LE(offset - 2) <= 0 && pcm.readInt16LE(offset) > 0) {
      risingCrossings++;
    }
  }
  return risingCrossings * 2;
}

function readMeanPcm(audio) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'f32le', 'pipe:1'], { input: audio });
  assert.equal(pcm.length, 24000 * 4);
  let sum = 0;
  for (let offset = 0; offset < pcm.length; offset += 4) sum += pcm.readFloatLE(offset);
  return sum / 24000;
}

async function hashStoredObjects(keys) {
  return Promise.all(keys.map(async (Key) => {
    const { Body } = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key }));
    return createHash('sha256').update(await Body.transformToByteArray()).digest('hex');
  }));
}

async function assertStorageKeysMissing(keys) {
  for (const Key of keys) {
    await assert.rejects(
      s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key })),
      (error) => error.$metadata?.httpStatusCode === 404,
      `expected ${Key} to be absent from storage`
    );
  }
}

async function withStudioWorker(handleRequest, run) {
  const server = createServer(async (incoming, response) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const output = await handleRequest(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(output));
    } catch (error) {
      response.writeHead(422, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const priorMode = process.env.PYTHON_WORKER_MODE;
  const priorUrl = process.env.PYTHON_WORKER_URL;
  try {
    process.env.PYTHON_WORKER_MODE = 'daemon';
    process.env.PYTHON_WORKER_URL = `http://127.0.0.1:${server.address().port}`;
    return await run();
  } finally {
    if (priorMode === undefined) delete process.env.PYTHON_WORKER_MODE;
    else process.env.PYTHON_WORKER_MODE = priorMode;
    if (priorUrl === undefined) delete process.env.PYTHON_WORKER_URL;
    else process.env.PYTHON_WORKER_URL = priorUrl;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function startStudioApi(children, { failFirstRefundForUser = null } = {}) {
  const script = `
    import { once } from 'node:events';
    const refundUser = ${JSON.stringify(failFirstRefundForUser)};
    if (refundUser) {
      const { WalletService } = await import('./src/services/walletService.js');
      const credit = WalletService.creditToken;
      let refundAttempts = 0;
      WalletService.creditToken = async function (...args) {
        const [userId, , type] = args;
        const result = await credit.apply(this, args);
        if (userId === refundUser && type === 'REFUND') {
          refundAttempts += 1;
          process.send({ refundAttempt: refundAttempts, balance: result.wallet.balance, amount: result.transaction.amount });
          if (refundAttempts === 1) throw new Error('Synthetic transient failure after staging the refund');
        }
        return result;
      };
    }
    const { server } = await import('./src/server.js');
    if (!server.listening) await once(server, 'listening');
    process.send(server.address().port);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '0' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  children.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  child.once('exit', () => children.delete(child));
  const firstRefund = Promise.withResolvers();
  const refundAttempts = [];
  child.on('message', (message) => {
    if (message?.refundAttempt) {
      refundAttempts.push(message);
      firstRefund.resolve(message);
    }
  });
  const port = await Promise.race([
    once(child, 'message').then(([value]) => value),
    exited.then(([code]) => { throw new Error(`Studio API exited with ${code}: ${stderr}`); })
  ]);
  return {
    url: `http://127.0.0.1:${port}`,
    firstRefund: firstRefund.promise,
    refundAttempts,
    async stop() {
      child.kill('SIGKILL');
      await exited;
    }
  };
}

async function stopStudioApis(children) {
  await Promise.all([...children].map(async (child) => {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }));
}

async function readTerminalStudioJob(getStatus, jobId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    const poll = await getStatus();
    assert.equal(poll.status, 200, poll.text);
    latest = poll.body;
    if (latest.jobId === jobId && ['COMPLETED', 'FAILED'].includes(latest.status)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`Job ${jobId} did not reach a terminal status. Last status: ${latest?.status}`);
}

it('recovers interrupted classification and diagnosis after API restart without losing repaired audio', { timeout: 65000 }, async (t) => {
  const children = new Set();
  const fixtures = [];
  const held = new Map();
  t.after(async () => {
    await stopStudioApis(children);
    for (const { user, id, previousStatus } of fixtures) {
      if (id) {
        await prisma.session.updateMany({ where: { id, status: 'PROCESSING' }, data: { status: previousStatus } });
        await SessionService.deleteSession(id, user.id);
        await redis.del(`studio:job:${id}`);
      }
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  async function upload(api, previousStatus) {
    const { user } = await createTestUser({ balance: 7 });
    const fixture = { user, previousStatus };
    fixtures.push(fixture);
    const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
    const address = `10.${[...randomBytes(3)].join('.')}`;
    const authorize = (req) => req.set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', address);
    const zip = new AdmZip();
    zip.addFile('Tone.wav', makeWavBuffer(440, 0.5, 48000));
    const uploaded = await authorize(request(api.url).post('/api/v1/sessions/upload-direct'))
      .field('title', 'Studio analysis restart').attach('files', zip.toBuffer(), 'stems.zip');
    assert.equal(uploaded.status, 201, uploaded.text);
    const id = uploaded.body.session.id;
    fixture.id = id;
    const endpoint = `/api/v1/sessions/${id}`;
    const get = (api, action) => authorize(request(api.url).get(`${endpoint}/${action}`));
    const post = (api, action) => authorize(request(api.url).post(`${endpoint}/${action}`));
    const status = (api) => get(api, 'job-status');
    const readJob = (api, jobId, timeout) => readTerminalStudioJob(() => status(api), jobId, timeout);
    const runJob = async (api, action) => {
      const response = await post(api, action);
      assert.equal(response.status, 202, response.text);
      const result = await readJob(api, response.body.jobId);
      assert.equal(result.status, 'COMPLETED', result.error);
      return result;
    };
    assert.equal((await post(api, 'verify-integrity')).body.verificationSummary.status, 'PASSED');
    return { id, user, get, post, status, readJob, runJob };
  }

  await withStudioWorker(async ({ mode, payload }) => {
    const gate = held.get(payload.sessionId);
    if (mode === gate?.mode) {
      gate.dispatched.resolve();
      return new Promise(() => {});
    }
    return spawnPythonWorker(payload, mode);
  }, async () => {
    const original = await startStudioApi(children);
    const ready = await upload(original, 'READY');
    const repaired = await upload(original, 'REPAIRED');
    await repaired.runJob(original, 'diagnose');
    await repaired.runJob(original, 'repair-auto');
    const originalZip = await repaired.get(original, 'download?format=flac24').responseType('blob');
    assert.equal(originalZip.status, 200);
    const originalAudio = new AdmZip(originalZip.body).getEntry('FIXED_Tone.flac').getData();
    const before = await repaired.get(original, 'diagnostics');
    assert.equal(before.status, 200);

    const other = await startStudioApi(children);
    const operations = [
      { api: original, fixture: ready, action: 'classify', operation: 'CLASSIFY', sessionStatus: 'READY' },
      { api: other, fixture: repaired, action: 'diagnose', operation: 'DIAGNOSE', sessionStatus: 'REPAIRED' }
    ];
    await Promise.all(operations.map(async (item) => {
      const dispatched = Promise.withResolvers();
      held.set(item.fixture.id, { mode: `--${item.action}-stdin`, dispatched });
      const queued = await item.fixture.post(item.api, item.action);
      assert.equal(queued.status, 202, queued.text);
      item.jobId = queued.body.jobId;
      await dispatched.promise;
    }));

    for (const { api, fixture, jobId } of operations) {
      const running = await fixture.status(api === original ? other : original);
      assert.equal(running.body.jobId, jobId);
      assert.equal(running.body.status, 'PROCESSING');
    }
    await Promise.all([original.stop(), other.stop()]);
    held.clear();
    await redis.del(`studio:job:${repaired.id}`);
    const observer = await startStudioApi(children);

    await Promise.all(operations.map(async ({ fixture, jobId, operation, sessionStatus }) => {
      const failed = await fixture.readJob(observer, jobId, 40000);
      assert.equal(failed.status, 'FAILED');
      assert.equal(failed.operation, operation);
      assert.match(failed.error, /terhenti.*ulang/i);
      assert.equal(failed.session.status, sessionStatus);
    }));

    const recovered = await repaired.get(observer, 'download?format=flac24').responseType('blob');
    assert.equal(recovered.status, 200);
    const audio = new AdmZip(recovered.body).getEntry('FIXED_Tone.flac').getData();
    assert.ok(audio.equals(originalAudio), 'the archived repaired master is byte-for-byte identical');
    const saved = await repaired.get(observer, 'diagnostics');
    assert.equal(saved.body.healthScore, before.body.healthScore);
    assert.deepEqual(saved.body.tracks[0].diagnosticResult, before.body.tracks[0].diagnosticResult);

    for (const { fixture, action, jobId, sessionStatus } of operations) {
      const retry = await fixture.runJob(observer, action);
      assert.notEqual(retry.jobId, jobId);
      assert.equal(retry.session.status, sessionStatus);
      await redis.del(`studio:job:${fixture.id}`);
      const stored = (await fixture.status(observer)).body;
      assert.equal(stored.jobId, retry.jobId);
      assert.equal(stored.status, 'COMPLETED');
      if (action === 'classify') assert.deepEqual(stored.classifiedTracks, retry.classifiedTracks);
      else assert.deepEqual(stored.tracksDiagnostics, retry.tracksDiagnostics);
    }
    for (const [fixture, balance, ledger] of [
      [ready, 7, []],
      [repaired, 2, [{ type: 'DEDUCTION', amount: -5 }]]
    ]) {
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: fixture.user.id } });
      assert.equal(wallet.balance, balance);
      assert.deepEqual(await prisma.tokenTransaction.findMany({
        where: { userId: fixture.user.id, referenceId: fixture.id }, select: { type: true, amount: true }
      }), ledger);
    }
  });
});

it('recovers an interrupted Studio repair across API restarts and refunds once', { timeout: 65000 }, async (t) => {
  const children = new Set();
  const { user } = await createTestUser({ balance: 7 });
  let sessionId;
  const abandonedKeys = [];
  t.after(async () => {
    await stopStudioApis(children);
    if (sessionId) {
      await SessionService.deleteSession(sessionId, user.id);
      await redis.del(`studio:job:${sessionId}`);
    }
    for (const Key of abandonedKeys) await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key }));
    await prisma.user.delete({ where: { id: user.id } });
  });

  const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
  const fixtureIp = `10.${[...randomBytes(3)].join('.')}`;
  const authorize = (req) => req.set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', fixtureIp);
  const endpoint = () => `/api/v1/sessions/${sessionId}`;
  const post = (api, action) => authorize(request(api.url).post(`${endpoint()}/${action}`));
  const status = (api) => authorize(request(api.url).get(`${endpoint()}/job-status`));
  const readJob = (api, jobId, timeoutMs) => readTerminalStudioJob(() => status(api), jobId, timeoutMs);
  const wallet = () => prisma.wallet.findUniqueOrThrow({ where: { userId: user.id }, select: { balance: true } });
  const ledger = () => prisma.tokenTransaction.findMany({
    where: { userId: user.id, referenceId: sessionId }, orderBy: { createdAt: 'asc' }, select: { amount: true, type: true }
  });
  const staged = Promise.withResolvers();
  let firstRepair = true;
  await withStudioWorker(async ({ mode, payload }) => {
    const result = await spawnPythonWorker(payload, mode);
    if (mode === '--repair-stdin' && firstRepair) {
      firstRepair = false;
      staged.resolve(result);
      // Hold the reply so the API stops before publishing any worker output.
      return new Promise(() => {});
    }
    return result;
  }, async () => {
    const original = await startStudioApi(children);
    const input = makeWavBuffer(440, 0.5, 48000);
    const zip = new AdmZip();
    zip.addFile('Tone.wav', input);
    const upload = await authorize(request(original.url).post('/api/v1/sessions/upload-direct'))
      .field('title', 'Repair interrupted by restart').attach('files', zip.toBuffer(), 'stems.zip');
    assert.equal(upload.status, 201, upload.text);
    sessionId = upload.body.session.id;
    const rawKey = upload.body.session.tracks[0].originalStorageKey;
    assert.equal((await post(original, 'verify-integrity')).status, 200);
    const diagnosis = await post(original, 'diagnose');
    assert.equal(diagnosis.status, 202);
    assert.equal((await readJob(original, diagnosis.body.jobId)).status, 'COMPLETED');

    const queued = await post(original, 'repair-auto');
    assert.equal(queued.status, 202, queued.text);
    const { tracksRepaired } = await staged.promise;
    assert.equal(tracksRepaired.length, 1);
    abandonedKeys.push(tracksRepaired[0].repairedStorageKey, tracksRepaired[0].repairedPreviewKey);
    const interrupted = await status(original);
    assert.equal(interrupted.body.status, 'PROCESSING');
    assert.equal((await post(original, 'finalize-classification')).status, 409);
    assert.equal((await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).status, 'PROCESSING');
    assert.deepEqual(await wallet(), { balance: 2 });
    const deduction = { type: 'DEDUCTION', amount: -5 };
    assert.deepEqual(await ledger(), [deduction]);

    // Starting another replica must not interrupt a repair that still has a live lease.
    const first = await startStudioApi(children);
    assert.equal((await status(first)).body.status, 'PROCESSING');
    assert.deepEqual(await ledger(), [deduction]);
    await original.stop();

    // Two running processes can observe the same interrupted job.
    const second = await startStudioApi(children);
    const terminal = await Promise.all([first, second].map((api) => readJob(api, queued.body.jobId, 39000)));
    for (const job of terminal) {
      assert.equal(job.status, 'FAILED');
      assert.equal(job.refunded, true);
    }
    const canceled = [deduction, { type: 'REFUND', amount: 5 }];
    assert.deepEqual(await wallet(), { balance: 7 });
    assert.deepEqual(await ledger(), canceled);
    const saved = await prisma.session.findUniqueOrThrow({ where: { id: sessionId }, include: { tracks: true } });
    assert.equal(saved.status, 'READY');
    assert.equal(saved.tracks[0].repairedStorageKey, null);
    const { Body } = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: rawKey }));
    assert.deepEqual(Buffer.from(await Body.transformToByteArray()), input);

    await redis.del(`studio:job:${sessionId}`);
    const durable = await status(second);
    assert.equal(durable.body.jobId, queued.body.jobId);
    assert.equal(durable.body.status, 'FAILED');
    assert.equal(durable.body.refunded, true);
    assert.deepEqual(await ledger(), canceled);

    const retry = await post(first, 'repair-auto');
    assert.equal(retry.status, 202, retry.text);
    assert.notEqual(retry.body.jobId, queued.body.jobId);
    const completed = await readJob(first, retry.body.jobId);
    assert.equal(completed.status, 'COMPLETED');
    await redis.del(`studio:job:${sessionId}`);
    const persisted = (await status(second)).body;
    assert.equal(persisted.jobId, retry.body.jobId);
    assert.deepEqual(persisted.tracksRepaired, completed.tracksRepaired);
    const exportZip = await authorize(request(first.url).get(`${endpoint()}/download?format=flac24`)).responseType('blob');
    assert.equal(exportZip.status, 200);
    const entries = new AdmZip(exportZip.body).getEntries();
    assert.equal(entries.length, 1);
    assert.equal(readToneFrequency(entries[0].getData()), 440);
    await assertStorageKeysMissing(abandonedKeys);
    assert.deepEqual(await wallet(), { balance: 2 });
    assert.deepEqual(await ledger(), [...canceled, deduction]);
  });
});

it('retries the Studio refund after its first transaction rolls back', { timeout: 55000 }, async (t) => {
  const children = new Set();
  const { user } = await createTestUser({ balance: 7 });
  let sessionId;
  t.after(async () => {
    await stopStudioApis(children);
    if (sessionId) {
      await SessionService.deleteSession(sessionId, user.id);
      await redis.del(`studio:job:${sessionId}`);
    }
    await prisma.user.delete({ where: { id: user.id } });
  });

  const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
  const fixtureIp = `10.${[...randomBytes(3)].join('.')}`;
  const authorize = (req) => req.set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', fixtureIp);
  const getWallet = () => prisma.wallet.findUniqueOrThrow({ where: { userId: user.id }, select: { balance: true } });
  const getLedger = () => prisma.tokenTransaction.findMany({
    where: { userId: user.id, referenceId: sessionId }, orderBy: { createdAt: 'asc' }, select: { type: true, amount: true }
  });

  await withStudioWorker(({ mode, payload }) => {
    if (mode === '--repair-stdin') throw new Error('Synthetic worker failure before repair completes');
    return spawnPythonWorker(payload, mode);
  }, async () => {
    const api = await startStudioApi(children, { failFirstRefundForUser: user.id });
    const upload = await authorize(request(api.url).post('/api/v1/sessions/upload-direct'))
      .field('title', 'Refund transaction interrupted').attach('files', makeWavBuffer(440, 0.5, 48000), 'Tone.wav');
    assert.equal(upload.status, 201, upload.text);
    sessionId = upload.body.session.id;
    const endpoint = `/api/v1/sessions/${sessionId}`;
    const post = (action) => authorize(request(api.url).post(`${endpoint}/${action}`));
    const status = () => authorize(request(api.url).get(`${endpoint}/job-status`));
    assert.equal((await post('verify-integrity')).status, 200);
    const diagnosis = await post('diagnose');
    assert.equal(diagnosis.status, 202, diagnosis.text);
    assert.equal((await readTerminalStudioJob(status, diagnosis.body.jobId)).status, 'COMPLETED');

    const queued = await post('repair-auto');
    assert.equal(queued.status, 202, queued.text);
    assert.equal(queued.body.tokensCharged, 5);
    // The first attempt wrote both records inside the transaction before it threw.
    assert.deepEqual(await api.firstRefund, { refundAttempt: 1, balance: 7, amount: 5 });
    const deduction = { type: 'DEDUCTION', amount: -5 };
    assert.deepEqual(await getWallet(), { balance: 2 });
    assert.deepEqual(await getLedger(), [deduction]);
    const pending = await status();
    assert.equal(pending.status, 200);
    assert.equal(pending.body.jobId, queued.body.jobId);
    assert.equal(pending.body.status, 'PROCESSING');

    const failed = await readTerminalStudioJob(status, queued.body.jobId, 39000);
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.refunded, true);
    assert.equal(failed.session.status, 'READY');
    const expected = [deduction, { type: 'REFUND', amount: 5 }];
    assert.deepEqual(await getWallet(), { balance: 7 });
    assert.deepEqual(await getLedger(), expected);
    assert.deepEqual(api.refundAttempts, [
      { refundAttempt: 1, balance: 7, amount: 5 },
      { refundAttempt: 2, balance: 7, amount: 5 },
    ]);
    await redis.del(`studio:job:${sessionId}`);
    const persisted = await status();
    assert.equal(persisted.status, 200);
    assert.equal(persisted.body.jobId, queued.body.jobId);
    assert.equal(persisted.body.refunded, true);
    assert.deepEqual(await getLedger(), expected);
  });
});

it('fails and refunds Studio repair when the worker returns only one of two stems', { timeout: 30000 }, async (t) => {
  const { user } = await createTestUser({ balance: 7 });
  let sessionId;
  const partialKeys = [];
  t.after(async () => {
    try {
      if (sessionId) {
        await SessionService.waitForSessionJob(sessionId);
        await SessionService.deleteSession(sessionId, user.id);
        await redis.del(`studio:job:${sessionId}`);
      }
      for (const Key of partialKeys) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key }));
      }
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
  const authorize = (req) => req.set('Authorization', `Bearer ${token}`);
  const uploaded = await authorize(request(app).post('/api/v1/sessions/upload-direct'))
    .field('title', 'Incomplete repair')
    .attach('files', makeWavBuffer(440, 0.5, 48000), 'First.wav')
    .attach('files', makeWavBuffer(880, 0.5, 48000), 'Second.wav');
  assert.equal(uploaded.status, 201, uploaded.text);
  sessionId = uploaded.body.session.id;
  const endpoint = `/api/v1/sessions/${sessionId}`;
  const post = (action) => authorize(request(app).post(`${endpoint}/${action}`));
  const runJob = async (action, body) => {
    const queued = await post(action).send(body);
    assert.equal(queued.status, 202, queued.text);
    const job = await pollSessionJobUntilDone(sessionId, token);
    assert.equal(job.jobId, queued.body.jobId);
    // Repair status is persisted before storage cleanup finishes.
    await SessionService.waitForSessionJob(sessionId);
    return job;
  };
  const verification = await post('verify-integrity');
  assert.equal(verification.status, 200, verification.text);
  assert.equal(verification.body.verificationSummary.status, 'PASSED');
  const diagnosed = await runJob('diagnose');
  assert.equal(diagnosed.status, 'COMPLETED', diagnosed.error);
  assert.equal(diagnosed.tracksDiagnostics.length, 2);

  const originalKeys = uploaded.body.session.tracks.map((track) => track.originalStorageKey);
  assert.equal(originalKeys.length, 2);
  const originalHashes = await hashStoredObjects(originalKeys);
  assert.notEqual(originalHashes[0], originalHashes[1]);

  // Both stems reach storage, but the API receives only one manifest entry.
  const partialRepair = (keys) => async ({ mode, payload }) => {
    assert.equal(mode, '--repair-stdin');
    assert.equal(payload.tracks.length, 2);
    const output = await spawnPythonWorker(payload, mode);
    assert.equal(output.tracksRepaired.length, 2);
    for (const { repairedStorageKey, repairedPreviewKey } of output.tracksRepaired) {
      keys.push(repairedStorageKey, repairedPreviewKey);
    }
    for (const Key of keys) {
      const object = await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key }));
      assert.ok(object.ContentLength > 0, Key);
    }
    return { ...output, tracksRepaired: output.tracksRepaired.slice(0, 1) };
  };
  const failed = await withStudioWorker(partialRepair(partialKeys), () => runJob('repair-auto'));

  assert.equal(new Set(partialKeys).size, 4);
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.error, /hasil perbaikan.*tidak lengkap/i);
  assert.equal(failed.refunded, true);
  assert.equal(failed.tracksRepaired, undefined);
  const saved = await authorize(request(app).get(`${endpoint}/diagnostics`));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.session.status, 'READY');
  assert.equal(saved.body.healthScore, diagnosed.sessionHealth.health_score);
  assert.equal(saved.body.tracks.length, 2);
  assert.ok(saved.body.tracks.every((track) => track.status === 'ANALYZED' && track.repairedStorageKey === null));
  const repairConfig = await prisma.repairConfig.findUniqueOrThrow({ where: { sessionId } });
  assert.equal(repairConfig.isApplied, false);
  assert.equal((await authorize(request(app).get(`${endpoint}/download?format=flac24`))).status, 400);
  const wallet = () => prisma.wallet.findUniqueOrThrow({ where: { userId: user.id }, select: { balance: true } });
  const ledger = () => prisma.tokenTransaction.findMany({
    where: { userId: user.id, referenceId: sessionId },
    orderBy: { createdAt: 'asc' }, select: { type: true, amount: true }
  });
  const refundedLedger = [{ type: 'DEDUCTION', amount: -5 }, { type: 'REFUND', amount: 5 }];
  assert.deepEqual(await wallet(), { balance: 7 });
  assert.deepEqual(await ledger(), refundedLedger);
  assert.deepEqual(await hashStoredObjects(originalKeys), originalHashes);
  await assertStorageKeysMissing(partialKeys);

  const retried = await runJob('repair-auto');
  assert.equal(retried.status, 'COMPLETED', retried.error);
  assert.notEqual(retried.jobId, failed.jobId);
  assert.equal(retried.session.status, 'REPAIRED');
  assert.equal(retried.tracksRepaired.length, 2);
  const archive = await authorize(request(app).get(`${endpoint}/download?format=flac24`)).responseType('blob');
  assert.equal(archive.status, 200);
  const frequencies = new AdmZip(archive.body).getEntries()
    .map((entry) => readToneFrequency(entry.getData()))
    .sort((a, b) => a - b);
  assert.deepEqual(frequencies, [440, 880]);
  assert.deepEqual(await wallet(), { balance: 2 });
  const retriedLedger = [...refundedLedger, { type: 'DEDUCTION', amount: -5 }];
  assert.deepEqual(await ledger(), retriedLedger);

  await t.test('keeps the last published repair when custom repair returns a partial manifest', async () => {
    const publishedKeys = retried.tracksRepaired.flatMap((track) => [track.repairedStorageKey, track.repairedPreviewKey]);
    const publishedHashes = await hashStoredObjects(publishedKeys);
    const customKeys = [];
    const customSettings = { [retried.tracksRepaired[0].trackId]: { gainStaging: false } };
    const failedCustom = await withStudioWorker(partialRepair(customKeys), () => runJob('repair-custom', { customSettings }));
    partialKeys.push(...customKeys);
    assert.equal(failedCustom.status, 'FAILED');
    assert.match(failedCustom.error, /hasil perbaikan.*tidak lengkap/i);
    assert.equal(failedCustom.refunded, false);
    assert.equal(new Set(customKeys).size, 4);
    await assertStorageKeysMissing(customKeys);
    assert.deepEqual(await hashStoredObjects(publishedKeys), publishedHashes);
    assert.deepEqual(await hashStoredObjects(originalKeys), originalHashes);
    const repaired = await authorize(request(app).get(`${endpoint}/download?format=flac24`)).responseType('blob');
    assert.equal(repaired.status, 200);
    const retainedFrequencies = new AdmZip(repaired.body).getEntries()
      .map((entry) => readToneFrequency(entry.getData()))
      .sort((a, b) => a - b);
    assert.deepEqual(retainedFrequencies, [440, 880]);
    assert.deepEqual(await wallet(), { balance: 2 });
    assert.deepEqual(await ledger(), retriedLedger);
  });
});

it('exports two distinct repaired tones uploaded as WAV and FLAC with the same basename', { timeout: 30000 }, async (t) => {
  const { user } = await createTestUser();
  let sessionId;
  t.after(async () => {
    try {
      if (sessionId) {
        await SessionService.waitForSessionJob(sessionId);
        await SessionService.deleteSession(sessionId, user.id);
        await redis.del(`studio:job:${sessionId}`);
      }
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
  const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
  const authorize = (req) => req.set('Authorization', `Bearer ${token}`);
  const tempDir = await mkdtemp(join(tmpdir(), 'polaris-studio-tones-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const flacPath = join(tempDir, 'Tone.flac');
  execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', flacPath], {
    input: makeWavBuffer(880, 0.5, 48000)
  });
  const zip = new AdmZip();
  zip.addFile('Tone.wav', makeWavBuffer(440, 0.5, 48000));
  zip.addFile('Tone.flac', await readFile(flacPath));

  const uploaded = await authorize(request(app).post('/api/v1/sessions/upload-direct'))
    .field('title', 'Distinct tones with the same basename')
    .attach('files', zip.toBuffer(), 'stems.zip');
  assert.equal(uploaded.status, 201, uploaded.text);
  const { id, tracks } = uploaded.body.session;
  sessionId = id;
  const endpoint = `/api/v1/sessions/${id}`;
  assert.deepEqual(tracks.map(({ fileName }) => fileName).sort(), ['Tone.flac', 'Tone.wav']);

  const post = (action) => authorize(request(app).post(`${endpoint}/${action}`));
  const runJob = async (action, body) => {
    const queued = await post(action).send(body);
    assert.equal(queued.status, 202, queued.text);
    const job = await pollSessionJobUntilDone(id, token);
    assert.equal(job.jobId, queued.body.jobId);
    assert.equal(job.status, 'COMPLETED', job.error);
    return job;
  };
  const verification = await post('verify-integrity');
  assert.equal(verification.status, 200);
  assert.equal(verification.body.verificationSummary.status, 'PASSED');
  await runJob('classify');
  assert.equal((await post('finalize-classification')).status, 200);
  await runJob('diagnose');
  const repaired = await runJob('repair-auto');
  assert.equal(repaired.session.status, 'REPAIRED');

  const downloaded = await authorize(request(app).get(`${endpoint}/download?format=flac24`))
    .buffer(true)
    .parse((res, callback) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', callback);
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers['content-type'], /^application\/zip/);
  const entries = new AdmZip(downloaded.body).getEntries();
  assert.deepEqual(entries.map(({ entryName }) => entryName).sort(), ['FIXED_Tone.flac', 'FIXED_Tone_1.flac']);
  const frequencies = [];
  for (const entry of entries) {
    const flac = entry.getData();
    const { format } = await parseBuffer(flac, 'audio/flac');
    assert.equal(format.codec, 'FLAC');
    assert.equal(format.bitsPerSample, 24);
    assert.equal(format.sampleRate, 48000);
    assert.equal(format.numberOfChannels, 1);
    frequencies.push(readToneFrequency(flac));
  }
  assert.deepEqual(frequencies.toSorted((a, b) => a - b), [440, 880], 'each ZIP entry retains its original tone');
  assert.equal(new Set(repaired.tracksRepaired.map(({ repairedStorageKey }) => repairedStorageKey)).size, 2);

  const downloadWav = () => authorize(request(app).get(`${endpoint}/download?format=wav24`)).responseType('blob');
  for (const count of [0, 1]) {
    await t.test(`rejects a conversion with ${count} of 2 outputs`, async () => {
      let outputDirectory;
      const response = await withStudioWorker(async ({ mode, payload }) => {
        assert.equal(mode, '--export-stdin');
        assert.equal(payload.items.length, 2);
        assert.ok(payload.items.every(({ targetFormat }) => targetFormat === 'wav24'));
        outputDirectory = dirname(payload.items[0].outputPath);
        if (count === 0) return { items: [] };
        return spawnPythonWorker({ items: payload.items.slice(0, count) }, mode);
      }, downloadWav);

      assert.equal(response.status, 502);
      assert.match(response.headers['content-type'], /^application\/json/);
      assert.equal(response.headers['content-disposition'], undefined);
      assert.match(JSON.parse(response.body.toString('utf8')).error, /hasil konversi.*tidak lengkap/i);
      await assert.rejects(access(outputDirectory), { code: 'ENOENT' });
    });
  }

  await t.test('downloads both converted WAV files with their original audio', async () => {
    const response = await downloadWav();
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^application\/zip/);
    assert.match(response.headers['content-disposition'], /attachment; filename=".*\.zip"/);
    const wavEntries = new AdmZip(response.body).getEntries();
    assert.deepEqual(wavEntries.map(({ entryName }) => entryName).sort(), ['FIXED_Tone.wav', 'FIXED_Tone_1.wav']);
    const hz = [];
    for (const entry of wavEntries) {
      const bytes = entry.getData();
      const { format } = await parseBuffer(bytes, 'audio/wav');
      assert.equal(format.container, 'WAVE');
      assert.equal(format.bitsPerSample, 24);
      assert.equal(format.sampleRate, 48000);
      hz.push(readToneFrequency(bytes));
    }
    assert.deepEqual(hz.sort((a, b) => a - b), [440, 880]);
  });

  const walletAfterRepair = async () => prisma.wallet.findUniqueOrThrow({
    where: { userId: user.id }, select: { balance: true }
  });
  const repairLedger = async () => prisma.tokenTransaction.findMany({
    where: { userId: user.id, referenceId: id }, select: { type: true, amount: true }
  });
  const assertNoRecoveryCharge = async () => {
    assert.deepEqual(await walletAfterRepair(), { balance: 0 });
    assert.deepEqual(await repairLedger(), [{ type: 'DEDUCTION', amount: -5 }]);
  };
  const downloadZip = (query = '?format=flac24') =>
    authorize(request(app).get(`${endpoint}/download${query}`)).responseType('blob');
  const assertIncompleteExportsRejected = async () => {
    for (const query of ['?format=flac24', '', '?format=wav24', '?format=mp3_320']) {
      const failed = await downloadZip(query);
      assert.equal(failed.status, 409, `incomplete repaired ZIP ${query}`);
      assert.match(failed.headers['content-type'], /^application\/json/);
      assert.equal(failed.headers['content-disposition'], undefined);
      assert.match(JSON.parse(failed.body.toString('utf8')).error, /berkas audio.*tidak tersedia/i);
    }
  };
  const assertRecoveredZip = async (expectedEntries) => {
    const retried = await downloadZip();
    assert.equal(retried.status, 200);
    const recoveredEntries = new AdmZip(retried.body).getEntries();
    const entryNames = (zipEntries) => zipEntries.map(({ entryName }) => entryName).sort();
    const entryHashes = (zipEntries) => zipEntries.map((entry) => createHash('sha256').update(entry.getData()).digest('hex')).sort();
    assert.deepEqual(entryNames(recoveredEntries), entryNames(expectedEntries));
    assert.deepEqual(entryHashes(recoveredEntries), entryHashes(expectedEntries));
    await assertNoRecoveryCharge();
  };

  await t.test('keeps the repaired ZIP and avoids another charge when classification is reconfirmed', async () => {
    // The Dashboard confirms classification and then starts a fresh audit.
    const confirmed = await post('finalize-classification');
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.body.session.status, 'REPAIRED');
    assert.equal(confirmed.body.session.updatedAt, repaired.session.updatedAt);
    const rescanned = await runJob('diagnose');
    assert.equal(rescanned.session.status, 'REPAIRED');
    await assertRecoveredZip(entries);

    const repeated = await post('repair-auto');
    assert.equal(repeated.status, 200, repeated.text);
    assert.equal(repeated.body.isIdempotent, true);
    assert.equal(repeated.body.session.status, 'REPAIRED');
    assert.deepEqual(
      repeated.body.tracksRepaired.map((track) => track.repairedStorageKey).sort(),
      repaired.tracksRepaired.map((track) => track.repairedStorageKey).sort()
    );
    await assertNoRecoveryCharge();
  });

  await t.test('rejects and recovers a missing repaired object through Auto Repair without charging again', async () => {
    // Remove the master for the last ZIP entry while leaving its raw audio available.
    const fileName = frequencies.at(-1) === 440 ? 'Tone.wav' : 'Tone.flac';
    const { repairedStorageKey } = repaired.tracksRepaired.find((track) => track.fileName === fileName);
    const { originalStorageKey } = tracks.find((track) => track.fileName === fileName);
    await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: repairedStorageKey }));
    await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: originalStorageKey }));

    await assertNoRecoveryCharge();
    await assertIncompleteExportsRejected();
    const recovered = await runJob('repair-auto');
    assert.notEqual(recovered.jobId, repaired.jobId);
    assert.equal(recovered.session.status, 'REPAIRED');
    await assertRecoveredZip(entries);
  });

  await t.test('rejects a missing master reference and preserves the last custom repair on recovery', async (test) => {
    const trackId = tracks.find((track) => track.fileName === 'Tone.flac').id;
    const customSettings = { [trackId]: { flipPolarity: true } };
    const custom = await runJob('repair-custom', { customSettings });
    const customZip = await downloadZip();
    assert.equal(customZip.status, 200);
    const customEntries = new AdmZip(customZip.body).getEntries();
    assert.ok(customEntries.some((entry) => !entries.some((original) => original.getData().equals(entry.getData()))));
    const { repairedStorageKey } = custom.tracksRepaired.find((track) => track.trackId === trackId);
    test.after(() => s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: repairedStorageKey })));
    await prisma.track.update({ where: { id: trackId }, data: { repairedStorageKey: null } });

    await assertIncompleteExportsRejected();
    const recovered = await runJob('repair-auto');
    assert.deepEqual(recovered.session.repairConfig.settings, { mode: 'CUSTOM', customSettings });
    await assertRecoveredZip(customEntries);
  });

  await t.test('serves the latest master for audition when Custom Repair cannot produce a preview', async (test) => {
    const audioSources = () => authorize(request(app).get(`${endpoint}/audio-sources`));
    const targetId = tracks.find((track) => track.fileName === 'Tone.wav').id;
    const before = await audioSources();
    assert.equal(before.status, 200);
    const oldSource = before.body.tracks.find((track) => track.id === targetId);
    const fetchAudio = async (url) => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      return Buffer.from(await response.arrayBuffer());
    };
    const [oldMaster, oldPreview] = await Promise.all([
      fetchAudio(oldSource.repairedAudioUrl), fetchAudio(oldSource.repairedPreviewUrl)
    ]);
    assert.ok(oldPreview.length > 0);
    const previous = await prisma.track.findUniqueOrThrow({ where: { id: targetId } });
    assert.ok(previous.repairedPreviewKey);

    // Run the real repair and simulate the optional MP3 encoder failing for one stem.
    const custom = await withStudioWorker(async ({ mode, payload }) => {
      assert.equal(mode, '--repair-stdin');
      assert.equal(payload.repairMode, 'CUSTOM');
      const output = await spawnPythonWorker(payload, mode);
      const stem = output.tracksRepaired.find((item) => item.trackId === targetId);
      assert.ok(stem.repairedPreviewKey);
      await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: stem.repairedPreviewKey }));
      delete stem.repairedPreviewKey;
      return output;
    }, () => runJob('repair-custom', { customSettings: { [targetId]: { flipPolarity: true } } }));

    const refreshed = await audioSources();
    assert.equal(refreshed.status, 200);
    const source = refreshed.body.tracks.find((track) => track.id === targetId);
    const newMasterKey = custom.tracksRepaired.find((item) => item.trackId === targetId).repairedStorageKey;
    assert.match(decodeURIComponent(new URL(source.repairedAudioUrl).pathname), new RegExp(`/${custom.jobId}/`));
    assert.equal(source.repairedPreviewUrl, source.repairedAudioUrl);
    const modeBAudio = await fetchAudio(source.repairedPreviewUrl);
    const [masterHash] = await hashStoredObjects([newMasterKey]);
    assert.equal(createHash('sha256').update(modeBAudio).digest('hex'), masterHash);
    assert.notDeepEqual(modeBAudio, oldMaster);
    assert.equal(readToneFrequency(modeBAudio), 440);
    const other = refreshed.body.tracks.find((track) => track.id !== targetId);
    assert.match(decodeURIComponent(new URL(other.repairedPreviewUrl).pathname), new RegExp(`/${custom.jobId}/.*\\.mp3$`));
    const saved = await prisma.track.findUniqueOrThrow({ where: { id: targetId } });
    assert.equal(saved.repairedPreviewKey, null);
    await assertStorageKeysMissing([previous.repairedPreviewKey]);

    // Recreate the stale pointer for rows saved before this fix.
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME, Key: previous.repairedPreviewKey, Body: oldPreview, ContentType: 'audio/mpeg'
    }));
    test.after(() => s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: previous.repairedPreviewKey })));
    await prisma.track.update({ where: { id: targetId }, data: { repairedPreviewKey: previous.repairedPreviewKey } });
    const fromOldRow = await audioSources();
    assert.equal(fromOldRow.status, 200);
    const recovered = fromOldRow.body.tracks.find((track) => track.id === targetId);
    assert.equal(recovered.repairedPreviewUrl, recovered.repairedAudioUrl);
    await assertNoRecoveryCharge();
  });

  await t.test('downloads a complete ZIP when Custom Repair replaces the masters mid-export', async (test) => {
    const currentTracks = await prisma.track.findMany({ where: { sessionId: id } });
    const oldKeys = currentTracks.map((track) => track.repairedStorageKey);
    const oldHashes = await hashStoredObjects(oldKeys);
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const send = s3Client.send;
    let oldReads = 0;
    test.mock.method(s3Client, 'send', async function (command, ...args) {
      if (command instanceof GetObjectCommand && oldKeys.includes(command.input.Key) && ++oldReads === 2) {
        paused.resolve(command.input.Key);
        await resume.promise;
      }
      return send.call(this, command, ...args);
    });

    const pending = downloadZip().then((response) => ({ response }), (error) => ({ error }));
    let custom;
    try {
      const pausedKey = await Promise.race([
        paused.promise,
        pending.then(() => assert.fail('ZIP finished before the second master was read'))
      ]);
      const target = currentTracks.find((track) => track.fileName === 'Tone.wav');
      custom = await runJob('repair-custom', { customSettings: { [target.id]: { flipPolarity: false, gainStaging: true } } });
      await SessionService.waitForSessionJob(id);
      await assertStorageKeysMissing([pausedKey]);
    } finally {
      resume.resolve();
    }

    const { response, error } = await pending;
    assert.ifError(error);
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^application\/zip/);
    const exported = new AdmZip(response.body).getEntries();
    assert.deepEqual(exported.map(({ entryName }) => entryName).sort(), ['FIXED_Tone.flac', 'FIXED_Tone_1.flac']);
    const newHashes = await hashStoredObjects(custom.tracksRepaired.map((track) => track.repairedStorageKey));
    assert.notDeepEqual(newHashes.toSorted(), oldHashes.toSorted());
    assert.deepEqual(exported.map((entry) => createHash('sha256').update(entry.getData()).digest('hex')).sort(), newHashes.sort());
    await assertNoRecoveryCharge();
  });
});

async function verifyStudioMicPairRepair(t, mode) {
  const { user } = await createTestUser({ balance: 7 });
  let sessionId;
  t.after(async () => {
    try {
      if (sessionId) {
        await SessionService.waitForSessionJob(sessionId);
        await SessionService.deleteSession(sessionId, user.id);
        await redis.del(`studio:job:${sessionId}`);
      }
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
  const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
  const auth = (req) => req.set('Authorization', `Bearer ${token}`);
  const sampleRate = 48000;
  const sampleCount = sampleRate / 2;
  const delay = 144;
  const reference = makeWavBuffer(440, 0.5, sampleRate);
  reference.fill(0, 44);
  for (const start of [1200, 6071, 12941, 20211]) {
    for (let i = 0; i < 1800; i++) {
      const angle = 2 * Math.PI * i / sampleRate;
      const transient = Math.exp(-i / 135) * (
        0.38 * Math.cos(angle * 510) + 0.19 * Math.cos(angle * 1470) + 0.12 * Math.cos(angle * 3030)
      );
      reference.writeInt16LE(Math.round(transient * 32767), 44 + (start + i) * 2);
    }
  }
  const inverted = Buffer.from(reference);
  inverted.fill(0, 44);
  for (let i = delay; i < sampleCount; i++) {
    inverted.writeInt16LE(-reference.readInt16LE(44 + (i - delay) * 2), 44 + i * 2);
  }
  const zip = new AdmZip();
  zip.addFile('Reference.wav', reference);
  zip.addFile('Delayed.wav', inverted);
  const uploaded = await auth(request(app).post('/api/v1/sessions/upload-direct'))
    .field('title', 'Studio microphone phase').attach('files', zip.toBuffer(), 'microphones.zip');
  assert.equal(uploaded.status, 201, uploaded.text);
  const session = uploaded.body.session;
  sessionId = session.id;
  const endpoint = `/api/v1/sessions/${sessionId}`;
  const post = (action) => auth(request(app).post(`${endpoint}/${action}`));
  async function runJob(action, body) {
    const queued = await post(action).send(body);
    assert.equal(queued.status, 202, queued.text);
    const result = await pollSessionJobUntilDone(sessionId, token);
    assert.equal(result.jobId, queued.body.jobId);
    assert.equal(result.status, 'COMPLETED', result.error);
    await SessionService.waitForSessionJob(sessionId);
    return result;
  }

  assert.equal((await post('verify-integrity')).body.verificationSummary.status, 'PASSED');
  const classified = await runJob('classify');
  for (const { id } of classified.session.trackPairs) {
    assert.equal((await auth(request(app).delete(`${endpoint}/pairs/${id}`))).status, 200);
  }
  const trackA = session.tracks.find(track => track.fileName === 'Reference.wav');
  const trackB = session.tracks.find(track => track.fileName === 'Delayed.wav');
  const paired = await post('pairs').send({ trackAId: trackA.id, trackBId: trackB.id, pairType: 'DRUM_TOP_BOTTOM' });
  assert.equal(paired.status, 201, paired.text);
  assert.equal((await post('finalize-classification')).status, 200);
  const diagnosed = await runJob('diagnose');
  const [before] = diagnosed.pairsDiagnostics;
  assert.equal(before.hasPolarityInvert, true);
  assert.equal(before.hasCombFiltering, true);
  assert.equal(Math.abs(before.delaySamples), delay);

  const disabled = {
    flipPolarity: false,
    alignDelay: false,
    fixFakeStereo: false,
    removeDcOffset: false,
    filterSubRumble: false,
    gainStaging: false
  };
  const repaired = mode === 'custom'
    ? await runJob('repair-custom', { customSettings: {
      [trackA.id]: disabled,
      [trackB.id]: { ...disabled, flipPolarity: true, alignDelay: true }
    } })
    : await runJob('repair-auto');
  assert.equal(repaired.session.status, 'REPAIRED');
  const flippedTracks = repaired.tracksRepaired.filter(track => track.actionsApplied.includes('Polarity Inverted (180°)'));
  assert.deepEqual(flippedTracks.map(track => track.trackId), [trackB.id]);
  const downloaded = await auth(request(app).get(`${endpoint}/download?format=flac24`)).responseType('blob');
  assert.equal(downloaded.status, 200);
  const masters = new AdmZip(downloaded.body);
  assert.deepEqual(masters.getEntries().map(entry => entry.entryName).sort(), ['FIXED_Delayed.flac', 'FIXED_Reference.flac']);
  function decodePcm(audio) {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'f32le', 'pipe:1'], { input: audio });
    assert.equal(pcm.length, sampleCount * 4, 'each master preserves the length of its source stem');
    return pcm;
  }
  const sourceA = decodePcm(reference);
  const outputA = decodePcm(masters.getEntry('FIXED_Reference.flac').getData());
  const outputB = decodePcm(masters.getEntry('FIXED_Delayed.flac').getData());
  assert.ok(outputA.equals(sourceA), 'the reference keeps its original polarity and timing');
  let referenceEnergy = 0;
  let differenceEnergy = 0;
  let monoEnergy = 0;
  for (let offset = 0; offset < sourceA.length; offset += 4) {
    const a = outputA.readFloatLE(offset);
    const b = outputB.readFloatLE(offset);
    referenceEnergy += a ** 2;
    differenceEnergy += (a - b) ** 2;
    monoEnergy += ((a + b) / 2) ** 2;
  }
  assert.ok(differenceEnergy / referenceEnergy < 0.00001, 'the corrected second stem matches the reference at zero delay');
  assert.ok(monoEnergy / referenceEnergy > 0.99, 'summing both stems to mono preserves the reference energy');
  const [after] = repaired.pairsDiagnostics;
  assert.equal(after.delaySamples, 0);
  assert.equal(after.hasPolarityInvert, false);
  assert.equal(after.hasCombFiltering, false);
  assert.ok(after.correlation > 0.999);
  assert.ok(repaired.session.healthScore > diagnosed.session.healthScore);
  t.diagnostic(`Pair delay ${Math.abs(before.delaySamples)} -> ${after.delaySamples} samples, ${(100 * monoEnergy / referenceEnergy).toFixed(2)}% mono energy, score ${diagnosed.session.healthScore} -> ${repaired.session.healthScore}`);

  const rescanned = await runJob('diagnose');
  assert.deepEqual(rescanned.pairsDiagnostics, repaired.pairsDiagnostics);
  const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } });
  assert.equal(wallet.balance, 2);
  assert.deepEqual(await prisma.tokenTransaction.findMany({
    where: { userId: user.id, referenceId: sessionId },
    select: { type: true, amount: true }
  }), [{ type: 'DEDUCTION', amount: -5 }]);
}

it('Auto Repair aligns an inverted mic pair in the downloaded FLAC and preserves its mono sum', { timeout: 45000 }, (t) =>
  verifyStudioMicPairRepair(t, 'auto')
);

it('Custom Repair corrects the second microphone only and preserves the mono sum in the downloaded FLAC', { timeout: 45000 }, (t) =>
  verifyStudioMicPairRepair(t, 'custom')
);

describe('Studio diagnostics for custom repair and rescans', () => {
  const disabledModules = {
    flipPolarity: false,
    alignDelay: false,
    fixFakeStereo: false,
    removeDcOffset: false,
    filterSubRumble: false,
    gainStaging: false
  };

  async function uploadOffsetSession(t) {
    const { user } = await createTestUser({ balance: 7 });
    let sessionId;
    t.after(async () => {
      try {
        if (sessionId) {
          await SessionService.waitForSessionJob(sessionId);
          await SessionService.deleteSession(sessionId, user.id);
          await redis.del(`studio:job:${sessionId}`);
        }
      } finally {
        await prisma.user.delete({ where: { id: user.id } });
      }
    });
    const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
    const auth = (req) => req.set('Authorization', `Bearer ${token}`);
    const original = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'aevalsrc=0.25+0.18*sin(2*PI*440*t):s=48000:d=0.5', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1']);
    const zip = new AdmZip();
    zip.addFile('Offset.wav', original);
    const uploaded = await auth(request(app).post('/api/v1/sessions/upload-direct'))
      .field('title', 'Studio DC offset').attach('files', zip.toBuffer(), 'offset.zip');
    assert.equal(uploaded.status, 201, uploaded.text);
    const { id, tracks: [track] } = uploaded.body.session;
    sessionId = id;
    const base = `/api/v1/sessions/${id}`;
    const post = (action) => auth(request(app).post(`${base}/${action}`));
    const get = (action) => auth(request(app).get(`${base}/${action}`));
    async function finish(queued) {
      assert.equal(queued.status, 202, queued.text);
      const result = await pollSessionJobUntilDone(id, token);
      assert.equal(result.jobId, queued.body.jobId);
      await SessionService.waitForSessionJob(id);
      return result;
    }
    assert.equal((await post('verify-integrity')).body.verificationSummary.status, 'PASSED');
    assert.equal((await finish(await post('classify'))).status, 'COMPLETED');
    assert.equal((await post('finalize-classification')).status, 200);
    const initial = await finish(await post('diagnose'));
    assert.equal(initial.status, 'COMPLETED', initial.error);
    assert.equal(initial.tracksDiagnostics[0].hasDcOffset, true);
    assert.equal(initial.tracksDiagnostics[0].healthStatus, 'Warning');

    return {
      track,
      initial,
      original,
      repair: (overrides = {}) => post('repair-custom').send({
        customSettings: { [track.id]: { ...disabledModules, ...overrides } }
      }),
      rescan: () => post('diagnose'),
      autoRepair: () => post('repair-auto'),
      finish,
      diagnostics: () => get('diagnostics'),
      download: () => get('download?format=flac24').responseType('blob'),
      wallet: async () => (await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } })).balance,
      ledger: () => prisma.tokenTransaction.findMany({
        where: { userId: user.id, referenceId: id },
        select: { type: true, amount: true }
      })
    };
  }

  it('rejects custom repair with every module off without recording a debit', { timeout: 30000 }, async (t) => {
    const studio = await uploadOffsetSession(t);
    const response = await studio.repair();
    assert.equal(response.status, 400, response.text);
    assert.match(response.body.error, /aktifkan.*modul/i);
    const saved = await studio.diagnostics();
    assert.equal(saved.status, 200);
    assert.equal(saved.body.session.status, 'READY');
    assert.equal(saved.body.healthScore, studio.initial.session.healthScore);
    assert.equal(saved.body.tracks[0].diagnosticResult.hasDcOffset, true);
    assert.equal(saved.body.tracks[0].repairedStorageKey, null);
    assert.equal(await studio.wallet(), 7);
    assert.deepEqual(await studio.ledger(), []);
  });

  it('refunds custom repair when the enabled module cannot apply to the audio', { timeout: 30000 }, async (t) => {
    const studio = await uploadOffsetSession(t);
    const failed = await studio.finish(await studio.repair({ alignDelay: true }));
    assert.equal(failed.status, 'FAILED', 'one unpaired stem has no pair delay to correct');
    const saved = await studio.diagnostics();
    assert.equal(saved.body.session.status, 'READY');
    assert.equal(saved.body.healthScore, studio.initial.session.healthScore);
    assert.equal(saved.body.tracks[0].repairedStorageKey, null);
    assert.equal(await studio.wallet(), 7);
    assert.deepEqual((await studio.ledger()).sort((a, b) => a.amount - b.amount), [
      { type: 'DEDUCTION', amount: -5 }, { type: 'REFUND', amount: 5 }
    ]);
  });

  it('reports any anomaly left in the rendered FLAC and rescans the current repaired master', { timeout: 45000 }, async (t) => {
    const studio = await uploadOffsetSession(t);
    const inverted = await studio.finish(await studio.repair({ flipPolarity: true }));
    assert.equal(inverted.status, 'COMPLETED', inverted.error);
    const stillBiased = await studio.download();
    assert.equal(stillBiased.status, 200);
    const [biasedEntry] = new AdmZip(stillBiased.body).getEntries();
    assert.ok(Math.abs(readMeanPcm(biasedEntry.getData()) + 0.25) < 0.00001);

    const fixed = await studio.finish(await studio.repair({ removeDcOffset: true }));
    assert.equal(fixed.status, 'COMPLETED', fixed.error);
    const downloaded = await studio.download();
    assert.equal(downloaded.status, 200);
    const [entry] = new AdmZip(downloaded.body).getEntries();
    assert.equal(entry.entryName, 'FIXED_Offset.flac');
    assert.ok(Math.abs(readMeanPcm(entry.getData())) < 0.00001);
    const rescanned = await studio.finish(await studio.rescan());
    assert.equal(rescanned.status, 'COMPLETED', rescanned.error);
    assert.equal(rescanned.session.status, 'REPAIRED');
    assert.equal(rescanned.session.tracks[0].status, 'REPAIRED');
    assert.equal(rescanned.tracksDiagnostics[0].hasDcOffset, false);
    assert.equal(rescanned.session.healthScore, fixed.session.healthScore);
    assert.ok(fixed.session.healthScore > inverted.session.healthScore);
    assert.equal(inverted.tracksRepaired[0].newHealthStatus, 'Warning');
    assert.equal(inverted.session.tracks[0].diagnosticResult.hasDcOffset, true);
    assert.equal(fixed.session.tracks[0].diagnosticResult.hasDcOffset, false);
    assert.equal((await studio.diagnostics()).body.tracks[0].diagnosticResult.hasDcOffset, false);
    const after = await studio.download();
    assert.equal(after.status, 200);
    assert.deepEqual(new AdmZip(after.body).getEntry(entry.entryName).getData(), entry.getData());
    const { Body } = await s3Client.send(new GetObjectCommand({
      Bucket: BUCKET_NAME, Key: studio.track.originalStorageKey
    }));
    assert.deepEqual(Buffer.from(await Body.transformToByteArray()), studio.original);
    assert.equal(await studio.wallet(), 2);
    assert.deepEqual(await studio.ledger(), [{ type: 'DEDUCTION', amount: -5 }]);
  });

  it('keeps the last repaired diagnosis when a master is missing and can reconstruct it for free', { timeout: 45000 }, async (t) => {
    const studio = await uploadOffsetSession(t);
    const repaired = await studio.finish(await studio.autoRepair());
    assert.equal(repaired.status, 'COMPLETED', repaired.error);
    const originalDownload = await studio.download();
    assert.equal(originalDownload.status, 200);
    const [before] = new AdmZip(originalDownload.body).getEntries();
    assert.ok(Math.abs(readMeanPcm(before.getData())) < 0.00001);

    await s3Client.send(new DeleteObjectCommand({
      Bucket: BUCKET_NAME, Key: repaired.tracksRepaired[0].repairedStorageKey
    }));
    const rescan = await studio.finish(await studio.rescan());
    assert.equal(rescan.status, 'FAILED');
    const saved = await studio.diagnostics();
    assert.equal(saved.body.session.status, 'REPAIRED');
    assert.equal(saved.body.healthScore, repaired.session.healthScore);
    assert.equal(saved.body.tracks[0].diagnosticResult.hasDcOffset, false);
    assert.equal((await studio.download()).status, 409);

    const recovered = await studio.finish(await studio.autoRepair());
    assert.equal(recovered.status, 'COMPLETED', recovered.error);
    assert.equal(recovered.session.healthScore, repaired.session.healthScore);
    const download = await studio.download();
    assert.equal(download.status, 200);
    assert.deepEqual(new AdmZip(download.body).getEntry(before.entryName).getData(), before.getData());
    assert.equal(await studio.wallet(), 2);
    assert.deepEqual(await studio.ledger(), [{ type: 'DEDUCTION', amount: -5 }]);
  });
});

describe('Phase 5: Automated & Granular DSP Audio Repair (UC-14 & UC-15)', () => {
  let userFixture;
  let userJwtToken;
  let otherUserFixture;
  let otherUserJwtToken;
  let testSession;

  before(async () => {
    await cleanupTestData();

    userFixture = await createTestUser({
      name: 'Repair Lead Engineer',
      email: `repair-engineer-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'SecureRepair2026!'
    });

    userJwtToken = jwt.sign(
      { userId: userFixture.user.id, role: userFixture.user.role },
      process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
      { expiresIn: '7d' }
    );

    otherUserFixture = await createTestUser({
      name: 'Other Audio Engineer',
      email: `other-engineer-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      password: 'SecureOther2026!'
    });

    otherUserJwtToken = jwt.sign(
      { userId: otherUserFixture.user.id, role: otherUserFixture.user.role },
      process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
      { expiresIn: '7d' }
    );
  });

  after(async () => {
    await cleanupTestData();
  });

  describe('1. Negative & Boundary Security Tests (Happy Path Last)', () => {
    it('TC-REP-NEG-01: harus menolak perbaikan pada sesi yang tidak ditemukan (404/400)', async () => {
      const res = await request(app)
        .post('/api/v1/sessions/non-existent-session-id-9999/repair-auto')
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.ok(res.status >= 400);
      assert.match(res.body.error, /tidak ditemukan/i);
    });

    it('TC-REP-NEG-02: harus menolak perbaikan pada sesi milik user lain (400)', async () => {
      const foreignSession = await prisma.session.create({
        data: {
          userId: otherUserFixture.user.id,
          title: 'Foreign Session',
          status: 'READY',
          estimatedTokens: 1
        }
      });

      const res = await request(app)
        .post(`/api/v1/sessions/${foreignSession.id}/repair-auto`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.ok(res.status >= 400);
      assert.match(res.body.error, /Akses ditolak/i);
    });

    it('TC-REP-NEG-03: harus menolak perbaikan jika saldo token tidak mencukupi (402 Payment Required)', async () => {
      // Buat user miskin dengan balance 0
      const brokeUser = await createTestUser({
        name: 'Broke Engineer',
        email: `broke-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        password: 'Password123'
      });
      // Set balance ke 0
      await prisma.wallet.update({
        where: { userId: brokeUser.user.id },
        data: { balance: 0 }
      });

      const brokeToken = jwt.sign(
        { userId: brokeUser.user.id, role: brokeUser.user.role },
        process.env.JWT_SECRET || 'super_secret_polaris_jwt_key_2026_ippl',
        { expiresIn: '7d' }
      );

      const brokeSession = await prisma.session.create({
        data: {
          userId: brokeUser.user.id,
          title: 'Broke Session',
          status: 'READY',
          estimatedTokens: 2
        }
      });

      await prisma.track.create({
        data: {
          sessionId: brokeSession.id,
          fileName: 'snare.wav',
          originalStorageKey: 'sessions/dummy/raw/snare.wav',
          status: 'ANALYZED'
        }
      });

      const res = await request(app)
        .post(`/api/v1/sessions/${brokeSession.id}/repair-auto`)
        .set('Authorization', `Bearer ${brokeToken}`);

      assert.equal(res.status, 402);
      assert.match(res.body.error, /Saldo token tidak mencukupi/i);
    });
  });

  describe('2. End-to-End Execution of UC-14 (1-Click Auto-Fix) and UC-15 (Granular Fixes)', () => {
    it('TC-REP-HP-01: Ingestion & Diagnostics setup untuk sesi pengujian perbaikan', async () => {
      const wavTrack1 = makeWavBuffer(200, 0.5, 44100, false);
      const wavTrack2 = makeWavBuffer(200, 0.5, 44100, true); // Inverted polarity

      const uploadRes = await request(app)
        .post('/api/v1/sessions/upload-direct')
        .set('Authorization', `Bearer ${userJwtToken}`)
        .field('title', 'Acoustic Drum Phase Session')
        .attach('files', wavTrack1, 'Snare_Top.wav')
        .attach('files', wavTrack2, 'Snare_Bottom.wav');

      assert.equal(uploadRes.status, 201);
      testSession = uploadRes.body.session;
      assert.ok(testSession.id);

      // Jalankan klasifikasi & finalisasi
      const classifyDispatch = await request(app)
        .post(`/api/v1/sessions/${testSession.id}/classify`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(classifyDispatch.status, 202);
      const classifyJob = await pollSessionJobUntilDone(testSession.id, userJwtToken);
      assert.equal(classifyJob.status, 'COMPLETED');

      await request(app)
        .post(`/api/v1/sessions/${testSession.id}/finalize-classification`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      // Jalankan diagnostik DSP (UC-13)
      const diagDispatch = await request(app)
        .post(`/api/v1/sessions/${testSession.id}/diagnose`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(diagDispatch.status, 202);
      const diagJob = await pollSessionJobUntilDone(testSession.id, userJwtToken);
      assert.equal(diagJob.status, 'COMPLETED');
      assert.ok(diagJob.tracksDiagnostics.length >= 2);
    });

    it('TC-REP-HP-02: UC-14 Eksekusi 1-Click Auto-Fix berhasil merender file fixed FLAC 24-bit dan memotong token', async () => {
      const walletBefore = await prisma.wallet.findUnique({
        where: { userId: userFixture.user.id }
      });
      const initialBalance = walletBefore.balance;

      const repairDispatch = await request(app)
        .post(`/api/v1/sessions/${testSession.id}/repair-auto`)
        .set('Authorization', `Bearer ${userJwtToken}`);

      assert.equal(repairDispatch.status, 202);
      assert.ok(repairDispatch.body.jobId);

      // Guard 409 saat perbaikan masih berlangsung
      const concurrentRepair = await request(app)
        .post(`/api/v1/sessions/${testSession.id}/repair-auto`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(concurrentRepair.status, 409);

      const repairJob = await pollSessionJobUntilDone(testSession.id, userJwtToken);
      assert.equal(repairJob.status, 'COMPLETED', `Repair failed: ${repairJob.error}`);
      assert.match(repairJob.message, /Perbaikan otomatis DSP sesi berhasil diterapkan/i);
      assert.equal(repairJob.session.status, 'REPAIRED');

      const download = await request(app).get(`/api/v1/sessions/${testSession.id}/download?format=flac24`)
        .set('Authorization', `Bearer ${userJwtToken}`).responseType('blob');
      assert.equal(download.status, 200);
      const masters = new AdmZip(download.body).getEntries();
      assert.equal(masters.length, 2);
      for (const entry of masters) {
        const { format } = await parseBuffer(entry.getData(), 'audio/flac');
        assert.equal(format.codec, 'FLAC');
        assert.equal(format.bitsPerSample, 24);
      }

      const rescan = await request(app).post(`/api/v1/sessions/${testSession.id}/diagnose`)
        .set('Authorization', `Bearer ${userJwtToken}`);
      assert.equal(rescan.status, 202);
      const afterScan = await pollSessionJobUntilDone(testSession.id, userJwtToken);
      assert.equal(afterScan.jobId, rescan.body.jobId);
      assert.equal(afterScan.status, 'COMPLETED');
      assert.equal(afterScan.session.healthScore, repairJob.session.healthScore);
      assert.equal(afterScan.pairsDiagnostics.length, 1);
      const [phase] = afterScan.pairsDiagnostics;
      assert.equal(phase.hasPolarityInvert, false);
      assert.equal(phase.hasCombFiltering, false);
      assert.equal(phase.delaySamples, 0);
      assert.ok(phase.correlation > 0.999);
      const healthByTrack = new Map(afterScan.tracksDiagnostics.map(track => [track.trackId, track.healthStatus]));

      // Verifikasi setiap track memiliki repairedStorageKey berprefix FIXED_ (*.flac) & repairedPreviewKey
      assert.ok(repairJob.tracksRepaired.length >= 2);
      for (const t of repairJob.tracksRepaired) {
        const trackDirectory = `sessions/${testSession.id}/repaired/${repairJob.jobId}/${t.trackId}`;
        assert.ok(t.repairedStorageKey.startsWith(`${trackDirectory}/FIXED_`));
        assert.ok(t.repairedStorageKey.endsWith('.flac'));
        assert.equal(t.repairedPreviewKey, `${trackDirectory}/preview.mp3`);
        assert.equal(t.newHealthStatus, healthByTrack.get(t.trackId));
      }

      // Verifikasi saldo token terpotong tepat
      const walletAfter = await prisma.wallet.findUnique({
        where: { userId: userFixture.user.id }
      });
      assert.equal(walletAfter.balance, initialBalance - (testSession.estimatedTokens || 1));

      // Verifikasi pencatatan mutasi transaksi DEDUCTION
      const tx = await prisma.tokenTransaction.findFirst({
        where: {
          userId: userFixture.user.id,
          referenceId: testSession.id,
          type: 'DEDUCTION'
        }
      });
      assert.ok(tx);
      assert.equal(tx.amount, -(testSession.estimatedTokens || 1));
    });

    it('TC-REP-HP-03: UC-15 Eksekusi Granular Custom Repair dengan pilihan modul tertentu', async () => {
      const tracks = await prisma.track.findMany({
        where: { sessionId: testSession.id }
      });

      const customSettings = {};
      customSettings[tracks[0].id] = {
        flipPolarity: false,
        alignDelay: true,
        fixFakeStereo: false,
        removeDcOffset: true,
        filterSubRumble: true,
        gainStaging: true
      };

      const customDispatch = await request(app)
        .post(`/api/v1/sessions/${testSession.id}/repair-custom`)
        .set('Authorization', `Bearer ${userJwtToken}`)
        .send({ customSettings });

      assert.equal(customDispatch.status, 202);
      const customJob = await pollSessionJobUntilDone(testSession.id, userJwtToken);
      assert.equal(customJob.status, 'COMPLETED', `Custom repair failed: ${customJob.error}`);
      assert.match(customJob.message, /Perbaikan kustom DSP sesi berhasil diterapkan/i);
      assert.equal(customJob.session.status, 'REPAIRED');
      assert.equal(customJob.session.repairConfig.isApplied, true);
      assert.equal(customJob.session.repairConfig.settings.mode, 'CUSTOM');
      await assertStorageKeysMissing(tracks.flatMap((track) => [track.repairedStorageKey, track.repairedPreviewKey]));
    });
  });
});

describe('Studio repair concurrency and worker recovery', () => {
  const initialBalance = 8;
  const repairCost = 2;

  async function arrangeRepair(t) {
    const { user } = await createTestUser({ balance: initialBalance });
    const session = await prisma.session.create({
      data: { userId: user.id, title: 'Repair recovery', status: 'READY', healthScore: 60, estimatedTokens: repairCost }
    });
    const rawKey = `sessions/${session.id}/raw/Kick.wav`;
    const input = makeWavBuffer(200, 0.5, 48000);
    const track = await prisma.track.create({
      data: { sessionId: session.id, fileName: 'Kick.wav', originalStorageKey: rawKey, status: 'ANALYZED' }
    });
    const repairedKey = (jobId) => `sessions/${session.id}/repaired/${jobId}/${track.id}/FIXED_Kick.flac`;
    t.after(async () => {
      await SessionService.waitForSessionJob(session.id);
      if (await prisma.session.findUnique({ where: { id: session.id }, select: { id: true } })) {
        await SessionService.deleteSession(session.id, user.id);
      }
      await prisma.user.delete({ where: { id: user.id } });
      await redis.del(`studio:job:${session.id}`);
    });
    await prisma.diagnosticResult.create({
      data: { trackId: track.id, healthStatus: 'Warning', hasClipping: true }
    });
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET_NAME, Key: rawKey, ContentType: 'audio/wav', Body: input
    }));

    const token = jwt.sign({ userId: user.id, role: user.role, authTime: Date.now() }, getJwtSecret());
    const endpoint = `/api/v1/sessions/${session.id}`;
    const start = () => request(app).post(`${endpoint}/repair-auto`).set('Authorization', `Bearer ${token}`);
    const getStatus = () => request(app).get(`${endpoint}/job-status`).set('Authorization', `Bearer ${token}`);
    const remove = () => request(app).delete(endpoint).set('Authorization', `Bearer ${token}`);
    const wallet = () => prisma.wallet.findUniqueOrThrow({ where: { userId: user.id }, select: { balance: true } });
    const ledger = () => prisma.tokenTransaction.findMany({
      where: { userId: user.id, referenceId: session.id },
      select: { type: true, amount: true },
      orderBy: { createdAt: 'asc' }
    });
    return { session, track, rawKey, repairedKey, input, start, getStatus, remove, wallet, ledger };
  }

  async function dropRepairConnection(t, fixture, { fallbackUnavailable = false } = {}) {
    let receiveRepairRequest;
    const received = new Promise((resolve) => { receiveRepairRequest = resolve; });
    const server = createServer(async (incoming, response) => {
      const chunks = [];
      try {
        for await (const chunk of incoming) chunks.push(chunk);
        receiveRepairRequest({ incoming, payload: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch {
        response.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const workerEnv = Object.fromEntries(['PYTHON_WORKER_MODE', 'PYTHON_WORKER_URL', 'PATH']
      .map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(workerEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    let fakeBin;
    try {
      process.env.PYTHON_WORKER_MODE = 'daemon';
      process.env.PYTHON_WORKER_URL = `http://127.0.0.1:${server.address().port}`;
      if (fallbackUnavailable) {
        fakeBin = await mkdtemp(join(tmpdir(), 'polaris-stop-repair-worker-'));
        await writeFile(join(fakeBin, 'python3'), '#!/bin/sh\n/bin/cat >/dev/null\necho "Repair worker unavailable" >&2\nexit 2\n', { mode: 0o755 });
        process.env.PATH = [fakeBin, workerEnv.PATH].filter(Boolean).join(delimiter);
      }
      const queued = await fixture.start();
      assert.equal(queued.status, 202);
      const { incoming, payload } = await received;
      assert.equal(incoming.method, 'POST');
      assert.equal(incoming.url, '/run');
      assert.equal(payload.mode, '--repair-stdin');
      assert.equal(payload.payload.sessionId, fixture.session.id);
      assert.equal(payload.payload.repairJobId, queued.body.jobId);
      assert.equal(payload.payload.tracks[0].originalStorageKey, fixture.rawKey);

      const processing = await fixture.getStatus();
      assert.equal(processing.status, 200);
      assert.equal(processing.body.status, 'PROCESSING');
      assert.equal(processing.body.jobId, queued.body.jobId);
      assert.equal((await fixture.start()).status, 409);
      const deletion = await fixture.remove();
      assert.equal(deletion.status, 409, deletion.text);
      const stillProcessing = await fixture.getStatus();
      assert.equal(stillProcessing.status, 200);
      assert.equal(stillProcessing.body.jobId, queued.body.jobId);
      assert.equal(stillProcessing.body.status, 'PROCESSING');
      const raw = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: fixture.rawKey }));
      assert.deepEqual(Buffer.from(await raw.Body.transformToByteArray()), fixture.input);
      assert.deepEqual(await fixture.wallet(), { balance: initialBalance - repairCost });
      assert.deepEqual(await fixture.ledger(), [{ type: 'DEDUCTION', amount: -repairCost }]);
      incoming.socket.destroy();
      await SessionService.waitForSessionJob(fixture.session.id);
      return queued.body.jobId;
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await SessionService.waitForSessionJob(fixture.session.id);
      if (fakeBin) {
        if (workerEnv.PATH === undefined) delete process.env.PATH;
        else process.env.PATH = workerEnv.PATH;
        await rm(fakeBin, { recursive: true, force: true });
      }
    }
  }

  async function assertRepairResult(fixture, jobId, expectedLedger) {
    const { body: result, status } = await fixture.getStatus();
    assert.equal(status, 200);
    assert.equal(result.status, 'COMPLETED', result.error);
    assert.equal(result.jobId, jobId);
    assert.equal(result.session.status, 'REPAIRED');
    assert.equal(result.session.repairConfig.isApplied, true);
    assert.equal(result.tracksRepaired.length, 1);
    const savedTrack = await prisma.track.findUniqueOrThrow({ where: { id: fixture.track.id } });
    const repairedKey = fixture.repairedKey(jobId);
    assert.equal(savedTrack.status, 'REPAIRED');
    assert.equal(savedTrack.repairedStorageKey, repairedKey);
    assert.equal(savedTrack.originalStorageKey, fixture.rawKey);

    const raw = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: fixture.rawKey }));
    assert.deepEqual(Buffer.from(await raw.Body.transformToByteArray()), fixture.input);
    const fixed = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: repairedKey }));
    const fixedBytes = await fixed.Body.transformToByteArray();
    const { format } = await parseBuffer(fixedBytes, 'audio/flac');
    assert.equal(format.codec, 'FLAC');
    assert.equal(format.bitsPerSample, 24);
    assert.equal(format.sampleRate, 48000);
    assert.equal(format.numberOfChannels, 1);
    assert.equal(format.duration, 0.5);

    const repeat = await fixture.start();
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.session.status, 'REPAIRED');
    assert.equal(repeat.body.tracksRepaired[0].repairedStorageKey, repairedKey);
    assert.deepEqual(await fixture.wallet(), { balance: initialBalance - repairCost });
    assert.deepEqual(await fixture.ledger(), expectedLedger);
  }

  it('repairs the original audio and charges once for two simultaneous requests', { timeout: 30000 }, async (t) => {
    const fixture = await arrangeRepair(t);
    const walletRead = WalletService.getWalletDetails;
    const firstRead = Promise.withResolvers();
    const resumeFirst = Promise.withResolvers();
    let firstRequestPaused = false;
    // Pause the first request after its real wallet read so the second can also see READY.
    t.mock.method(WalletService, 'getWalletDetails', async (userId) => {
      const wallet = await walletRead.call(WalletService, userId);
      if (firstRequestPaused) {
        resumeFirst.resolve();
      } else {
        firstRequestPaused = true;
        firstRead.resolve();
        await resumeFirst.promise;
      }
      return wallet;
    });
    const firstRequest = Promise.resolve(fixture.start());
    await Promise.race([firstRead.promise, firstRequest]);
    const secondRequest = Promise.resolve(fixture.start()).finally(resumeFirst.resolve);
    const responses = await Promise.all([firstRequest, secondRequest]);
    await SessionService.waitForSessionJob(fixture.session.id);

    const expectedLedger = [{ type: 'DEDUCTION', amount: -repairCost }];
    assert.deepEqual(await fixture.ledger(), expectedLedger, 'one repair deduction for the session');
    assert.deepEqual(responses.map(({ status }) => status).sort(), [202, 409]);
    const accepted = responses.find(({ status }) => status === 202);
    assert.ok(accepted.body.jobId);
    await assertRepairResult(fixture, accepted.body.jobId, expectedLedger);
  });

  it('finishes via the real Python fallback after a socket drop and charges once', { timeout: 30000 }, async (t) => {
    const fixture = await arrangeRepair(t);
    const jobId = await dropRepairConnection(t, fixture);
    await assertRepairResult(fixture, jobId, [{ type: 'DEDUCTION', amount: -repairCost }]);
    assert.equal((await fixture.remove()).status, 200);
    assert.equal((await fixture.getStatus()).status, 404);
    await assertStorageKeysMissing([fixture.rawKey, fixture.repairedKey(jobId)]);
    assert.deepEqual(await fixture.ledger(), [{ type: 'DEDUCTION', amount: -repairCost }]);
  });

  it('refunds a failed repair, then saves repaired audio and charges only once net after the user retries', { timeout: 30000 }, async (t) => {
    const fixture = await arrangeRepair(t);
    const firstJobId = await dropRepairConnection(t, fixture, { fallbackUnavailable: true });
    const failed = await fixture.getStatus();
    assert.equal(failed.status, 200);
    assert.equal(failed.body.jobId, firstJobId);
    assert.equal(failed.body.status, 'FAILED');
    assert.equal(failed.body.refunded, true);
    assert.match(failed.body.error, /Repair worker unavailable/);
    const restored = await prisma.session.findUniqueOrThrow({
      where: { id: fixture.session.id }, include: { tracks: true, repairConfig: true }
    });
    assert.equal(restored.status, 'READY');
    assert.equal(restored.repairConfig.isApplied, false);
    assert.equal(restored.tracks[0].repairedStorageKey, null);
    assert.deepEqual(await fixture.wallet(), { balance: initialBalance });
    const cancelledCharge = [{ type: 'DEDUCTION', amount: -repairCost }, { type: 'REFUND', amount: repairCost }];
    assert.deepEqual(await fixture.ledger(), cancelledCharge);
    await assert.rejects(s3Client.send(new GetObjectCommand({
      Bucket: BUCKET_NAME, Key: fixture.repairedKey(firstJobId)
    })), { name: 'NoSuchKey' });

    // Keep the daemon URL configured. With its socket gone, the retry must use the real fallback.
    const retry = await fixture.start();
    assert.equal(retry.status, 202);
    assert.notEqual(retry.body.jobId, firstJobId);
    await SessionService.waitForSessionJob(fixture.session.id);
    await assertRepairResult(fixture, retry.body.jobId, [...cancelledCharge, { type: 'DEDUCTION', amount: -repairCost }]);
  });
});
