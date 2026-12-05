import { Redis } from 'ioredis';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TEST_JOB_QUEUE_PREFIX,
  redisDatabase,
  resolveTestRedisUrl,
} from './test-env.js';

/**
 * Deletes the test job queues: only keys under the test prefix, only in the test database
 * (`resolveTestRedisUrl` refuses the dev one). Inside test files, pass `process.env.REDIS_URL`:
 * the vitest config has already set it to the checked test URL.
 */
export async function clearTestQueues(
  url = resolveTestRedisUrl(),
): Promise<void> {
  if (!TEST_JOB_QUEUE_PREFIX.includes('test')) {
    throw new Error('Refusing to clear a queue prefix without "test" in it');
  }
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
  try {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${TEST_JOB_QUEUE_PREFIX}:*`,
        'COUNT',
        1000,
      );
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  } finally {
    redis.disconnect();
  }
}

/**
 * FLUSHDB on the integration-test Redis database: everything in it is gone, as after a Redis
 * failover without persistence. Refuses the dev database: the one in .env's REDIS_URL (the
 * file, not the test process's environment, which vitest points at the test database), and
 * logical database 0.
 */
export async function flushTestRedis(
  url = process.env.REDIS_URL,
): Promise<void> {
  if (!url) throw new Error('No Redis URL for the test database');
  const devUrl = devRedisUrl();
  if (redisDatabase(url) === 0) {
    throw new Error('Refusing to FLUSHDB Redis database 0');
  }
  if (
    devUrl &&
    new URL(devUrl).host === new URL(url).host &&
    redisDatabase(devUrl) === redisDatabase(url)
  ) {
    throw new Error('Refusing to FLUSHDB the dev Redis database');
  }
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
  try {
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }
}

/** REDIS_URL as written in .env (not the test process's environment, which vitest changed). */
function devRedisUrl(): string | undefined {
  const file = join(process.cwd(), '.env');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split(LINE_FEED)
    .map((l) => l.trim())
    .find((l) => l.startsWith('REDIS_URL='));
  return line?.slice('REDIS_URL='.length).replace(/^"(.*)"$/, '$1');
}

const LINE_FEED = String.fromCharCode(10);
