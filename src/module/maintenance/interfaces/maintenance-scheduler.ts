import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { LockPort } from '../../../common/locks/lock.port.js';
import {
  MaintenanceSchedulerSettings,
  MaintenanceTasks,
  type MaintenanceTask,
} from '../application/maintenance-task.js';

export type RunOutcome =
  | { kind: 'ran'; summary: string }
  | { kind: 'failed'; error: string }
  /** Another instance holds the lease, or ran it within this interval. */
  | { kind: 'skipped' };

/** A cluster job runs again no sooner than this share of its interval, on any instance. */
const MIN_GAP_SHARE = 0.8;

/**
 * Runs the maintenance jobs (ADR 025): a timer per job in every worker process
 * (`@nestjs/schedule`'s registry, so they're visible and cleared on shutdown), each next run
 * after its interval ± jitter. Not BullMQ repeatable jobs: a Redis flush would lose the
 * schedule; these timers don't depend on Redis at all.
 *
 * When a cluster job's timer fires, the instance takes the job's lease in PostgreSQL
 * (`LockPort`); only the winner runs it, directly, renewing the lease while it runs, and
 * releases it with a summary. A lease is taken only if the job last started at least 80 % of
 * an interval ago, so N instances' timers still run it about once per interval. A crashed
 * runner's lease expires and another instance takes over at its next tick.
 */
@Injectable()
export class MaintenanceScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(MaintenanceScheduler.name);
  /** This instance's lease owner id. */
  readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private readonly prefix = `maintenance:${randomUUID().slice(0, 8)}:`;
  private running = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  private abort = new AbortController();

  constructor(
    private readonly tasks: MaintenanceTasks,
    private readonly lock: LockPort,
    private readonly settings: MaintenanceSchedulerSettings,
    private readonly registry: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.settings.enabled) {
      this.logger.log('Maintenance scheduler is off (MAINTENANCE_ENABLED)');
      return;
    }
    this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    for (const task of this.tasks.list) this.schedule(task);
    this.logger.log(
      `Maintenance scheduled: ${this.tasks.list.map((t) => `${t.name} every ${Math.round(t.intervalMs / 1000)} s`).join(', ')}`,
    );
  }

  /** Clears the timers, aborts runs in progress and waits for them to end. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const task of this.tasks.list) this.clearTimer(task);
    this.abort.abort();
    await Promise.allSettled(this.inFlight);
  }

  /** One run of the named job, as its timer would (lease included). Tests call it directly. */
  runOnce(name: string): Promise<RunOutcome> {
    const task = this.tasks.list.find((t) => t.name === name);
    if (!task) throw new Error(`No maintenance job named ${name}`);
    return this.track(this.run(task));
  }

  private schedule(task: MaintenanceTask): void {
    const { jitter } = this.settings;
    const delay = Math.round(
      task.intervalMs * (1 + jitter * (2 * Math.random() - 1)),
    );
    const timer = setTimeout(() => {
      this.clearTimer(task);
      void this.track(this.run(task)).finally(() => {
        if (this.running) this.schedule(task);
      });
    }, delay);
    timer.unref();
    this.registry.addTimeout(this.timerName(task), timer);
  }

  private clearTimer(task: MaintenanceTask): void {
    const name = this.timerName(task);
    if (this.registry.doesExist('timeout', name)) {
      this.registry.deleteTimeout(name);
    }
  }

  private async run(task: MaintenanceTask): Promise<RunOutcome> {
    if (task.scope === 'local') return this.execute(task, this.abort.signal);

    const { leaseMs } = this.settings;
    const acquired = await this.lock.acquire({
      name: task.name,
      owner: this.owner,
      leaseMs,
      minGapMs: Math.round(task.intervalMs * MIN_GAP_SHARE),
    });
    if (!acquired) return { kind: 'skipped' };

    // Renewed while it runs; a lost lease (renewal failed) stops the run.
    const lease = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, lease.signal]);
    const renewer = setInterval(
      () => {
        void this.lock
          .renew({ name: task.name, owner: this.owner, leaseMs })
          .then((held) => {
            if (!held) {
              this.logger.warn(`Lost the lease of ${task.name}; stopping it`);
              lease.abort();
            }
          })
          .catch(() => undefined);
      },
      Math.round(leaseMs / 3),
    );
    renewer.unref();

    let outcome: RunOutcome = { kind: 'failed', error: 'not run' };
    try {
      outcome = await this.execute(task, signal);
      return outcome;
    } finally {
      clearInterval(renewer);
      await this.lock
        .release({
          name: task.name,
          owner: this.owner,
          result:
            outcome.kind === 'ran'
              ? outcome.summary
              : `failed: ${outcome.kind === 'failed' ? outcome.error : ''}`,
        })
        .catch((error: unknown) =>
          this.logger.warn(
            `Releasing the lease of ${task.name} failed: ${describe(error)}`,
          ),
        );
    }
  }

  private async execute(
    task: MaintenanceTask,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    const started = Date.now();
    try {
      const summary = await task.run(signal);
      this.logger.log(`${task.name}: ${summary} (${Date.now() - started} ms)`);
      return { kind: 'ran', summary };
    } catch (error) {
      // TODO(Task 15): a metric and an alert rule; until then this log line is the alert.
      this.logger.error(
        `ALERT maintenance job ${task.name} failed: ${describe(error)}; it runs again at its next interval`,
      );
      return { kind: 'failed', error: describe(error) };
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
    return work;
  }

  private timerName(task: MaintenanceTask): string {
    return `${this.prefix}${task.name}`;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
