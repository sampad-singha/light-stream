import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { DatabaseHealthIndicator } from './indicators/database.indicator.js';
import { RedisHealthIndicator } from './indicators/redis.indicator.js';
import { StorageHealthIndicator } from './indicators/storage.indicator.js';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly database: DatabaseHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly storage: StorageHealthIndicator,
  ) {}

  /** Liveness: the process is up. Never touches dependencies; restarting does not fix a database. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: hard dependencies are reachable. Answers 503 when any check fails. */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.database.isHealthy('database'),
      () => this.redis.isHealthy('redis'),
      () => this.storage.isHealthy('storage'),
    ]);
  }
}
