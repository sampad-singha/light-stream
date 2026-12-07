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
  MaintenanceCatalog,
  maintenanceCatalogFromEnv,
  type MaintenanceJobName,
} from './application/maintenance-catalog.js';
import {
  MaintenanceSchedulerSettings,
  MaintenanceTasks,
  type MaintenanceTask,
} from './application/maintenance-task.js';
import {
  MaintenanceJobConsumer,
  MaintenanceJobConsumerSettings,
} from './interfaces/maintenance-job.consumer.js';
import { MaintenanceScheduler } from './interfaces/maintenance-scheduler.js';

/**
 * Scheduled maintenance and reconciliation (ADR 025), and the `maintenance` queue's consumer
 * (asset deletion, ADR 024; admin run-now, ADR 026). Imported by `WorkerModule` only; needs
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
      provide: MaintenanceCatalog,
      inject: [ConfigService],
      useFactory: maintenanceCatalogFromEnv,
    },
    {
      provide: MaintenanceTasks,
      inject: [
        ConfigService,
        MaintenanceCatalog,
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
        catalog: MaintenanceCatalog,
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
        const batch = config.get('PURGE_BATCH_SIZE', { infer: true });
        const runners: Record<MaintenanceJobName, MaintenanceTask['run']> = {
          'expire-upload-sessions': async () =>
            `${await expireSessions.run()} session(s) expired`,
          'confirm-missed-uploads': async () => {
            const r = await missedUploads.execute();
            return `${r.confirmed.length} of ${r.checked} single-PUT session(s) confirmed`;
          },
          'recover-lost-work': async () => {
            const r = await lostWork.execute();
            return `${r.recovered.length} job(s) recovered, ${r.failed.length} asset(s) failed, ${r.redrivenDeletions.length} deletion(s) re-driven`;
          },
          'check-stalled-outbox': async () =>
            `${(await stalledOutbox.execute()).stalled} stalled event(s)`,
          'collect-unattached-assets': async (_signal, options) => {
            const r = await gc.execute(options);
            return r.dryRun
              ? `dry run: ${r.candidates.length} candidate(s)`
              : `${r.collected.length} of ${r.candidates.length} candidate(s) collected`;
          },
          // Each worker has its own disk: every instance sweeps its own (scope local).
          'sweep-temp-disk': async () =>
            `${await workspaces.sweep()} workspace(s) removed`,
          'sweep-orphan-objects': async (_signal, options) => {
            const r = await orphans.execute(options);
            return r.dryRun
              ? `dry run: ${r.orphans.length} orphan folder(s)`
              : `${r.orphans.length} orphan folder(s), ${r.deletedObjects} object(s) deleted`;
          },
          'purge-idempotency-records': async () =>
            `${await idempotency.execute(batch)} record(s) purged`,
          'purge-inbox-messages': async () =>
            `${await inbox.execute(batch)} message(s) purged`,
          'purge-outbox-events': async () => {
            const r = await outbox.execute();
            return `${r.sent} sent and ${r.dead} dead event(s) purged`;
          },
          'purge-tombstones': async () =>
            `${await tombstones.execute()} tombstone(s) purged`,
        };
        return {
          list: catalog.jobs.map((job) => ({ ...job, run: runners[job.name] })),
        };
      },
    },
    MaintenanceScheduler,
    MaintenanceJobConsumer,
    {
      provide: MaintenanceJobConsumerSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): MaintenanceJobConsumerSettings => ({
        enabled: config.get('JOB_CONSUMERS_ENABLED', { infer: true }),
      }),
    },
  ],
  exports: [MaintenanceScheduler, MaintenanceTasks, MaintenanceJobConsumer],
})
export class MaintenanceModule {}
