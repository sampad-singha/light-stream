/**
 * Background jobs (ADR 018). One queue per workload, so a video backlog never holds up
 * documents. Webhooks don't use a queue: the outbox table is their queue (ADR 022).
 */
export const JOB_QUEUES = [
  'video',
  'document',
  'image',
  'maintenance',
] as const;
export type JobQueueName = (typeof JOB_QUEUES)[number];

export type JobPayload = Readonly<Record<string, unknown>>;

export interface JobToEnqueue {
  queue: JobQueueName;
  /**
   * Unique and stable for the work it stands for (for processing, the `ProcessingJob` id).
   * Enqueueing an id the queue still holds, in any state, does nothing.
   */
  id: string;
  /** What to do; consumers dispatch on it. */
  type: string;
  /** Only "do X for Y": the database holds the state (plan rule 2). */
  payload: JobPayload;
  /** This job's own timeout per attempt, instead of its queue's (e.g. from a video's length). */
  timeoutMs?: number;
}

/**
 * A fan-out: the children run independently (each with its own retries), and the parent runs
 * once every child has succeeded. A child that fails for good fails the parent too, which
 * then never runs (ADR 020).
 */
export interface JobFlow {
  parent: JobToEnqueue;
  children: readonly JobToEnqueue[];
}

/** What a queue holds now (ADR 026): for the queue gauges and the admin view. */
export interface QueueStats {
  readonly queue: JobQueueName;
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  /** Failed for good and still kept (`JOB_KEEP_FAILED`). */
  readonly failed: number;
  /**
   * When the oldest waiting job was added, or last started if it ran before (a retry):
   * `null` when nothing waits.
   */
  readonly oldestWaitingSince: Date | null;
}

/** Port: puts jobs on queues. Both runtimes use it. */
export abstract class JobQueue {
  /** Resolves once the queue holds the job (or already held it). */
  abstract enqueue(job: JobToEnqueue): Promise<void>;

  /** Enqueues a whole flow. Ids the queue still holds are left as they are. */
  abstract enqueueFlow(flow: JobFlow): Promise<void>;

  /**
   * Whether the queue holds the job in a state that will still run it: waiting, delayed,
   * active, or waiting for its children. `false` for a finished job or one it doesn't hold
   * (e.g. after a Redis flush). The reconciler decides with this (ADR 025).
   */
  abstract isLive(queue: JobQueueName, id: string): Promise<boolean>;

  /**
   * Enqueues the job even if the queue still holds a finished one with the same id (which
   * `enqueue` would leave as is): the finished one is removed first. A live one is left alone.
   */
  abstract requeue(job: JobToEnqueue): Promise<void>;

  /** Counts by state and the oldest waiting job. Reads Redis only. */
  abstract stats(queue: JobQueueName): Promise<QueueStats>;
}

/** A job as handed to a consumer. */
export interface JobInfo {
  id: string;
  queue: JobQueueName;
  type: string;
  payload: JobPayload;
  /** 1-based. A run a dead worker interrupted is repeated under the same number. */
  attempt: number;
  maxAttempts: number;
}

/** One attempt of a job. */
export interface JobRun extends JobInfo {
  /**
   * Aborted when the attempt times out or the worker shuts down. The work must stop when it
   * fires: pass it to child processes (`spawn(..., { signal })`), streams and requests.
   */
  signal: AbortSignal;
}

export interface JobConsumer {
  /**
   * Runs one attempt. Throwing fails it; the queue retries it per the queue's policy, unless
   * the error is permanent (`isPermanentFailure`): then the job fails on this attempt.
   */
  run(job: JobRun): Promise<void>;
  /**
   * An attempt failed. `final`: the job won't run again (no attempt left, a permanent error,
   * or interrupted too often). Called before the queue records the failure whenever the worker is alive to do
   * so, so the database learns first; must be idempotent.
   */
  failed(
    job: JobInfo,
    failure: { error: unknown; final: boolean },
  ): Promise<void>;
  /**
   * The worker shut down before the attempt finished. The job went back to its queue without
   * using an attempt, and runs again on any worker.
   */
  released(job: JobInfo): Promise<void>;
}

/** A running consumer of one queue. */
export interface JobConsumption {
  /**
   * Stops taking jobs, lets running ones finish within the shutdown grace, then stops and
   * releases the rest.
   */
  close(): Promise<void>;
}

/** Port: runs consumers. Only the worker runtime calls it. */
export abstract class JobWorkers {
  /** Starts consuming `queue` in this process, at the queue's configured concurrency. */
  abstract consume(queue: JobQueueName, consumer: JobConsumer): JobConsumption;
}
