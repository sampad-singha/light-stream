import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const OUT_DIR = resolve('node_modules/.cache/job-worker-process');

/**
 * Compiles `test/support/job-worker-process.ts` (and the source it imports) with tsc.
 * Vitest compiles TypeScript itself, but a separate process needs JavaScript with decorator
 * metadata. Takes a few seconds; call it once per test file, in `beforeAll`.
 */
export function compileWorkerProcess(): void {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(
    join(OUT_DIR, 'tsconfig.json'),
    JSON.stringify({
      extends: '../../../tsconfig.json',
      compilerOptions: {
        outDir: './out',
        rootDir: '../../..',
        declaration: false,
        sourceMap: false,
        incremental: false,
        types: ['node'],
      },
      files: ['../../../test/support/job-worker-process.ts'],
    }),
  );
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-p', join(OUT_DIR, 'tsconfig.json')]);
  // Outside the project's package scope (node_modules), so mark it as ESM.
  writeFileSync(join(OUT_DIR, 'out/package.json'), '{"type":"module"}');
}

export interface WorkerProcess {
  child: ChildProcess;
  /** Everything it printed so far, stdout and stderr. */
  output(): string;
  /** Kills it as a crash would (SIGKILL: no cleanup, no lock released). */
  kill(): Promise<void>;
}

/**
 * Starts the compiled worker on the test database, buckets and queues, consuming.
 * `mode`: `hang` runs a handler that never finishes; `hang-on-publish` runs the real
 * pipelines but never finishes the publishing step's copy.
 */
export function spawnWorkerProcess(
  mode: 'hang' | 'hang-on-publish',
  env: Record<string, string> = {},
): WorkerProcess {
  const child = spawn(
    process.execPath,
    [join(OUT_DIR, 'out/test/support/job-worker-process.js')],
    {
      env: {
        // Nest's config module wrote parsed values (durations in ms, no unit) back into this
        // process's env; the child must parse the originals or defaults instead.
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.startsWith('JOB_') || key === 'JOB_QUEUE_PREFIX',
          ),
        ),
        WORKER_PROCESS_MODE: mode,
        JOB_CONSUMERS_ENABLED: 'true',
        JOB_LOCK_DURATION: '1s',
        JOB_STALLED_CHECK_INTERVAL: '500ms',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => (output += String(chunk)));
  child.stderr!.on('data', (chunk: Buffer) => (output += String(chunk)));
  return {
    child,
    output: () => output,
    kill: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    },
  };
}
