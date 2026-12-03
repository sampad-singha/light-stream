import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import type { RedisService } from '../redis/redis.service.js';
import { RedisMemoryPolicyCheck } from './redis-memory-policy.check.js';

function fakeRedis(info: () => Promise<string>, status = 'ready') {
  const client = Object.assign(new EventEmitter(), { status, info });
  return { client } as unknown as RedisService & { client: EventEmitter };
}

const memoryInfo = (policy: string) =>
  `# Memory\r\nused_memory:1000\r\nmaxmemory_policy:${policy}\r\nmem_fragmentation_ratio:1.2\r\n`;

describe('RedisMemoryPolicyCheck', () => {
  let warnings: string[];

  beforeEach(() => {
    warnings = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message) => {
      warnings.push(String(message));
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('is quiet for noeviction', async () => {
    const check = new RedisMemoryPolicyCheck(
      fakeRedis(async () => memoryInfo('noeviction')),
    );

    await expect(check.check()).resolves.toBe('noeviction');
    expect(warnings).toEqual([]);
  });

  it.each(['allkeys-lru', 'volatile-lru', 'allkeys-random'])(
    'warns for %s',
    async (policy) => {
      const check = new RedisMemoryPolicyCheck(
        fakeRedis(async () => memoryInfo(policy)),
      );

      await expect(check.check()).resolves.toBe(policy);
      expect(warnings).toEqual([
        expect.stringContaining(`maxmemory-policy is "${policy}"`),
      ]);
    },
  );

  it('warns, without failing, when Redis refuses', async () => {
    const check = new RedisMemoryPolicyCheck(
      fakeRedis(() => Promise.reject(new Error('NOPERM'))),
    );

    await expect(check.check()).resolves.toBeNull();
    expect(warnings).toEqual([
      'Could not check Redis maxmemory-policy: NOPERM',
    ]);
  });

  it('waits for Redis to be ready before checking', async () => {
    const info = vi.fn(async () => memoryInfo('allkeys-lru'));
    const redis = fakeRedis(info, 'connecting');
    new RedisMemoryPolicyCheck(redis).onApplicationBootstrap();
    expect(info).not.toHaveBeenCalled();

    redis.client.emit('ready');
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    expect(info).toHaveBeenCalledWith('memory');
  });
});
