import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import redis, { isRedisReady } from '../src/config/redis.js';
import { LoginRateLimiter } from '../src/services/loginRateLimiter.js';
import { PasswordResetService } from '../src/services/passwordResetService.js';
import TokenRevocationService from '../src/services/tokenRevocationService.js';

const scriptPath = fileURLToPath(import.meta.url);
const mode = process.argv[2];

/** Close the Redis client used by this verification process. */
async function closeRedis() {
  if (redis.status === 'ready') await redis.quit();
}

/** Run one auth-storage check in a separate process and publish its result. */
async function runChildMode() {
  assert.equal(await isRedisReady(), true, 'child process must connect to Redis');

  if (mode === 'verify-reset') {
    // Accept the parent process's input so this check can read state created by another process.
    const token = process.argv[3];
    const expectedUserId = process.argv[4];
    const entry = await PasswordResetService.verifyResetToken(token);
    assert.equal(entry?.userId, expectedUserId);
    const consumed = await PasswordResetService.consumeResetToken(token);
    assert.equal(consumed?.userId, expectedUserId);
    assert.equal(await PasswordResetService.verifyResetToken(token), null);
    return;
  }

  if (mode === 'reject-reset') {
    const token = process.argv[3];
    assert.equal(await PasswordResetService.verifyResetToken(token), null);
    return;
  }

  if (mode === 'consume-reset-race') {
    const token = process.argv[3];
    const consumed = await PasswordResetService.consumeResetToken(token);
    process.stdout.write(consumed ? '1' : '0');
    return;
  }

  if (mode === 'check-revocation') {
    const userId = process.argv[3];
    const changedAt = Number(process.argv[4]);
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, Math.floor(changedAt / 1000) - 1), true);
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, Math.floor(changedAt / 1000)), false);
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, 0, changedAt - 1), true);
    assert.equal(await TokenRevocationService.isTokenRevoked(userId, 0, changedAt), false);
    return;
  }

  throw new Error(`Unknown child mode: ${mode}`);
}

/** Run a selected verification step synchronously and check that it exited successfully. */
function runChild(args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'development' },
    timeout: 10_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `child failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
}

/** Run a selected verification step without blocking other child checks. */
function runChildAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', /* Reject the pending check if the child process cannot start. */ (error) => { clearTimeout(timeout); reject(error); });
    child.on('exit', (code) => {
      // Read the result only after the child process has finished.
      clearTimeout(timeout);
      if (code !== 0) reject(new Error(`child failed (${code}):\n${stdout}\n${stderr}`));
      else resolve(stdout);
    });
  });
}

/** Verify Redis-backed login limits, reset tokens, and session revocation against a live store. */
async function runIntegration() {
  assert.equal(await isRedisReady(), true, 'Redis must be reachable and ready');

  // Use a fresh namespace so repeated verification runs do not share auth records.
  const suffix = crypto.randomUUID();
  const email = `wb-auth-06-${suffix}@example.invalid`;
  const userId = `wb-auth-06-${suffix}`;
  const attemptKey = `login:attempts:${email}`;
  const lockKey = `login:lock:${email}`;
  const revokedKey = `user:passwordChangedAt:${userId}`;
  const malformedToken = `wb-auth-06-malformed-${suffix}`;
  const expiredToken = `wb-auth-06-expired-${suffix}`;
  /** Hash a token before using it to look up its Redis record. */
  const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');
  const malformedResetKey = `auth:reset:${digest(malformedToken)}`;
  const expiredResetKey = `auth:reset:${digest(expiredToken)}`;
  const cleanupKeys = [attemptKey, lockKey, revokedKey, malformedResetKey, expiredResetKey];

  try {
    assert.deepEqual(await redis.mget(...cleanupKeys), cleanupKeys.map(() => null), 'unique integration keys must start absent');

    assert.equal(await LoginRateLimiter.isLocked(email), false);
    for (let i = 0; i < 5; i += 1) await LoginRateLimiter.recordFailedAttempt(email);
    assert.equal(await redis.get(attemptKey), '5');
    assert.equal(await redis.get(lockKey), '1');
    assert.ok((await redis.ttl(attemptKey)) > 0, 'attempt counter should have a Redis expiry');
    assert.ok((await redis.ttl(lockKey)) > 0, 'lock should have a Redis expiry');
    assert.equal(await LoginRateLimiter.isLocked(email), true);
    await LoginRateLimiter.resetAttempts(email);
    assert.deepEqual(await redis.mget(attemptKey, lockKey), [null, null], 'successful login reset removes both Redis keys');

    const { token, expiresAt } = await PasswordResetService.createResetToken({ id: userId, email: ` ${email.toUpperCase()} ` });
    const resetKey = `auth:reset:${digest(token)}`;
    cleanupKeys.push(resetKey);
    const stored = await redis.get(resetKey);
    assert.ok(stored, 'reset token should persist in Redis');
    assert.equal(stored.includes(token), false, 'Redis must store only the token hash key, not the raw token');
    assert.deepEqual(JSON.parse(stored), { userId, email, expiresAt });
    assert.ok((await redis.ttl(resetKey)) > 0, 'reset token should have its selected one-hour Redis TTL');
    runChild(['verify-reset', token, userId]);
    assert.equal(await redis.get(resetKey), null, 'consumption in a second process deletes the Redis token');

    const { token: concurrentToken } = await PasswordResetService.createResetToken({ id: userId, email });
    const concurrentResetKey = `auth:reset:${digest(concurrentToken)}`;
    cleanupKeys.push(concurrentResetKey);
    const concurrentClaims = await Promise.all([
      runChildAsync(['consume-reset-race', concurrentToken]),
      runChildAsync(['consume-reset-race', concurrentToken]),
    ]);
    assert.deepEqual(concurrentClaims.map((value) => value.trim()).sort(), ['0', '1'], 'Redis must grant exactly one concurrent token claim across processes');
    assert.equal(await redis.get(concurrentResetKey), null);

    await redis.set(malformedResetKey, '{');
    runChild(['reject-reset', malformedToken]);
    assert.equal(await redis.get(malformedResetKey), '{', 'malformed JSON is rejected without being interpreted as a token');

    await redis.set(expiredResetKey, JSON.stringify({ userId, expiresAt: Date.now() - 1 }));
    runChild(['reject-reset', expiredToken]);
    assert.equal(await redis.get(expiredResetKey), null, 'expired reset record is deleted from Redis');

    const changedAt = await TokenRevocationService.revokeUserTokens(userId);
    assert.equal(await redis.get(revokedKey), String(changedAt));
    runChild(['check-revocation', userId, String(changedAt)]);

    console.log('WB-AUTH-06 live Redis integration passed: login lock/reset, reset-token persistence/expiry, cross-process single-use concurrent claims, and cross-process token revocation boundaries.');
  } finally {
    await redis.del(...cleanupKeys);
    await closeRedis();
  }
}

if (mode) {
  try {
    await runChildMode();
  } finally {
    await closeRedis();
  }
} else {
  await runIntegration();
}
