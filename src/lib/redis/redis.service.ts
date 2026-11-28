import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { Env } from '../../config/env.schema.js';

/**
 * Shared Redis connection for health checks and light coordination.
 * BullMQ (Task 7) opens its own connections from the same `REDIS_URL`.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private reportedDown = false;
  readonly client: Redis;

  constructor(config: ConfigService<Env, true>) {
    this.client = new Redis(config.get('REDIS_URL', { infer: true }), {
      // Fail commands instead of queueing them while disconnected, so health checks answer promptly.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    // ioredis retries forever; log the outage once rather than on every attempt.
    this.client.on('error', (error: Error) => {
      if (!this.reportedDown) {
        this.reportedDown = true;
        this.logger.warn(`Redis unavailable: ${error.message}`);
      }
    });
    this.client.on('ready', () => {
      if (this.reportedDown) this.logger.log('Redis connection restored');
      this.reportedDown = false;
    });
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client.status === 'ready') {
      await this.client.quit();
    } else {
      this.client.disconnect();
    }
  }
}
