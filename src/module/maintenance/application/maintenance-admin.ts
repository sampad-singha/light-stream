import { Injectable, Logger } from '@nestjs/common';
import {
  JOB_QUEUES,
  JobQueue,
  type QueueStats,
} from '../../../common/jobs/job-queue.port.js';
import { LockPort, type LeaseState } from '../../../common/locks/lock.port.js';
import {
  DryRunNotSupportedError,
  MaintenanceJobNotFoundError,
  MaintenanceJobRunningError,
} from '../domain/errors.js';
import {
  isMaintenanceJobName,
  MaintenanceCatalog,
  RUN_MAINTENANCE_JOB_TYPE,
  type MaintenanceJobInfo,
  type RunMaintenancePayload,
} from './maintenance-catalog.js';

export interface MaintenanceJobStatus extends MaintenanceJobInfo {
  /** Its lease row (cluster jobs that ran at least once); local jobs have none. */
  readonly lease: LeaseState | null;
  /**
   * When the next scheduled run is due: the last start plus the interval (each timer adds
   * ± jitter). `null` when it never ran, and for local jobs.
   */
  readonly nextRunAt: Date | null;
}

/** The admin view of maintenance and queues (ADR 026 §6). Runs in the api. */
@Injectable()
export class MaintenanceAdmin {
  private readonly logger = new Logger(MaintenanceAdmin.name);

  constructor(
    private readonly catalog: MaintenanceCatalog,
    private readonly lock: LockPort,
    private readonly queue: JobQueue,
  ) {}

  async jobs(): Promise<MaintenanceJobStatus[]> {
    const leases = new Map(
      (await this.lock.inspect()).map((lease) => [lease.name, lease]),
    );
    return this.catalog.jobs.map((job) => {
      const lease =
        job.scope === 'cluster' ? (leases.get(job.name) ?? null) : null;
      const started = lease?.lastStartedAt;
      return {
        ...job,
        lease,
        nextRunAt: started
          ? new Date(started.getTime() + job.intervalMs)
          : null,
      };
    });
  }

  /**
   * Asks a worker to run the job now, through its lease (the worker skips it if another
   * instance took it meanwhile). Refused while the lease is held: never twice at once. A
   * request while one is already queued joins it (same queue job id).
   */
  async requestRun(input: {
    name: string;
    dryRun?: boolean;
    requestedBy: string;
  }): Promise<{ job: MaintenanceJobInfo; dryRun: boolean | null }> {
    const job = isMaintenanceJobName(input.name)
      ? this.catalog.jobs.find((j) => j.name === input.name)
      : undefined;
    if (!job) throw new MaintenanceJobNotFoundError(input.name);
    if (input.dryRun === true && !job.dryRunSupported) {
      throw new DryRunNotSupportedError(job.name);
    }
    if (job.scope === 'cluster') {
      const lease = (await this.lock.inspect()).find(
        (l) => l.name === job.name,
      );
      if (lease?.held) {
        throw new MaintenanceJobRunningError(job.name, lease.leasedUntil);
      }
    }

    // Only an explicit choice travels: otherwise the worker applies its own setting.
    const explicit = job.dryRunSupported ? input.dryRun : undefined;
    const dryRun = job.dryRunSupported
      ? (explicit ?? job.dryRunByDefault ?? null)
      : null;
    const payload: RunMaintenancePayload = {
      job: job.name,
      requestedBy: input.requestedBy,
      ...(explicit === undefined ? {} : { dryRun: explicit }),
    };
    await this.queue.requeue({
      queue: 'maintenance',
      id: `maintenance-run-${job.name}`,
      type: RUN_MAINTENANCE_JOB_TYPE,
      payload: { ...payload },
    });
    this.logger.log(
      `Maintenance job ${job.name} requested by ${input.requestedBy}${dryRun === null ? '' : ` (dryRun ${dryRun})`}`,
    );
    return { job, dryRun };
  }

  queues(): Promise<QueueStats[]> {
    return Promise.all(JOB_QUEUES.map((name) => this.queue.stats(name)));
  }
}
