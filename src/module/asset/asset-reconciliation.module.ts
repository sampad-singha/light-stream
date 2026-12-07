import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetLifecycleModule } from './asset-lifecycle.module.js';
import { AssetModule } from './asset.module.js';
import { ConfirmMissedUploads } from './application/maintenance/confirm-missed-uploads.js';
import { AssetMaintenanceSettings } from './application/maintenance/maintenance-settings.js';
import { PurgeTombstones } from './application/maintenance/purge-tombstones.js';
import { ProcessingMetrics } from './application/processing/processing-metrics.js';
import { RecoverLostWork } from './application/maintenance/recover-lost-work.js';
import { SweepOrphanObjects } from './application/maintenance/sweep-orphan-objects.js';
import { ProcessingModule } from './processing.module.js';
import { UploadModule } from './upload.module.js';

/**
 * The asset reconcilers and sweeps (ADR 025): lost work, missed uploads, orphan objects,
 * tombstones. Run by the maintenance scheduler in the worker. Needs `JobQueue` and
 * `StoragePort` (global).
 */
@Module({
  imports: [AssetModule, UploadModule, ProcessingModule, AssetLifecycleModule],
  providers: [
    {
      provide: AssetMaintenanceSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): AssetMaintenanceSettings => {
        const get = <K extends keyof Env>(key: K): Env[K] =>
          config.get(key, { infer: true });
        return {
          lostWork: {
            queuedAfterMs: get('LOST_QUEUED_AFTER'),
            processingAfterMs: get('LOST_PROCESSING_AFTER'),
            videoProcessingAfterMs: get('LOST_VIDEO_PROCESSING_AFTER'),
            deletingAfterMs: get('LOST_DELETING_AFTER'),
            maxRecoveries: get('LOST_MAX_RECOVERIES'),
            maxPerRun: get('LOST_MAX_PER_RUN'),
          },
          missedUploads: {
            minAgeMs: get('MISSED_UPLOAD_MIN_AGE'),
            maxPerRun: get('MISSED_UPLOAD_MAX_PER_RUN'),
          },
          orphans: {
            graceMs: get('ORPHAN_GRACE'),
            dryRun: get('ORPHAN_DRY_RUN'),
            maxPerRun: get('ORPHAN_MAX_PER_RUN'),
          },
          purgeBatchSize: get('PURGE_BATCH_SIZE'),
        };
      },
    },
    // Worker only, like this module: the api exports no processing metrics.
    ProcessingMetrics,
    RecoverLostWork,
    ConfirmMissedUploads,
    SweepOrphanObjects,
    PurgeTombstones,
  ],
  exports: [
    AssetMaintenanceSettings,
    RecoverLostWork,
    ConfirmMissedUploads,
    SweepOrphanObjects,
    PurgeTombstones,
  ],
})
export class AssetReconciliationModule {}
