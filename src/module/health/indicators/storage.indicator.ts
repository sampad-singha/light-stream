import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import { StoragePort } from '../../../common/storage/storage.port.js';
import type { Env } from '../../../config/env.schema.js';

@Injectable()
export class StorageHealthIndicator {
  constructor(
    private readonly indicators: HealthIndicatorService,
    private readonly storage: StoragePort,
    private readonly config: ConfigService<Env, true>,
  ) {}

  isHealthy(key: string) {
    return this.indicators
      .check(key)
      .attempt(async () => {
        await this.storage.checkHealth();
      })
      .withTimeout(this.config.get('HEALTH_CHECK_TIMEOUT_MS', { infer: true }));
  }
}
