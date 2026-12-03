import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { envShape } from '../../src/config/env.schema.js';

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
 * pipelines but never finishes the publishing step's copy; `hang-on-rendition` runs the real
 * pipelines, video included, but never finishes encoding the rendition named in
 * `WORKER_HANG_RENDITION`.
 */
export function spawnWorkerProcess(
  mode: 'hang' | 'hang-on-publish' | 'hang-on-rendition',
  env: Record<string, string> = {},
): WorkerProcess {
  const child = spawn(
    process.execPath,
    [join(OUT_DIR, 'out/test/support/job-worker-process.js')],
    {
      env: {
        ...childEnv(),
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

/**
 * This process's environment, minus values the child couldn't read back: Nest's config
 * module writes the parsed values of unset variables into process.env (a duration's
 * default as bare milliseconds, which needs a unit to parse). Each declared variable whose
 * value doesn't pass its own schema is left out, so the child computes it again.
 */
function childEnv(): Record<string, string> {
  const shape = envShape.shape as Record<
    string,
    { safeParse(value: unknown): { success: boolean } }
  >;
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        (!(entry[0] in shape) || shape[entry[0]]!.safeParse(entry[1]).success),
    ),
  );
}
