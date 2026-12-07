import { performance } from 'node:perf_hooks';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { Tracing } from '../../../../common/telemetry/tracing.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { isDeletedOrDeleting } from '../../domain/asset-status.js';
import { AssetDeletedError, AssetNotFoundError } from '../../domain/errors.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import type { PipelineRun } from './pipeline-handlers.js';
import type { PipelineStep } from './pipeline-step.js';
import { ProcessingCancellation } from './processing-cancellation.js';
import { ProcessingMetrics } from './processing-metrics.js';

/**
 * Runs a pipeline's steps in order, with checkpoints (plan Task 8, ADR 019). A step whose
 * checkpoint the `ProcessingJob` already has is skipped, so a retry after a failure or a
 * dead worker resumes where the last attempt stopped. Each step's results and its
 * checkpoint commit in one transaction.
 *
 * An asset being deleted stops the run (ADR 024): checked before each step and in each
 * commit, and watched while a step runs (its signal aborts). The job then fails with
 * `ASSET_DELETED`, permanently.
 *
 * Each step runs in its own span and records its duration (ADR 026); its checkpoint keeps
 * when it started, for the admin history.
 */
@Injectable()
export class PipelineRunner {
  private readonly logger = new Logger(PipelineRunner.name);

  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly assets: AssetRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly transaction: TransactionRunner,
    private readonly cancellation: ProcessingCancellation,
    private readonly clock: Clock,
    private readonly tracing: Tracing,
    private readonly metrics: ProcessingMetrics,
  ) {}

  async run(steps: readonly PipelineStep[], run: PipelineRun): Promise<void> {
    const watch = this.cancellation.watch(run.assetId, run.signal);
    try {
      await this.runSteps(steps, { ...run, signal: watch.signal });
    } catch (error) {
      throw watch.translate(error);
    } finally {
      watch.stop();
    }
  }

  private async runSteps(
    steps: readonly PipelineStep[],
    run: PipelineRun,
  ): Promise<void> {
    const session = await this.sessions.findByAssetId(run.assetId);
    if (!session) {
      throw new Error(`Asset ${run.assetId} has no upload session`);
    }

    for (const step of steps) {
      const job = await this.jobs.findById(run.jobId);
      if (!job) throw new Error(`Job ${run.jobId} no longer exists`);
      if (job.isStepDone(step.name)) {
        this.logger.debug(
          `Job ${run.jobId}: ${step.name} already done, skipped`,
        );
        continue;
      }
      run.signal.throwIfAborted();

      await this.tracing.inSpan(
        `step ${step.name}`,
        {
          attributes: {
            'pipeline.name': run.pipeline,
            'pipeline.step': step.name,
            'asset.id': run.assetId,
          },
        },
        () => this.timed(step, run, session),
      );
      this.logger.debug(`Job ${run.jobId}: ${step.name} done`);
    }
  }

  /** One step and its commit, timed (`streaming_processing_step_duration_seconds`). */
  private async timed(
    step: PipelineStep,
    run: PipelineRun,
    session: NonNullable<
      Awaited<ReturnType<UploadSessionRepository['findByAssetId']>>
    >,
  ): Promise<void> {
    const started = performance.now();
    const startedAt = this.clock.now();
    const finished = (succeeded: boolean) =>
      this.metrics.stepFinished({
        pipeline: run.pipeline,
        step: step.name,
        succeeded,
        durationMs: performance.now() - started,
      });
    try {
      const asset = await this.assets.findById(run.assetId);
      if (!asset) throw new AssetNotFoundError(run.assetId);
      if (isDeletedOrDeleting(asset.status)) {
        throw new AssetDeletedError(asset.id, asset.status);
      }
      const commit = await step.run({ run, asset, session });

      await this.transaction.run(async () => {
        if (commit) {
          const fresh = await this.assets.findById(run.assetId);
          if (!fresh) throw new AssetNotFoundError(run.assetId);
          if (isDeletedOrDeleting(fresh.status)) {
            throw new AssetDeletedError(fresh.id, fresh.status);
          }
          await commit(fresh);
          await this.assets.save(fresh);
        }
        const current = await this.jobs.findById(run.jobId);
        if (!current) throw new Error(`Job ${run.jobId} no longer exists`);
        current.completeStep(step.name, this.clock.now(), startedAt);
        await this.jobs.save(current);
      });
      finished(true);
    } catch (error) {
      finished(false);
      throw error;
    }
  }
}
