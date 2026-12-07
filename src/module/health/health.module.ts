import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TerminusModule } from '@nestjs/terminus';
import type { Env } from '../../config/env.schema.js';
import { HealthController } from './health.controller.js';
import { DatabaseHealthIndicator } from './indicators/database.indicator.js';
import { RedisHealthIndicator } from './indicators/redis.indicator.js';
import { StorageHealthIndicator } from './indicators/storage.indicator.js';
import { TranscoderHealthIndicator } from './indicators/transcoder.indicator.js';
import { Readiness } from './readiness.js';

/**
 * `/health/live` and `/health/ready`, served by both the api and the worker process, and the
 * `streaming_ready` gauge. `/metrics` comes from `WorkerMetricsModule` / `ApiMetricsModule`.
 */
@Module({
  imports: [
    TerminusModule.forRootAsync({
      inject: [ConfigService],
      // On SIGTERM, readiness answers 503 for this long so traffic drains before Nest closes.
      useFactory: (config: ConfigService<Env, true>) => ({
        gracefulShutdownTimeoutMs: config.get('SHUTDOWN_GRACE_MS', {
          infer: true,
        }),
      }),
    }),
  ],
  controllers: [HealthController],
  providers: [
    DatabaseHealthIndicator,
    RedisHealthIndicator,
    StorageHealthIndicator,
    TranscoderHealthIndicator,
    Readiness,
  ],
})
export class HealthModule {}
