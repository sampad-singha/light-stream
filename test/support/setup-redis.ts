import { Redis } from 'ioredis';
import { TEST_JOB_QUEUE_PREFIX, resolveTestRedisUrl } from './test-env.js';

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
