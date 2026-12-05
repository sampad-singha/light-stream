import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';
import type { ProcessingJobStatus } from './processing-job.js';

export const PROCESSING_TASK_KINDS = ['rendition', 'audio'] as const;
export type ProcessingTaskKind = (typeof PROCESSING_TASK_KINDS)[number];

export interface ProcessingTaskProps {
  /** Also its queue job id: `{processingJobId}-{name}`, e.g. `job_…-720p`. */
  id: string;
  processingJobId: string;
  kind: ProcessingTaskKind;
  /** `1080p`…, or `audio`. */
  name: string;
  status: ProcessingJobStatus;
  attempts: number;
  /** 0–100. */
  progress: number;
  /** This task's share of the job's progress: output pixels per frame; 0 for audio. */
  weight: number;
  /** What to produce (the encoding), fixed when the task is planned. */
  spec: Readonly<Record<string, unknown>>;
  /** What was produced (sizes, measured bitrates), once succeeded. */
  result: Readonly<Record<string, unknown>> | null;
  errorCode: string | null;
  /** First time a worker had too little disk for it; it fails after waiting too long. */
  waitingForDiskSince: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One child job of a video's processing (ADR 020): a rendition, or the audio track. Each is
 * its own queue job and retries on its own; its parent `ProcessingJob` finishes once all
 * have succeeded (the finalize job).
 */
export class ProcessingTask {
  private constructor(private props: ProcessingTaskProps) {}

  static plan(input: {
    processingJobId: string;
    kind: ProcessingTaskKind;
    name: string;
    weight: number;
    spec: Readonly<Record<string, unknown>>;
    at: Date;
  }): ProcessingTask {
    return new ProcessingTask({
      id: `${input.processingJobId}-${input.name}`,
      processingJobId: input.processingJobId,
      kind: input.kind,
      name: input.name,
      status: 'queued',
      attempts: 0,
      progress: 0,
      weight: input.weight,
      spec: input.spec,
      result: null,
      errorCode: null,
      waitingForDiskSince: null,
      startedAt: null,
      finishedAt: null,
      createdAt: input.at,
      updatedAt: input.at,
    });
  }

  /**
   * A finished rendition carried over to the job replacing a lost one (ADR 025): its
   * segments are already in storage, so it isn't encoded again.
   */
  static inherited(
    done: ProcessingTask,
    input: { processingJobId: string; at: Date },
  ): ProcessingTask {
    if (done.status !== 'succeeded') {
      throw new Error(
        `Only a succeeded task is inherited; ${done.id} is ${done.status}`,
      );
    }
    return new ProcessingTask({
      ...done.props,
      id: `${input.processingJobId}-${done.name}`,
      processingJobId: input.processingJobId,
      createdAt: input.at,
      updatedAt: input.at,
    });
  }

  static restore(props: ProcessingTaskProps): ProcessingTask {
    return new ProcessingTask({ ...props });
  }

  get id(): string {
    return this.props.id;
  }
  get processingJobId(): string {
    return this.props.processingJobId;
  }
  get kind(): ProcessingTaskKind {
    return this.props.kind;
  }
  get name(): string {
    return this.props.name;
  }
  get status(): ProcessingJobStatus {
    return this.props.status;
  }
  get attempts(): number {
    return this.props.attempts;
  }
  get spec(): Readonly<Record<string, unknown>> {
    return this.props.spec;
  }
  get result(): Readonly<Record<string, unknown>> | null {
    return this.props.result;
  }
  get waitingForDiskSince(): Date | null {
    return this.props.waitingForDiskSince;
  }
  get updatedAt(): Date {
    return this.props.updatedAt;
  }
  get isFinished(): boolean {
    return this.props.status === 'succeeded' || this.props.status === 'failed';
  }

  /** A worker lacked disk for it: it waits in the queue (no attempt used). Keeps the first time. */
  waitForDisk(at: Date): void {
    this.assertNotFinished('queued');
    this.props = {
      ...this.props,
      waitingForDiskSince: this.props.waitingForDiskSince ?? at,
      updatedAt: at,
    };
  }

  start(at: Date): void {
    this.assertNotFinished('running');
    this.props = {
      ...this.props,
      status: 'running',
      attempts: this.props.attempts + 1,
      errorCode: null,
      startedAt: this.props.startedAt ?? at,
      updatedAt: at,
    };
  }

  succeed(result: Readonly<Record<string, unknown>>, at: Date): void {
    this.assertRunning('succeeded');
    this.props = {
      ...this.props,
      status: 'succeeded',
      progress: 100,
      result,
      finishedAt: at,
      updatedAt: at,
    };
  }

  retryLater(errorCode: string, at: Date): void {
    this.assertRunning('queued');
    if (!errorCode) throw new MissingErrorCodeError('ProcessingTask', this.id);
    this.props = { ...this.props, status: 'queued', errorCode, updatedAt: at };
  }

  release(at: Date): void {
    this.assertRunning('queued');
    this.props = { ...this.props, status: 'queued', updatedAt: at };
  }

  fail(errorCode: string, at: Date): void {
    this.assertNotFinished('failed');
    if (!errorCode) throw new MissingErrorCodeError('ProcessingTask', this.id);
    this.props = {
      ...this.props,
      status: 'failed',
      errorCode,
      finishedAt: at,
      updatedAt: at,
    };
  }

  toProps(): Readonly<ProcessingTaskProps> {
    return { ...this.props };
  }

  private assertRunning(to: string): void {
    if (this.props.status !== 'running') {
      throw new InvalidStateTransitionError(
        'ProcessingTask',
        this.id,
        this.props.status,
        to,
      );
    }
  }

  private assertNotFinished(to: string): void {
    if (this.isFinished) {
      throw new InvalidStateTransitionError(
        'ProcessingTask',
        this.id,
        this.props.status,
        to,
      );
    }
  }
}
