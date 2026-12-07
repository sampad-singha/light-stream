import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { DomainError } from '../../../../common/errors/domain-error.js';
import type { JobRun } from '../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { JobDeferral } from '../../../../common/jobs/job-errors.js';
import { PipelineHandlers } from './pipeline-handlers.js';
import { PipelineSettings } from './pipeline-settings.js';
import { ProcessingMetrics } from './processing-metrics.js';
import { isPipeline } from './processing-queues.js';

/** The job names a pipeline the worker has no handler for. A deployment error, not the file's. */
export class PipelineNotAvailableError extends DomainError {
  readonly code = 'PIPELINE_NOT_AVAILABLE';

  constructor(pipeline: string) {
    super(`No handler is registered for the ${pipeline} pipeline`);
  }
}

/**
 * Runs one attempt of a processing job (ADR 018):
 *
 * 1. In one transaction: the job starts (attempt counted) and the asset moves to
 *    `processing` on its first attempt, with its outbox event.
 * 2. The pipeline handler does the work, aborting when the run's signal fires.
 * 3. The job is marked `succeeded`. The handler, not this, moves the asset to `ready`.
 *
 * A job the database already finished (`succeeded`, `failed`) or no longer has is skipped,
 * so the queue running it again (its worker died after the commit) changes nothing. Errors
 * propagate: the queue retries, and `RecordProcessingFailure` records the outcome.
 */
@Injectable()
export class RunProcessingJob {
  private readonly logger = new Logger(RunProcessingJob.name);

  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly assets: AssetRepository,
    private readonly handlers: PipelineHandlers,
    private readonly settings: PipelineSettings,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
    private readonly metrics: ProcessingMetrics,
  ) {}

  async execute(run: JobRun): Promise<void> {
    const pipeline = run.type;
    const handler = isPipeline(pipeline)
      ? this.handlers.get(pipeline)
      : undefined;
    if (!isPipeline(pipeline)) throw new PipelineNotAvailableError(pipeline);
    if (!handler) {
      // Switched off (PIPELINE_*_ENABLED): the job waits, no attempt used (ADR 021).
      throw new JobDeferral(
        this.settings.disabledRecheckMs,
        `the ${pipeline} pipeline is switched off`,
      );
    }

    const assetId = await this.start(run.id);
    if (!assetId) return;

    const outcome = await handler({
      jobId: run.id,
      assetId,
      pipeline,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      signal: run.signal,
    });
    if (outcome === 'handed_off') {
      this.logger.log(`Job ${run.id} continues in its child jobs`);
      return;
    }

    const succeeded = await this.transaction.run(async () => {
      const job = await this.jobs.findById(run.id);
      if (job?.status !== 'running') {
        this.logger.warn(
          `Job ${run.id} finished its work but is ${job?.status ?? 'gone'} in the database; leaving it`,
        );
        return false;
      }
      job.succeed(this.clock.now());
      await this.jobs.save(job);
      return true;
    });
    if (succeeded) this.metrics.jobSucceeded(pipeline);
  }

  /** The asset to process, or `null` when there is nothing to run. */
  private start(jobId: string): Promise<string | null> {
    return this.transaction.run(async () => {
      const job = await this.jobs.findById(jobId);
      if (!job) {
        this.logger.warn(`Job ${jobId} no longer exists; skipping it`);
        return null;
      }
      if (job.isFinished) {
        this.logger.debug(`Job ${jobId} is already ${job.status}; skipping it`);
        return null;
      }
      const asset = await this.assets.findById(job.assetId);
      const now = this.clock.now();
      if (asset?.status !== 'queued' && asset?.status !== 'processing') {
        // Deleted or changed while it waited: nothing to process. The asset is left as is.
        job.fail('ASSET_NOT_PROCESSABLE', now);
        await this.jobs.save(job);
        this.logger.warn(
          `Job ${jobId}: asset ${job.assetId} is ${asset?.status ?? 'gone'}, not processing it`,
        );
        return null;
      }

      job.start(now);
      if (asset.status === 'queued') {
        asset.transitionTo('processing', { at: now });
        await this.assets.save(asset);
      }
      await this.jobs.save(job);
      return asset.id;
    });
  }
}
