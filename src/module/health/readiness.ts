import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { METRICS } from '../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../common/telemetry/metrics.port.js';
import { TelemetrySettings } from '../../lib/telemetry/telemetry-settings.js';
import { DatabaseHealthIndicator } from './indicators/database.indicator.js';
import { RedisHealthIndicator } from './indicators/redis.indicator.js';
import { StorageHealthIndicator } from './indicators/storage.indicator.js';
import { TranscoderHealthIndicator } from './indicators/transcoder.indicator.js';

/** The gauge re-runs the checks at most this often, however often it is scraped. */
const RECHECK_MS = 30_000;

/**
 * The readiness checks (`/health/ready`): hard dependencies reachable, and in the worker
 * FFmpeg with what encoding uses (ADRs 019, 020). Also exported as `streaming_ready`, so
 * "not ready for 5 minutes" can page (ADR 026 §4).
 */
@Injectable()
export class Readiness implements OnModuleInit {
  private last: { at: number; ready: boolean } | undefined;
  private checking: Promise<boolean> | undefined;

  constructor(
    private readonly health: HealthCheckService,
    private readonly database: DatabaseHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly storage: StorageHealthIndicator,
    private readonly transcoder: TranscoderHealthIndicator,
    private readonly metrics: MetricsPort,
    private readonly telemetry: TelemetrySettings,
  ) {}

  onModuleInit(): void {
    this.metrics.gauge(METRICS.ready, async (gauge) => {
      gauge.observe((await this.cached()) ? 1 : 0, {
        runtime: this.telemetry.runtime,
      });
    });
  }

  /** Answers 503 (throws) when any check fails, as terminus does. */
  check() {
    return this.health.check([
      () => this.database.isHealthy('database'),
      () => this.redis.isHealthy('redis'),
      () => this.storage.isHealthy('storage'),
      ...(this.transcoder.applies
        ? [() => this.transcoder.isHealthy('ffmpeg')]
        : []),
    ]);
  }

  private cached(): Promise<boolean> {
    if (this.last && Date.now() - this.last.at < RECHECK_MS) {
      return Promise.resolve(this.last.ready);
    }
    this.checking ??= this.check()
      .then(
        () => true,
        () => false,
      )
      .then((ready) => {
        this.last = { at: Date.now(), ready };
        this.checking = undefined;
        return ready;
      });
    return this.checking;
  }
}
