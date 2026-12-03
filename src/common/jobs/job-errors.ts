import { DomainError } from '../errors/domain-error.js';

/**
 * Whether retrying can't help: the input itself is the problem (a disguised file, a size
 * that doesn't match). Such errors declare `readonly permanent = true`; the job fails on that
 * attempt, without retries. Everything else, unknown errors included, is transient.
 */
export function isPermanentFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { permanent?: unknown }).permanent === true
  );
}

/** The attempt ran past its queue's timeout and was aborted. */
export class JobTimeoutError extends DomainError {
  readonly code = 'PROCESSING_TIMEOUT';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(readonly timeoutMs: number) {
    super(`The job ran longer than ${timeoutMs} ms and was stopped`);
    this.details = { timeoutMs };
  }
}

/**
 * The job's worker died while running it more often than allowed (a job that crashes its
 * worker every time must not loop forever).
 */
export class JobInterruptedError extends DomainError {
  readonly code = 'PROCESSING_INTERRUPTED';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(readonly interruptions: number) {
    super(
      `The job's worker stopped while running it ${interruptions} times; giving up`,
    );
    this.details = { interruptions };
  }
}

/**
 * Thrown by a consumer that can't run the job yet (not enough disk): the job goes back to
 * its queue for `delayMs` without using an attempt (ADR 020).
 */
export class JobDeferral extends Error {
  constructor(
    readonly delayMs: number,
    reason: string,
  ) {
    super(reason);
    this.name = 'JobDeferral';
  }
}

/** Abort reason when the worker shuts down: the job goes back to its queue, no attempt used. */
export class WorkerShutdownError extends Error {
  constructor() {
    super('The worker is shutting down');
    this.name = 'WorkerShutdownError';
  }
}
