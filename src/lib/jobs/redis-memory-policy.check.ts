import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';

/**
 * BullMQ needs Redis to keep every key: with an evicting `maxmemory-policy`, Redis under
 * memory pressure silently deletes queued jobs (ADR 018). Warns at startup when the policy
 * isn't `noeviction`. Reads `INFO memory`, which managed Redis allows where `CONFIG` isn't.
 * Doesn't block startup: Redis may come up later, and the check runs once it does.
 */
@Injectable()
export class RedisMemoryPolicyCheck implements OnApplicationBootstrap {
  private readonly logger = new Logger(RedisMemoryPolicyCheck.name);

  constructor(private readonly redis: RedisService) {}

  onApplicationBootstrap(): void {
    const client = this.redis.client;
    if (client.status === 'ready') void this.check();
    else client.once('ready', () => void this.check());
  }

  /** The policy found, or `null` when it couldn't be read. */
  async check(): Promise<string | null> {
    let policy: string | null;
    try {
      const info = await this.redis.client.info('memory');
      policy = /^maxmemory_policy:(\S+)/m.exec(info)?.[1] ?? null;
    } catch (error) {
      this.logger.warn(
        `Could not check Redis maxmemory-policy: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    if (policy === null) {
      this.logger.warn(
        'Could not check Redis maxmemory-policy: INFO memory does not report it',
      );
    } else if (policy !== 'noeviction') {
      this.logger.warn(
        `Redis maxmemory-policy is "${policy}". The job queue needs "noeviction": under memory pressure Redis would delete queued jobs`,
      );
    }
    return policy;
  }
}
