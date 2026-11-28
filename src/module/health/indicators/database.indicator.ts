import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { Env } from '../../../config/env.schema.js';
import { PrismaService } from '../../../lib/database/prisma.service.js';

@Injectable()
export class DatabaseHealthIndicator {
  constructor(
    private readonly indicators: HealthIndicatorService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  isHealthy(key: string) {
    // attempt() copies its return value into the response body, so return nothing.
    return this.indicators
      .check(key)
      .attempt(async () => {
        await this.prisma.ping();
      })
      .withTimeout(this.config.get('HEALTH_CHECK_TIMEOUT_MS', { infer: true }));
  }
}
