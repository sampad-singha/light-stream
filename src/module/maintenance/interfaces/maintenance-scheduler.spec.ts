import { Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { LockPort } from '../../../common/locks/lock.port.js';
import { NoopMetrics } from '../../../common/telemetry/metrics.port.js';
import { NoopTracing } from '../../../common/telemetry/tracing.port.js';
import type {
  MaintenanceSchedulerSettings,
  MaintenanceTask,
  MaintenanceTasks,
} from '../application/maintenance-task.js';
import { MaintenanceScheduler } from './maintenance-scheduler.js';

/** Leases in memory, by the same rules as the table (free or expired, and the min gap). */
class MemoryLock extends LockPort {
  readonly leases = new Map<
    string,
    { owner: string; until: number; lastStarted: number; result?: string }
  >();
  renewals = 0;
  holdRenewal = true;

  acquire(input: {
    name: string;
    owner: string;
    leaseMs: number;
    minGapMs: number;
  }) {
    const now = Date.now();
    const lease = this.leases.get(input.name);
    if (
      lease &&
      (lease.until > now || lease.lastStarted > now - input.minGapMs)
    ) {
      return Promise.resolve(false);
    }
    this.leases.set(input.name, {
      owner: input.owner,
      until: now + input.leaseMs,
      lastStarted: now,
    });
    return Promise.resolve(true);
  }
  renew(input: { name: string; owner: string; leaseMs: number }) {
    this.renewals += 1;
    const lease = this.leases.get(input.name);
    if (!this.holdRenewal || lease?.owner !== input.owner)
      return Promise.resolve(false);
    lease.until = Date.now() + input.leaseMs;
    return Promise.resolve(true);
  }
  inspect() {
    return Promise.resolve([]);
  }
  release(input: { name: string; owner: string; result: string }) {
    const lease = this.leases.get(input.name);
    if (lease?.owner === input.owner) {
      lease.until = 0;
      lease.result = input.result;
    }
    return Promise.resolve();
  }
}

const settings: MaintenanceSchedulerSettings = {
  enabled: true,
  jitter: 0.1,
  leaseMs: 30_000,
};

function setup(list: MaintenanceTask[], lock = new MemoryLock()) {
  const scheduler = new MaintenanceScheduler(
    { list } as MaintenanceTasks,
    lock,
    settings,
    new SchedulerRegistry(),
    new NoopMetrics(),
    new NoopTracing(),
  );
  return { scheduler, lock };
}

const task = (
  name: string,
  run: MaintenanceTask['run'] = () => Promise.resolve('ok'),
  extra: Partial<MaintenanceTask> = {},
): MaintenanceTask => ({
  name,
  intervalMs: 60_000,
  scope: 'cluster',
  run,
  ...extra,
});

describe('MaintenanceScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs a cluster job only with its lease, and records what it reported', async () => {
    const run = vi.fn(() => Promise.resolve('3 swept'));
    const { scheduler, lock } = setup([task('sweep', run)]);

    await expect(scheduler.runOnce('sweep')).resolves.toEqual({
      kind: 'ran',
      summary: '3 swept',
    });
    expect(lock.leases.get('sweep')).toMatchObject({
      until: 0,
      result: '3 swept',
    });
  });

  it('skips a job another instance holds, or ran within this interval', async () => {
    const lock = new MemoryLock();
    const run = vi.fn(() => Promise.resolve('ok'));
    const a = setup([task('sweep', run)], lock).scheduler;
    const b = setup([task('sweep', run)], lock).scheduler;

    await expect(a.runOnce('sweep')).resolves.toMatchObject({ kind: 'ran' });
    await expect(b.runOnce('sweep')).resolves.toEqual({ kind: 'skipped' });
    vi.advanceTimersByTime(50_000); // past 80 % of the interval
    await expect(b.runOnce('sweep')).resolves.toMatchObject({ kind: 'ran' });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('runs a local job on every instance, without a lease', async () => {
    const lock = new MemoryLock();
    const run = vi.fn(() => Promise.resolve('ok'));
    const local = task('disk', run, { scope: 'local' });

    await setup([local], lock).scheduler.runOnce('disk');
    await setup([local], lock).scheduler.runOnce('disk');

    expect(run).toHaveBeenCalledTimes(2);
    expect(lock.leases.size).toBe(0);
  });

  it('renews the lease while a run lasts, and stops the run when it loses it', async () => {
    const lock = new MemoryLock();
    let seen: AbortSignal | undefined;
    const long = task('long', (signal) => {
      seen = signal;
      return new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve('stopped')),
      );
    });
    const { scheduler } = setup([long], lock);

    const outcome = scheduler.runOnce('long');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lock.renewals).toBe(1);
    lock.holdRenewal = false;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(seen?.aborted).toBe(true);
    await expect(outcome).resolves.toEqual({ kind: 'ran', summary: 'stopped' });
  });

  it('reports a failed run, releases the lease and keeps its schedule', async () => {
    const { scheduler, lock } = setup([
      task('broken', () => Promise.reject(new Error('db down'))),
    ]);

    await expect(scheduler.runOnce('broken')).resolves.toEqual({
      kind: 'failed',
      error: 'db down',
    });
    expect(lock.leases.get('broken')).toMatchObject({
      until: 0,
      result: 'failed: db down',
    });
  });

  it('fires each job after its interval ± jitter, again and again, until stopped', async () => {
    const run = vi.fn(() => Promise.resolve('ok'));
    const { scheduler } = setup([task('tick', run, { intervalMs: 1_000 })]);
    vi.spyOn(Math, 'random').mockReturnValue(1); // the longest: +10 %

    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_099);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(run).toHaveBeenCalledTimes(1);
    // The next run waits for the min gap too (800 ms) and the timer (1.1 s).
    await vi.advanceTimersByTimeAsync(1_101);
    expect(run).toHaveBeenCalledTimes(2);

    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
