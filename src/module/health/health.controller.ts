import { Controller, Get, UseFilters } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { ApiExcludeController } from '@nestjs/swagger';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { HealthCheckFilter } from './health-check.filter.js';
import { DatabaseHealthIndicator } from './indicators/database.indicator.js';
import { RedisHealthIndicator } from './indicators/redis.indicator.js';
import { StorageHealthIndicator } from './indicators/storage.indicator.js';
import { TranscoderHealthIndicator } from './indicators/transcoder.indicator.js';

/** Probes for orchestrators and load balancers: public, and not part of Main's contract. */
@Public()
@ApiExcludeController()
@UseFilters(HealthCheckFilter)
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly database: DatabaseHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly storage: StorageHealthIndicator,
    private readonly transcoder: TranscoderHealthIndicator,
  ) {}

  /** Liveness: the process is up. Never touches dependencies; restarting does not fix a database. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /**
   * Readiness: hard dependencies are reachable. Answers 503 when any check fails. The
   * worker also needs FFmpeg with what encoding uses (ADRs 019, 020).
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.database.isHealthy('database'),
      () => this.redis.isHealthy('redis'),
      () => this.storage.isHealthy('storage'),
      ...(this.transcoder.applies
        ? [() => this.transcoder.isHealthy('ffmpeg')]
        : []),
    ]);
  }
}
