import { Redis } from 'ioredis';

const redisHost = process.env.REDIS_HOST || 'localhost';
const redisPort = Number(process.env.REDIS_PORT) || 6379;

export const redis = new Redis({
  host: redisHost,
  port: redisPort,
  maxRetriesPerRequest: null,
  lazyConnect: true
});

// Suppress unhandled error crash if Redis is unavailable or connecting in background
redis.on('error', (err) => {
  // Record Redis client errors while keeping the connection lifecycle with the client.
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[Redis Warning]', err.message);
  }
});

/** Recognize a test process so Redis can connect lazily. */
const isTestProcess = () => {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test')
  );
};

redis.on('ready', () => {
  // Report when the Redis client is ready for requests.
  if (isTestProcess()) {
    redis.stream?.unref();
    redis.connector?.stream?.unref();
  }
});

/**
 * Ensures Redis connection is ready, handling lazyConnect mode safely
 */
export async function isRedisReady() {
  if (redis.status === 'wait') {
    try {
      await redis.connect();
      if (isTestProcess()) {
        redis.stream?.unref();
        redis.connector?.stream?.unref();
      }
    } catch {
      return false;
    }
  }
  return redis.status === 'ready';
}

export default redis;
