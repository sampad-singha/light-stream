import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { E2E_PROJECT, e2eSettings } from './e2e-env.js';

const run = promisify(execFile);

/** `docker compose` on the E2E project only: never the dev stack. */
function args(rest: string[]): string[] {
  return [
    'compose',
    '-p',
    E2E_PROJECT,
    '-f',
    'docker-compose.e2e.yml',
    // The load stack's overlay (ops/load/run.ts).
    ...(process.env.E2E_COMPOSE_EXTRA_FILES ?? '')
      .split(',')
      .filter(Boolean)
      .flatMap((file) => ['-f', file]),
    // The R2 release check: the same stack, the api and the worker on a real R2 bucket.
    ...(process.env.E2E_STORAGE === 'r2'
      ? ['-f', 'docker-compose.e2e.r2.yml']
      : []),
    ...rest,
  ];
}

export function composeSync(rest: string[], timeoutMs = 600_000): string {
  return execFileSync('docker', args(rest), {
    encoding: 'utf8',
    env: process.env,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export async function compose(
  rest: string[],
  timeoutMs = 300_000,
): Promise<string> {
  const { stdout } = await run('docker', args(rest), {
    encoding: 'utf8',
    env: process.env,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
}

export type AppService = 'api' | 'worker' | 'worker-small-disk';

/** Starts services and waits until their health checks pass. */
export async function startServices(...services: string[]): Promise<void> {
  await compose([
    '--profile',
    'small-disk',
    'up',
    '-d',
    '--wait',
    '--no-deps',
    ...services,
  ]);
}

/** SIGKILL, as a crash or an OOM kill: no shutdown hook runs, no lock is released. */
export async function killService(service: AppService): Promise<void> {
  await compose(['--profile', 'small-disk', 'kill', '-s', 'SIGKILL', service]);
}

export async function stopService(service: string): Promise<void> {
  await compose(['--profile', 'small-disk', 'stop', service]);
}

/** `docker compose restart`: a clean stop and start (e.g. PostgreSQL mid-job). */
export async function restartService(service: string): Promise<void> {
  await compose(['restart', service]);
}

/** A service's log lines (JSON from the api and the worker) since the given time. */
export async function serviceLogs(
  service: string,
  since?: Date,
): Promise<string[]> {
  const out = await compose([
    '--profile',
    'small-disk',
    'logs',
    '--no-color',
    '--no-log-prefix',
    ...(since ? ['--since', since.toISOString()] : []),
    service,
  ]);
  return out.split('\n').filter(Boolean);
}

/** Parsed JSON log lines of a service. */
export async function jsonLogs(
  service: string,
  since?: Date,
): Promise<Record<string, unknown>[]> {
  return (await serviceLogs(service, since)).flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

/** Keeps every container's log for the CI artifact (test-results/e2e). */
export function saveComposeLogs(): void {
  try {
    const dir = join('test-results', 'e2e');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'compose.log'),
      composeSync(
        ['--profile', 'small-disk', 'logs', '--no-color', '-t'],
        120_000,
      ),
    );
  } catch (error) {
    console.warn('Could not save the compose logs:', error);
  }
}

/** Polls a URL until it answers 2xx. */
export async function waitForHttp(url: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not come up`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The api and the worker both ready again (after a restart or a kill). */
export async function waitForStackReady(timeoutMs = 180_000): Promise<void> {
  const settings = e2eSettings();
  await waitForHttp(`${settings.apiHealthUrl}/ready`, timeoutMs);
  await waitForHttp(`${settings.workerHealthUrl}/ready`, timeoutMs);
}
