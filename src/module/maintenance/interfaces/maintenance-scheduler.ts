import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { LockPort } from '../../../common/locks/lock.port.js';
import { METRICS } from '../../../common/telemetry/metric-catalog.js';
import {
  MetricsPort,
  type Counter,
} from '../../../common/telemetry/metrics.port.js';
import { Tracing } from '../../../common/telemetry/tracing.port.js';
import {
  MaintenanceSchedulerSettings,
  MaintenanceTasks,
  type MaintenanceTask,
  type RunOptions,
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
 *
 * An admin "run now" (ADR 026 §6) takes the same lease, without the 80 % gap: a job already
 * running anywhere is not run twice.
 *
 * Metrics (ADR 026): runs by outcome, and per job its interval and when it last succeeded
 * (from the lease table for cluster jobs, so every instance reports the same).
 */
@Injectable()
export class MaintenanceScheduler
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(MaintenanceScheduler.name);
  /** This instance's lease owner id. */
  readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private readonly prefix = `maintenance:${randomUUID().slice(0, 8)}:`;
  private running = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  private abort = new AbortController();
  private readonly runs: Counter;
  /** Local jobs' last success on this instance (they have no lease row). */
  private readonly localSuccess = new Map<string, number>();
  private readonly createdAt = Date.now();

  constructor(
    private readonly tasks: MaintenanceTasks,
    private readonly lock: LockPort,
    private readonly settings: MaintenanceSchedulerSettings,
    private readonly registry: SchedulerRegistry,
    private readonly metrics: MetricsPort,
    private readonly tracing: Tracing,
  ) {
    this.runs = metrics.counter(METRICS.maintenanceRuns);
  }

  onModuleInit(): void {
    for (const task of this.tasks.list) {
      // Every job's series exist from startup, so the first failure is an increase.
      for (const outcome of ['succeeded', 'failed']) {
        this.runs.add(0, { job: task.name, outcome });
      }
    }
    this.metrics.gauge(METRICS.maintenanceInterval, (gauge) => {
      for (const task of this.tasks.list) {
        gauge.observe(task.intervalMs / 1000, { job: task.name });
      }
    });
    this.metrics.gauge(METRICS.maintenanceLastSuccess, async (gauge) => {
      const leases = new Map(
        (await this.lock.inspect()).map((lease) => [lease.name, lease]),
      );
      for (const task of this.tasks.list) {
        const at =
          task.scope === 'local'
            ? this.localSuccess.get(task.name)
            : leases.get(task.name)?.lastSucceededAt?.getTime();
        // Never succeeded: counted from this instance's start, so "not finished within 3
        // intervals" still fires for a job that never runs.
        gauge.observe(Math.floor((at ?? this.createdAt) / 1000), {
          job: task.name,
        });
      }
    });
  }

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
    return this.track(
      this.run(this.task(name), { minGapShare: MIN_GAP_SHARE }),
    );
  }

  /**
   * An admin "run now" (ADR 026 §6): the same lease, but no minimum gap since the last run.
   * Skipped when the job is running on any instance.
   */
  runRequested(name: string, options: RunOptions): Promise<RunOutcome> {
    return this.track(
      this.run(this.task(name), { minGapShare: 0, ...options }),
    );
  }

  private task(name: string): MaintenanceTask {
    const task = this.tasks.list.find((t) => t.name === name);
    if (!task) throw new Error(`No maintenance job named ${name}`);
    return task;
  }

  private schedule(task: MaintenanceTask): void {
    const { jitter } = this.settings;
    const delay = Math.round(
      task.intervalMs * (1 + jitter * (2 * Math.random() - 1)),
    );
    const timer = setTimeout(() => {
      this.clearTimer(task);
      void this.track(this.run(task, { minGapShare: MIN_GAP_SHARE })).finally(
        () => {
          if (this.running) this.schedule(task);
        },
      );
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

  private run(
    task: MaintenanceTask,
    options: RunOptions & { minGapShare: number },
  ): Promise<RunOutcome> {
    // Each run is its own trace: its logs carry a trace id, and so does anything it enqueues.
    return this.tracing.inSpan(
      `maintenance ${task.name}`,
      {
        parent: null,
        attributes: {
          'maintenance.job': task.name,
          'maintenance.dry_run': options.dryRun,
        },
      },
      async (span) => {
        const outcome = await this.leased(task, options);
        span.setAttribute('maintenance.outcome', outcome.kind);
        return outcome;
      },
    );
  }

  private async leased(
    task: MaintenanceTask,
    options: RunOptions & { minGapShare: number },
  ): Promise<RunOutcome> {
    if (task.scope === 'local') {
      return this.execute(task, this.abort.signal, options);
    }

    const { leaseMs } = this.settings;
    const acquired = await this.lock.acquire({
      name: task.name,
      owner: this.owner,
      leaseMs,
      minGapMs: Math.round(task.intervalMs * options.minGapShare),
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
      outcome = await this.execute(task, signal, options);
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
          succeeded: outcome.kind === 'ran',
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
    options: RunOptions,
  ): Promise<RunOutcome> {
    const started = Date.now();
    const runOptions: RunOptions =
      task.dryRunSupported && options.dryRun !== undefined
        ? { dryRun: options.dryRun }
        : {};
    try {
      const summary = await task.run(signal, runOptions);
      this.runs.add(1, { job: task.name, outcome: 'succeeded' });
      if (task.scope === 'local') this.localSuccess.set(task.name, Date.now());
      this.logger.log(`${task.name}: ${summary} (${Date.now() - started} ms)`);
      return { kind: 'ran', summary };
    } catch (error) {
      // Metric: streaming_maintenance_runs_total{outcome="failed"}; rule
      // StreamingMaintenanceJobFailing (ADR 026). The log line stays.
      this.runs.add(1, { job: task.name, outcome: 'failed' });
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
