import type { MaintenanceJobInfo } from './maintenance-catalog.js';

export interface RunOptions {
  /** For jobs that support it: only report. Absent: the job's configured setting. */
  readonly dryRun?: boolean;
}

/**
 * One scheduled maintenance job (ADR 025). The scheduler runs it every `intervalMs` (with
 * jitter); a `cluster` job runs on one instance at a time (a lease), a `local` one on every
 * instance (it works on that instance's own disk).
 */
export interface MaintenanceTask extends Omit<
  MaintenanceJobInfo,
  'name' | 'dryRunSupported'
> {
  /** Also the lease's name. */
  readonly name: string;
  /** Whether a run can be asked to only report. */
  readonly dryRunSupported?: boolean;
  /** Does the work; returns a short summary (logged, and kept with the lease). */
  run(signal: AbortSignal, options: RunOptions): Promise<string>;
}

/** The scheduled jobs (composed in `MaintenanceModule`). */
export abstract class MaintenanceTasks {
  abstract readonly list: readonly MaintenanceTask[];
}

/** `MAINTENANCE_*` config. */
export abstract class MaintenanceSchedulerSettings {
  /** `MAINTENANCE_ENABLED`: the scheduler starts its timers. */
  abstract readonly enabled: boolean;
  /** Each interval varies by this fraction either way (0.1 = ±10 %). */
  abstract readonly jitter: number;
  /** A run's lease; renewed every third of it while the run lasts. */
  abstract readonly leaseMs: number;
}
