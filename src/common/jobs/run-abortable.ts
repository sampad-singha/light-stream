import { JobTimeoutError } from './job-errors.js';

export interface AbortableOptions {
  /** The signal aborts with a `JobTimeoutError` after this long. */
  timeoutMs: number;
  /** After an abort, how long the work has to settle before it is given up on. */
  graceMs: number;
  /** Other reasons to stop (worker shutdown, a cancellation); their reason is passed on. */
  signals?: readonly AbortSignal[];
  /** The work ignored the abort for `graceMs`, so it may still be running. */
  onAbandoned?: (reason: unknown) => void;
}

/**
 * Runs `work` with a signal that aborts on timeout or when any outside signal does. BullMQ
 * has no job timeout of its own (ADR 018), so this is it, and it stops the work instead of
 * only reporting a failure: the work must honour the signal (e.g. `spawn(..., { signal })`
 * kills the child process).
 *
 * - Work that settles before any abort: its result or error.
 * - Work that fails after an abort: rejects with the abort's reason (`JobTimeoutError`,
 *   `WorkerShutdownError`…), so the caller knows why it stopped.
 * - Work that still finishes after an abort: its result; the work is done.
 * - Work that hasn't settled `graceMs` after the abort: rejects with the abort's reason and
 *   calls `onAbandoned`.
 */
export function runAbortable<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options: AbortableOptions,
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(
    () => controller.abort(new JobTimeoutError(options.timeoutMs)),
    options.timeoutMs,
  );
  const unlinks: (() => void)[] = [];
  for (const outside of options.signals ?? []) {
    if (outside.aborted) {
      controller.abort(outside.reason);
      break;
    }
    const forward = () => controller.abort(outside.reason);
    outside.addEventListener('abort', forward, { once: true });
    unlinks.push(() => outside.removeEventListener('abort', forward));
  }

  return new Promise<T>((resolve, reject) => {
    let grace: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
      for (const unlink of unlinks) unlink();
      settle();
    };
    const onAbort = () => {
      grace = setTimeout(
        () =>
          finish(() => {
            options.onAbandoned?.(signal.reason);
            reject(signal.reason);
          }),
        options.graceMs,
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    let running: Promise<T>;
    try {
      running = work(signal);
    } catch (error) {
      running = Promise.reject(error);
    }
    running.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) =>
        finish(() => reject(signal.aborted ? signal.reason : error)),
    );
  });
}
