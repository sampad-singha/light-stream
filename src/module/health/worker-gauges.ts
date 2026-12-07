import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  JOB_QUEUES,
  JobQueue,
  type QueueStats,
} from '../../common/jobs/job-queue.port.js';
import { DeadLetterQueue } from '../../common/object-events/dead-letter-queue.port.js';
import { METRICS } from '../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../common/telemetry/metrics.port.js';
import { Workspaces } from '../../common/workspace/workspaces.port.js';
import type { Env } from '../../config/env.schema.js';

/** One Redis round per collection serves both queue gauges. */
const QUEUE_CACHE_MS = 5_000;

/**
 * The worker's own gauges (ADR 026 §1): queue depth and the oldest waiting job per queue,
 * its temp disk, and the object-event DLQ's depth (read from Cloudflare at most every
 * `CLOUDFLARE_DLQ_POLL_INTERVAL`, whatever the scrape rate). Every worker reports the same
 * queue values; the alert rules take the max.
 */
@Injectable()
export class WorkerGauges implements OnModuleInit {
  private readonly logger = new Logger(WorkerGauges.name);
  private queues: { at: number; stats: Promise<QueueStats[]> } | undefined;
  private dlq: { at: number; depth: number } | undefined;
  private dlqReading: Promise<void> | undefined;

  constructor(
    private readonly jobQueue: JobQueue,
    private readonly workspaces: Workspaces,
    private readonly deadLetters: DeadLetterQueue,
    private readonly metrics: MetricsPort,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    this.metrics.gauge(METRICS.queueJobs, async (gauge) => {
      for (const stats of await this.queueStats()) {
        for (const state of [
          'waiting',
          'active',
          'delayed',
          'failed',
        ] as const) {
          gauge.observe(stats[state], { queue: stats.queue, state });
        }
      }
    });
    this.metrics.gauge(METRICS.queueOldestWaiting, async (gauge) => {
      const now = Date.now();
      for (const stats of await this.queueStats()) {
        const since = stats.oldestWaitingSince?.getTime();
        gauge.observe(
          since === undefined ? 0 : Math.max(0, now - since) / 1000,
          {
            queue: stats.queue,
          },
        );
      }
    });

    this.metrics.gauge(METRICS.workerDiskFreeBytes, async (gauge) => {
      gauge.observe((await this.workspaces.usage()).freeBytes);
    });
    this.metrics.gauge(METRICS.workerDiskFreeRatio, async (gauge) => {
      const { freeBytes, totalBytes } = await this.workspaces.usage();
      if (totalBytes > 0) gauge.observe(freeBytes / totalBytes);
    });

    if (this.deadLetters.configured) {
      this.metrics.gauge(METRICS.objectEventsDlq, async (gauge) => {
        await this.refreshDlq();
        if (this.dlq) gauge.observe(this.dlq.depth);
      });
    }
  }

  private queueStats(): Promise<QueueStats[]> {
    if (!this.queues || Date.now() - this.queues.at > QUEUE_CACHE_MS) {
      const stats = Promise.all(JOB_QUEUES.map((q) => this.jobQueue.stats(q)));
      stats.catch(() => {
        this.queues = undefined;
      });
      this.queues = { at: Date.now(), stats };
    }
    return this.queues.stats;
  }

  /** At most once per poll interval; a failed read keeps the last value (and logs). */
  private refreshDlq(): Promise<void> {
    const interval = this.config.get('CLOUDFLARE_DLQ_POLL_INTERVAL', {
      infer: true,
    });
    if (this.dlq && Date.now() - this.dlq.at < interval) {
      return Promise.resolve();
    }
    this.dlqReading ??= this.deadLetters
      .depth()
      .then((depth) => {
        this.dlq = { at: Date.now(), depth };
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Reading the object-event DLQ depth failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.dlqReading = undefined;
      });
    return this.dlqReading;
  }
}
