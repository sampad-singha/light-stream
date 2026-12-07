import { DomainError } from '../../../common/errors/domain-error.js';

export class MaintenanceJobNotFoundError extends DomainError {
  readonly code = 'MAINTENANCE_JOB_NOT_FOUND';

  constructor(name: string) {
    super(`No maintenance job is named ${name}`);
  }
}

/** Its lease is held: it is running on an instance now, and is never run twice at once. */
export class MaintenanceJobRunningError extends DomainError {
  readonly code = 'MAINTENANCE_JOB_RUNNING';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(name: string, leasedUntil: Date | null) {
    super(
      `Maintenance job ${name} is running now; try again when it has finished`,
    );
    this.details = { leasedUntil: leasedUntil?.toISOString() ?? null };
  }
}

export class DryRunNotSupportedError extends DomainError {
  readonly code = 'DRY_RUN_NOT_SUPPORTED';

  constructor(name: string) {
    super(`Maintenance job ${name} has no dry run`);
  }
}
