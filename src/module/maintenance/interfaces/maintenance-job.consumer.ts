import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  JobWorkers,
  type JobConsumer,
  type JobConsumption,
  type JobPayload,
} from '../../../common/jobs/job-queue.port.js';
import { METRICS } from '../../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../../common/telemetry/metrics.port.js';
import { DeleteAsset } from '../../asset/application/lifecycle/delete-asset.js';
import {
  assetIdOf,
  LIFECYCLE_JOB_TYPES,
} from '../../asset/application/lifecycle/lifecycle-jobs.js';
import {
  isMaintenanceJobName,
  RUN_MAINTENANCE_JOB_TYPE,
} from '../application/maintenance-catalog.js';
import { MaintenanceScheduler } from './maintenance-scheduler.js';

export abstract class MaintenanceJobConsumerSettings {
  /** `JOB_CONSUMERS_ENABLED`. */
  enabled: boolean;
}

/**
 * Consumes the `maintenance` queue in the worker: asset deletion (ADR 024), and an admin's
 * "run this maintenance job now" (ADR 026 §6), which runs through the scheduler and so takes
 * the job's lease. Scheduled runs don't go through the queue: the scheduler runs them
 * (ADR 025).
 */
@Injectable()
export class MaintenanceJobConsumer
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(MaintenanceJobConsumer.name);
  private consumption: JobConsumption | undefined;
  private readonly deletions;
  private readonly consumer: JobConsumer = {
    run: async (job) => {
      switch (job.type) {
        case LIFECYCLE_JOB_TYPES.deleteAsset: {
          await this.deleteAsset.execute(assetIdOf(job.payload));
          this.deletions.add(1, { outcome: 'deleted' });
          return;
        }
        case RUN_MAINTENANCE_JOB_TYPE: {
          await this.runRequested(job.payload);
          return;
        }
        default:
          throw new Error(`Unknown maintenance job type: ${job.type}`);
      }
    },
    failed: (job, failure) => {
      const why =
        failure.error instanceof Error
          ? failure.error.message
          : String(failure.error);
      if (failure.final) {
        if (job.type === LIFECYCLE_JOB_TYPES.deleteAsset) {
          // Metric: streaming_asset_deletions_total{outcome="failed"}; rule
          // StreamingAssetDeletionFailed (ADR 026). The log line stays.
          this.deletions.add(1, { outcome: 'failed' });
        }
        this.logger.error(
          `ALERT maintenance job ${job.id} (${job.type}) failed for good: ${why}. An asset left in deleting gets its job again from the lost-work reconciler.`,
        );
      } else {
        this.logger.warn(
          `Maintenance job ${job.id} (${job.type}) attempt ${job.attempt}/${job.maxAttempts} failed: ${why}; it will be retried`,
        );
      }
      return Promise.resolve();
    },
    // Every step is idempotent: a job handed back simply runs again.
    released: () => Promise.resolve(),
  };

  constructor(
    private readonly workers: JobWorkers,
    private readonly deleteAsset: DeleteAsset,
    private readonly scheduler: MaintenanceScheduler,
    private readonly settings: MaintenanceJobConsumerSettings,
    metrics: MetricsPort,
  ) {
    this.deletions = metrics.counter(METRICS.assetDeletions);
  }

  onApplicationBootstrap(): void {
    if (!this.settings.enabled) {
      this.logger.log('Maintenance job consumer is off');
      return;
    }
    this.start();
  }

  start(): void {
    if (this.consumption) return;
    this.consumption = this.workers.consume('maintenance', this.consumer);
  }

  async stop(): Promise<void> {
    const running = this.consumption;
    this.consumption = undefined;
    await running?.close();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** Runs through the scheduler, so through the job's lease: never twice at once. */
  private async runRequested(payload: JobPayload): Promise<void> {
    const name = payload.job;
    if (!isMaintenanceJobName(name)) {
      throw new Error(`No maintenance job named ${String(name)}`);
    }
    const dryRun =
      typeof payload.dryRun === 'boolean' ? payload.dryRun : undefined;
    const by =
      typeof payload.requestedBy === 'string' ? payload.requestedBy : '?';
    this.logger.log(
      `${name}: run requested by ${by}${dryRun === undefined ? '' : ` (dryRun ${dryRun})`}`,
    );
    const outcome = await this.scheduler.runRequested(
      name,
      dryRun === undefined ? {} : { dryRun },
    );
    if (outcome.kind === 'skipped') {
      this.logger.warn(
        `${name}: not run, it is running on another instance (its lease is held)`,
      );
    }
    // A failed run is logged (ALERT) and counted by the scheduler; the queue job is done.
  }
}
