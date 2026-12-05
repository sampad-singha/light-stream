import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { Workspaces } from '../../common/workspace/workspaces.port.js';
import type { Env } from '../../config/env.schema.js';
import { AssetLifecycleModule } from '../asset/asset-lifecycle.module.js';
import { AssetReconciliationModule } from '../asset/asset-reconciliation.module.js';
import { CollectUnattachedAssets } from '../asset/application/lifecycle/collect-unattached-assets.js';
import { ConfirmMissedUploads } from '../asset/application/maintenance/confirm-missed-uploads.js';
import { PurgeTombstones } from '../asset/application/maintenance/purge-tombstones.js';
import { RecoverLostWork } from '../asset/application/maintenance/recover-lost-work.js';
import { SweepOrphanObjects } from '../asset/application/maintenance/sweep-orphan-objects.js';
import { ExpireUploadSessions } from '../asset/application/uploads/expire-upload-sessions.js';
import { UploadModule } from '../asset/upload.module.js';
import {
  CheckStalledOutbox,
  PurgeOutboxEvents,
} from '../outbox/application/outbox-maintenance.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { PurgeExpiredIdempotencyRecords } from '../reliability/application/purge-expired-idempotency-records.js';
import { PurgeExpiredInboxMessages } from '../reliability/application/purge-expired-inbox-messages.js';
import { ReliabilityModule } from '../reliability/reliability.module.js';
import {
  MaintenanceSchedulerSettings,
  MaintenanceTasks,
  type MaintenanceTask,
} from './application/maintenance-task.js';
import { MaintenanceScheduler } from './interfaces/maintenance-scheduler.js';

/**
 * Scheduled maintenance and reconciliation (ADR 025). Imported by `WorkerModule` only; needs
 * `LockPort` (`LocksModule`) and `Workspaces` (`WorkspaceModule`), both global.
 */
@Module({
  imports: [
    ScheduleModule.forRoot(),
    AssetReconciliationModule,
    AssetLifecycleModule,
    UploadModule,
    OutboxModule,
    ReliabilityModule,
  ],
  providers: [
    {
      provide: MaintenanceSchedulerSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): MaintenanceSchedulerSettings => ({
        enabled: config.get('MAINTENANCE_ENABLED', { infer: true }),
        jitter: config.get('MAINTENANCE_JITTER', { infer: true }),
        leaseMs: config.get('MAINTENANCE_LEASE', { infer: true }),
      }),
    },
    {
      provide: MaintenanceTasks,
      inject: [
        ConfigService,
        ExpireUploadSessions,
        ConfirmMissedUploads,
        RecoverLostWork,
        CheckStalledOutbox,
        CollectUnattachedAssets,
        Workspaces,
        SweepOrphanObjects,
        PurgeExpiredIdempotencyRecords,
        PurgeExpiredInboxMessages,
        PurgeOutboxEvents,
        PurgeTombstones,
      ],
      useFactory: (
        config: ConfigService<Env, true>,
        expireSessions: ExpireUploadSessions,
        missedUploads: ConfirmMissedUploads,
        lostWork: RecoverLostWork,
        stalledOutbox: CheckStalledOutbox,
        gc: CollectUnattachedAssets,
        workspaces: Workspaces,
        orphans: SweepOrphanObjects,
        idempotency: PurgeExpiredIdempotencyRecords,
        inbox: PurgeExpiredInboxMessages,
        outbox: PurgeOutboxEvents,
        tombstones: PurgeTombstones,
      ): MaintenanceTasks => {
        const every = <K extends keyof Env>(key: K) =>
          config.get(key, { infer: true }) as number;
        const batch = config.get('PURGE_BATCH_SIZE', { infer: true });
        const cluster = (
          name: string,
          intervalMs: number,
          run: (signal: AbortSignal) => Promise<string>,
        ): MaintenanceTask => ({ name, intervalMs, scope: 'cluster', run });
        return {
          list: [
            cluster(
              'expire-upload-sessions',
              every('MAINTENANCE_EXPIRE_SESSIONS_INTERVAL'),
              async () => `${await expireSessions.run()} session(s) expired`,
            ),
            cluster(
              'confirm-missed-uploads',
              every('MAINTENANCE_MISSED_UPLOADS_INTERVAL'),
              async () => {
                const r = await missedUploads.execute();
                return `${r.confirmed.length} of ${r.checked} single-PUT session(s) confirmed`;
              },
            ),
            cluster(
              'recover-lost-work',
              every('MAINTENANCE_LOST_WORK_INTERVAL'),
              async () => {
                const r = await lostWork.execute();
                return `${r.recovered.length} job(s) recovered, ${r.failed.length} asset(s) failed, ${r.redrivenDeletions.length} deletion(s) re-driven`;
              },
            ),
            cluster(
              'check-stalled-outbox',
              every('MAINTENANCE_OUTBOX_CHECK_INTERVAL'),
              async () =>
                `${(await stalledOutbox.execute()).stalled} stalled event(s)`,
            ),
            cluster(
              'collect-unattached-assets',
              every('MAINTENANCE_GC_INTERVAL'),
              async () => {
                const r = await gc.execute();
                return r.dryRun
                  ? `dry run: ${r.candidates.length} candidate(s)`
                  : `${r.collected.length} of ${r.candidates.length} candidate(s) collected`;
              },
            ),
            {
              name: 'sweep-temp-disk',
              intervalMs: every('MAINTENANCE_TEMP_DISK_INTERVAL'),
              // Each worker has its own disk: every instance sweeps its own.
              scope: 'local',
              run: async () =>
                `${await workspaces.sweep()} workspace(s) removed`,
            },
            cluster(
              'sweep-orphan-objects',
              every('MAINTENANCE_ORPHANS_INTERVAL'),
              async () => {
                const r = await orphans.execute();
                return r.dryRun
                  ? `dry run: ${r.orphans.length} orphan folder(s)`
                  : `${r.orphans.length} orphan folder(s), ${r.deletedObjects} object(s) deleted`;
              },
            ),
            cluster(
              'purge-idempotency-records',
              every('MAINTENANCE_PURGES_INTERVAL'),
              async () =>
                `${await idempotency.execute(batch)} record(s) purged`,
            ),
            cluster(
              'purge-inbox-messages',
              every('MAINTENANCE_PURGES_INTERVAL'),
              async () => `${await inbox.execute(batch)} message(s) purged`,
            ),
            cluster(
              'purge-outbox-events',
              every('MAINTENANCE_PURGES_INTERVAL'),
              async () => {
                const r = await outbox.execute();
                return `${r.sent} sent and ${r.dead} dead event(s) purged`;
              },
            ),
            cluster(
              'purge-tombstones',
              every('MAINTENANCE_PURGES_INTERVAL'),
              async () => `${await tombstones.execute()} tombstone(s) purged`,
            ),
          ],
        };
      },
    },
    MaintenanceScheduler,
  ],
  exports: [MaintenanceScheduler, MaintenanceTasks],
})
export class MaintenanceModule {}
