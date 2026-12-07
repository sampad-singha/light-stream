import { Injectable } from '@nestjs/common';
import {
  isPermanentFailure,
  JobInterruptedError,
} from '../../../../common/jobs/job-errors.js';
import { METRICS } from '../../../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../../../common/telemetry/metrics.port.js';
import type { ProcessingPipeline } from '../../domain/processing-job.js';

/** Why a job failed, for alerting: only `transient` and `lost` count towards a failure spike. */
export type FailureKind = 'permanent' | 'transient' | 'lost';

/** The error codes of work the worker or the queue lost (ADR 025). */
const LOST_CODES = new Set(['JOB_LOST', 'PROCESSING_LOST']);

export function failureKind(error: unknown, errorCode: string): FailureKind {
  if (isPermanentFailure(error)) return 'permanent';
  if (error instanceof JobInterruptedError || LOST_CODES.has(errorCode)) {
    return 'lost';
  }
  return 'transient';
}

/**
 * The processing metrics (ADR 026 §1), recorded where a processing job reaches its end in the
 * database, so each job counts once whatever path finished it.
 */
@Injectable()
export class ProcessingMetrics {
  private readonly jobs;
  private readonly failures;
  private readonly recoveries;
  private readonly lost;
  private readonly steps;
  private readonly disk;
  private readonly deletions;

  constructor(metrics: MetricsPort) {
    this.jobs = metrics.counter(METRICS.processingJobs);
    this.failures = metrics.counter(METRICS.processingFailures);
    this.recoveries = metrics.counter(METRICS.processingRecoveries);
    this.lost = metrics.counter(METRICS.processingLost);
    this.steps = metrics.histogram(METRICS.processingStepDuration);
    this.disk = metrics.counter(METRICS.workerDiskInsufficient);
    this.deletions = metrics.counter(METRICS.assetDeletions);
  }

  jobSucceeded(pipeline: ProcessingPipeline): void {
    this.jobs.add(1, { pipeline, outcome: 'succeeded' });
  }

  /** A job failed for good (no attempt left, or a permanent error). */
  jobFailed(
    pipeline: ProcessingPipeline,
    errorCode: string,
    kind: FailureKind,
  ): void {
    this.jobs.add(1, { pipeline, outcome: `failed_${kind}` });
    this.failures.add(1, { pipeline, error_code: errorCode, kind });
  }

  /**
   * The reconciler found a job lost: replaced by a new one, or, past the recovery limit, the
   * asset failed with PROCESSING_LOST (an alert).
   */
  jobLost(pipeline: ProcessingPipeline, outcome: 'recovered' | 'failed'): void {
    this.jobFailed(
      pipeline,
      outcome === 'recovered' ? 'JOB_LOST' : 'PROCESSING_LOST',
      'lost',
    );
    if (outcome === 'recovered') this.recoveries.add(1, { pipeline });
    else this.lost.add(1, { pipeline });
  }

  stepFinished(input: {
    pipeline: ProcessingPipeline;
    step: string;
    succeeded: boolean;
    durationMs: number;
  }): void {
    this.steps.record(input.durationMs / 1000, {
      pipeline: input.pipeline,
      step: input.step,
      outcome: input.succeeded ? 'succeeded' : 'failed',
    });
  }

  /** A video task gave up waiting for disk (an alert). */
  diskInsufficient(): void {
    this.disk.add(1);
  }

  /** An asset delete job finished: deleted, or failed for good (an alert). */
  deletion(outcome: 'deleted' | 'failed'): void {
    this.deletions.add(1, { outcome });
  }
}
