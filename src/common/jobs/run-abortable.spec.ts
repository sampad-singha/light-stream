import { spawn } from 'node:child_process';
import { JobTimeoutError, WorkerShutdownError } from './job-errors.js';
import { runAbortable } from './run-abortable.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Work that only ends when its signal aborts, like a well-behaved long task. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), {
      once: true,
    });
  });
}

describe('runAbortable', () => {
  it('returns the result of work that finishes in time', async () => {
    await expect(
      runAbortable(async () => 'done', { timeoutMs: 1000, graceMs: 100 }),
    ).resolves.toBe('done');
  });

  it("passes on the work's own error", async () => {
    const error = new Error('boom');
    await expect(
      runAbortable(() => Promise.reject(error), {
        timeoutMs: 1000,
        graceMs: 100,
      }),
    ).rejects.toBe(error);
  });

  it('passes on a synchronous throw', async () => {
    await expect(
      runAbortable(
        () => {
          throw new Error('sync');
        },
        { timeoutMs: 1000, graceMs: 100 },
      ),
    ).rejects.toThrow('sync');
  });

  it('aborts on timeout and rejects with JobTimeoutError', async () => {
    let seen: AbortSignal | undefined;
    const result = runAbortable(
      (signal) => {
        seen = signal;
        return untilAborted(signal);
      },
      { timeoutMs: 30, graceMs: 1000 },
    );

    const error = await result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobTimeoutError);
    expect((error as JobTimeoutError).code).toBe('PROCESSING_TIMEOUT');
    expect(seen?.aborted).toBe(true);
  });

  it('kills a child process on timeout', async () => {
    let child: ReturnType<typeof spawn> | undefined;
    const result = runAbortable(
      (signal) => {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          signal,
          stdio: 'ignore',
        });
        child.on('error', () => undefined); // the AbortError emitted on kill
        // Settles only once the process is really gone, as a pipeline step would.
        return new Promise<void>((resolve, reject) =>
          child!.on('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`exited: ${code}`)),
          ),
        );
      },
      { timeoutMs: 200, graceMs: 5000 },
    );

    await expect(result).rejects.toBeInstanceOf(JobTimeoutError);
    expect(child?.killed).toBe(true);
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
  });

  it('passes on an outside abort with its reason', async () => {
    const shutdown = new AbortController();
    const result = runAbortable((signal) => untilAborted(signal), {
      timeoutMs: 10_000,
      graceMs: 1000,
      signals: [shutdown.signal],
    });
    shutdown.abort(new WorkerShutdownError());

    await expect(result).rejects.toBeInstanceOf(WorkerShutdownError);
  });

  it('keeps the result of work that finishes anyway after an abort', async () => {
    const result = runAbortable(
      async () => {
        await sleep(60);
        return 'finished';
      },
      { timeoutMs: 20, graceMs: 1000 },
    );

    await expect(result).resolves.toBe('finished');
  });

  it('gives up on work that ignores the abort, after the grace', async () => {
    const abandoned = vi.fn();
    const started = Date.now();
    const result = runAbortable(() => new Promise<never>(() => undefined), {
      timeoutMs: 20,
      graceMs: 50,
      onAbandoned: abandoned,
    });

    await expect(result).rejects.toBeInstanceOf(JobTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    expect(abandoned).toHaveBeenCalledWith(expect.any(JobTimeoutError));
  });

  it('does not call onAbandoned when the work stops in time', async () => {
    const abandoned = vi.fn();
    await runAbortable((signal) => untilAborted(signal), {
      timeoutMs: 10,
      graceMs: 1000,
      onAbandoned: abandoned,
    }).catch(() => undefined);
    await sleep(20);

    expect(abandoned).not.toHaveBeenCalled();
  });
});
