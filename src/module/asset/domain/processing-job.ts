import type { AssetType } from './asset-status.js';
import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';

/** One pipeline per asset type. */
export type ProcessingPipeline = AssetType;

export const PROCESSING_JOB_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
] as const;
export type ProcessingJobStatus = (typeof PROCESSING_JOB_STATUSES)[number];

export interface Checkpoint {
  step: string;
  completedAt: Date;
}

export interface ProcessingJobProps {
  id: string;
  assetId: string;
  pipeline: ProcessingPipeline;
  status: ProcessingJobStatus;
  attempts: number;
  checkpoints: readonly Checkpoint[];
  progress: number;
  errorCode: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Processing of one asset by one pipeline; its id is also the queue's job id (ADR 018).
 * Completed steps are checkpointed, so a retry (a new attempt of the same job) skips them.
 *
 * `queued → running → succeeded | failed`, and back to `queued` between attempts or when a
 * shutting-down worker hands it back. `succeeded` and `failed` are final: an admin retry
 * creates a new job, so each keeps its own attempt history.
 */
export class ProcessingJob {
  private constructor(private props: ProcessingJobProps) {}

  static create(input: {
    id: string;
    assetId: string;
    pipeline: ProcessingPipeline;
    at: Date;
  }): ProcessingJob {
    return new ProcessingJob({
      id: input.id,
      assetId: input.assetId,
      pipeline: input.pipeline,
      status: 'queued',
      attempts: 0,
      checkpoints: [],
      progress: 0,
      errorCode: null,
      startedAt: null,
      finishedAt: null,
      createdAt: input.at,
      updatedAt: input.at,
    });
  }

  static restore(props: ProcessingJobProps): ProcessingJob {
    return new ProcessingJob({ ...props, checkpoints: [...props.checkpoints] });
  }

  get id(): string {
    return this.props.id;
  }
  get assetId(): string {
    return this.props.assetId;
  }
  get status(): ProcessingJobStatus {
    return this.props.status;
  }
  get attempts(): number {
    return this.props.attempts;
  }
  get checkpoints(): readonly Checkpoint[] {
    return this.props.checkpoints;
  }
  get pipeline(): ProcessingPipeline {
    return this.props.pipeline;
  }
  get errorCode(): string | null {
    return this.props.errorCode;
  }
  /** `succeeded` or `failed`: it never runs again. */
  get isFinished(): boolean {
    return this.props.status === 'succeeded' || this.props.status === 'failed';
  }

  /**
   * A worker picked the job up. Allowed from `queued`, and from `running` (a stalled
   * attempt whose worker died is taken over).
   */
  start(at: Date): void {
    if (this.isFinished) {
      throw new InvalidStateTransitionError(
        'ProcessingJob',
        this.id,
        this.props.status,
        'running',
      );
    }
    this.props = {
      ...this.props,
      status: 'running',
      attempts: this.props.attempts + 1,
      errorCode: null,
      startedAt: this.props.startedAt ?? at,
      finishedAt: null,
      updatedAt: at,
    };
  }

  isStepDone(step: string): boolean {
    return this.props.checkpoints.some((c) => c.step === step);
  }

  /** Idempotent: checkpointing a step twice keeps the first record. */
  completeStep(step: string, at: Date): void {
    this.assertRunning('running');
    if (this.isStepDone(step)) return;
    this.props = {
      ...this.props,
      checkpoints: [...this.props.checkpoints, { step, completedAt: at }],
      updatedAt: at,
    };
  }

  reportProgress(percent: number, at: Date): void {
    this.assertRunning('running');
    this.props = {
      ...this.props,
      progress: Math.max(0, Math.min(100, Math.round(percent))),
      updatedAt: at,
    };
  }

  succeed(at: Date): void {
    this.assertRunning('succeeded');
    this.props = {
      ...this.props,
      status: 'succeeded',
      progress: 100,
      finishedAt: at,
      updatedAt: at,
    };
  }

  /** The attempt failed and another one follows; the job waits in its queue meanwhile. */
  retryLater(errorCode: string, at: Date): void {
    this.assertRunning('queued');
    if (!errorCode) throw new MissingErrorCodeError('ProcessingJob', this.id);
    this.props = { ...this.props, status: 'queued', errorCode, updatedAt: at };
  }

  /** A shutting-down worker handed the attempt back unfinished; it doesn't count as a failure. */
  release(at: Date): void {
    this.assertRunning('queued');
    this.props = { ...this.props, status: 'queued', updatedAt: at };
  }

  /**
   * Final failure. Also allowed from `queued`: a job can be given up on without a running
   * attempt (its start never committed, or it was interrupted too often).
   */
  fail(errorCode: string, at: Date): void {
    if (this.isFinished) {
      throw new InvalidStateTransitionError(
        'ProcessingJob',
        this.id,
        this.props.status,
        'failed',
      );
    }
    if (!errorCode) throw new MissingErrorCodeError('ProcessingJob', this.id);
    this.props = {
      ...this.props,
      status: 'failed',
      errorCode,
      finishedAt: at,
      updatedAt: at,
    };
  }

  toProps(): Readonly<ProcessingJobProps> {
    return { ...this.props, checkpoints: [...this.props.checkpoints] };
  }

  private assertRunning(to: string): void {
    if (this.props.status !== 'running') {
      throw new InvalidStateTransitionError(
        'ProcessingJob',
        this.id,
        this.props.status,
        to,
      );
    }
  }
}
