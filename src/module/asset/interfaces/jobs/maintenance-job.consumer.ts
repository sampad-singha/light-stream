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
} from '../../../../common/jobs/job-queue.port.js';
import { DeleteAsset } from '../../application/lifecycle/delete-asset.js';
import {
  assetIdOf,
  LIFECYCLE_JOB_TYPES,
} from '../../application/lifecycle/lifecycle-jobs.js';

export abstract class MaintenanceJobConsumerSettings {
  /** `JOB_CONSUMERS_ENABLED`. */
  enabled: boolean;
}

/**
 * Consumes the `maintenance` queue in the worker: asset deletion (ADR 024). Scheduled
 * maintenance doesn't go through a queue: the scheduler runs it (ADR 025).
 */
@Injectable()
export class MaintenanceJobConsumer
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(MaintenanceJobConsumer.name);
  private consumption: JobConsumption | undefined;
  private readonly consumer: JobConsumer = {
    run: async (job) => {
      switch (job.type) {
        case LIFECYCLE_JOB_TYPES.deleteAsset: {
          await this.deleteAsset.execute(assetIdOf(job.payload));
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
        // TODO(Task 15): a metric and an alert rule; until then this log line is the alert.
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
    private readonly settings: MaintenanceJobConsumerSettings,
  ) {}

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
}
