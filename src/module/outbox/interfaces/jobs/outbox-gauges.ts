import { Injectable, type OnModuleInit } from '@nestjs/common';
import { METRICS } from '../../../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../../../common/telemetry/metrics.port.js';
import {
  OutboxStore,
  type OutboxStats,
} from '../../application/outbox-store.port.js';

/** One query per collection serves both gauges. */
const CACHE_MS = 5_000;

/**
 * The outbox gauges (ADR 026 §1), exported by the worker: pending and dead events, and how
 * long the oldest due event has waited (the "outbox lag" page). Every worker reports the
 * same values (alert rules take the max).
 */
@Injectable()
export class OutboxGauges implements OnModuleInit {
  private cached: { at: number; stats: Promise<OutboxStats> } | undefined;

  constructor(
    private readonly store: OutboxStore,
    private readonly metrics: MetricsPort,
  ) {}

  onModuleInit(): void {
    this.metrics.gauge(METRICS.outboxEvents, async (gauge) => {
      const stats = await this.stats();
      gauge.observe(stats.pending, { status: 'pending' });
      gauge.observe(stats.dead, { status: 'dead' });
    });
    this.metrics.gauge(METRICS.outboxOldestDue, async (gauge) => {
      gauge.observe((await this.stats()).oldestDueSeconds);
    });
  }

  private stats(): Promise<OutboxStats> {
    if (!this.cached || Date.now() - this.cached.at > CACHE_MS) {
      const stats = this.store.stats();
      stats.catch(() => {
        this.cached = undefined;
      });
      this.cached = { at: Date.now(), stats };
    }
    return this.cached.stats;
  }
}
