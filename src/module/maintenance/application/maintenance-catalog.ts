import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.schema.js';

export const MAINTENANCE_JOB_NAMES = [
  'expire-upload-sessions',
  'confirm-missed-uploads',
  'recover-lost-work',
  'check-stalled-outbox',
  'collect-unattached-assets',
  'sweep-temp-disk',
  'sweep-orphan-objects',
  'purge-idempotency-records',
  'purge-inbox-messages',
  'purge-outbox-events',
  'purge-tombstones',
] as const;
export type MaintenanceJobName = (typeof MAINTENANCE_JOB_NAMES)[number];

/** A scheduled job as both runtimes know it: the worker runs it, the api reports on it. */
export interface MaintenanceJobInfo {
  readonly name: MaintenanceJobName;
  readonly intervalMs: number;
  /** `cluster`: one instance at a time (a lease); `local`: every worker, on its own disk. */
  readonly scope: 'cluster' | 'local';
  /** Whether a run can be asked to only report (GC, the orphan sweep). */
  readonly dryRunSupported: boolean;
  /** The configured dry-run setting, for jobs that support it. */
  readonly dryRunByDefault?: boolean;
}

/** The maintenance jobs and their schedules (ADR 025), from `MAINTENANCE_*` config. */
export abstract class MaintenanceCatalog {
  abstract readonly jobs: readonly MaintenanceJobInfo[];
}

export function maintenanceCatalogFromEnv(
  config: ConfigService<Env, true>,
): MaintenanceCatalog {
  const every = (key: keyof Env) => config.get(key, { infer: true }) as number;
  const job = (
    name: MaintenanceJobName,
    intervalMs: number,
    extra: Partial<MaintenanceJobInfo> = {},
  ): MaintenanceJobInfo => ({
    name,
    intervalMs,
    scope: 'cluster',
    dryRunSupported: false,
    ...extra,
  });
  const purges = every('MAINTENANCE_PURGES_INTERVAL');
  return {
    jobs: [
      job(
        'expire-upload-sessions',
        every('MAINTENANCE_EXPIRE_SESSIONS_INTERVAL'),
      ),
      job(
        'confirm-missed-uploads',
        every('MAINTENANCE_MISSED_UPLOADS_INTERVAL'),
      ),
      job('recover-lost-work', every('MAINTENANCE_LOST_WORK_INTERVAL')),
      job('check-stalled-outbox', every('MAINTENANCE_OUTBOX_CHECK_INTERVAL')),
      job('collect-unattached-assets', every('MAINTENANCE_GC_INTERVAL'), {
        dryRunSupported: true,
        dryRunByDefault: config.get('ASSET_GC_DRY_RUN', { infer: true }),
      }),
      job('sweep-temp-disk', every('MAINTENANCE_TEMP_DISK_INTERVAL'), {
        scope: 'local',
      }),
      job('sweep-orphan-objects', every('MAINTENANCE_ORPHANS_INTERVAL'), {
        dryRunSupported: true,
        dryRunByDefault: config.get('ORPHAN_DRY_RUN', { infer: true }),
      }),
      job('purge-idempotency-records', purges),
      job('purge-inbox-messages', purges),
      job('purge-outbox-events', purges),
      job('purge-tombstones', purges),
    ],
  };
}

/** The `maintenance` queue job that asks a worker to run a job now (ADR 026 §6). */
export const RUN_MAINTENANCE_JOB_TYPE = 'maintenance.run';

export interface RunMaintenancePayload {
  readonly job: MaintenanceJobName;
  /** Absent: the job's configured setting. */
  readonly dryRun?: boolean;
  /** The service that asked (the token's subject), for the log. */
  readonly requestedBy: string;
}

export function isMaintenanceJobName(
  value: unknown,
): value is MaintenanceJobName {
  return (
    typeof value === 'string' &&
    (MAINTENANCE_JOB_NAMES as readonly string[]).includes(value)
  );
}
