import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import type { JobInfo } from '../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import type { ProcessingPipeline } from '../../domain/processing-job.js';
import { failureKind, ProcessingMetrics } from './processing-metrics.js';
import { processingErrorCode } from './processing-queues.js';

export type FailureOutcome =
  /** Another attempt follows; the job waits `queued` with the attempt's errorCode. */
  | { kind: 'retrying'; errorCode: string }
  /** No attempt left: the job and the asset are `failed`, with an outbox event. */
  | { kind: 'failed'; errorCode: string; assetId: string }
  /** The database already finished the job, or no longer has it: nothing to record. */
  | { kind: 'ignored' };

/**
 * Records a failed attempt of a processing job, before the queue does (ADR 018). On the
 * final one, in one transaction: the job `failed`, the asset `failed` with the errorCode
 * (via `processing` if it never got there), and the outbox event. Idempotent.
 */
@Injectable()
export class RecordProcessingFailure {
  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly assets: AssetRepository,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
    private readonly metrics: ProcessingMetrics,
  ) {}

  execute(
    info: JobInfo,
    failure: { error: unknown; final: boolean },
  ): Promise<FailureOutcome> {
    return this.record(info.id, failure);
  }

  /** The same, by processing job id (a video's finalize job or one of its tasks failed). */
  async record(
    processingJobId: string,
    failure: { error: unknown; final: boolean },
  ): Promise<FailureOutcome> {
    const errorCode = processingErrorCode(failure.error);
    let failedPipeline: ProcessingPipeline | undefined;
    const outcome = await this.transaction.run(
      async (): Promise<FailureOutcome> => {
        const job = await this.jobs.findById(processingJobId);
        if (!job || job.isFinished) return { kind: 'ignored' };
        const now = this.clock.now();

        if (!failure.final) {
          // A start that never committed left it `queued`: nothing to undo.
          if (job.status === 'running') {
            job.retryLater(errorCode, now);
            await this.jobs.save(job);
          }
          return { kind: 'retrying', errorCode };
        }

        const asset = await this.assets.findById(job.assetId);
        if (asset?.status === 'queued') {
          asset.transitionTo('processing', { at: now });
        }
        if (asset?.status === 'processing') {
          asset.transitionTo('failed', { at: now, errorCode });
        }
        if (asset?.pendingEvents.length) await this.assets.save(asset);
        job.fail(errorCode, now);
        await this.jobs.save(job);
        failedPipeline = job.pipeline;
        return { kind: 'failed', errorCode, assetId: job.assetId };
      },
    );
    if (outcome.kind === 'failed' && failedPipeline) {
      this.metrics.jobFailed(
        failedPipeline,
        errorCode,
        failureKind(failure.error, errorCode),
      );
    }
    return outcome;
  }
}

/**
 * A shutting-down worker handed a running job back to its queue: the job is `queued` again,
 * with no error. Idempotent.
 */
@Injectable()
export class ReleaseProcessingJob {
  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  execute(jobId: string): Promise<void> {
    return this.transaction.run(async () => {
      const job = await this.jobs.findById(jobId);
      if (job?.status !== 'running') return;
      job.release(this.clock.now());
      await this.jobs.save(job);
    });
  }
}
