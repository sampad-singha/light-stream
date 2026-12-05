import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetModule } from './asset.module.js';
import { ProcessingModule } from './processing.module.js';
import { AssetLifecycleSettings } from './application/lifecycle/asset-lifecycle-settings.js';
import {
  AttachAsset,
  DetachAsset,
} from './application/lifecycle/attachments.js';
import { CollectUnattachedAssets } from './application/lifecycle/collect-unattached-assets.js';
import { DeleteAsset } from './application/lifecycle/delete-asset.js';
import { RequestAssetDeletion } from './application/lifecycle/request-asset-deletion.js';
import { RetryAsset } from './application/lifecycle/retry-asset.js';

/**
 * References, deletion and garbage collection (ADR 024), shared by both runtimes. Needs
 * `JobQueue` (`JobsModule`), `StoragePort` (`StorageModule`) and `EdgeDenyList`
 * (`EdgeDenyListModule`), all global.
 */
@Module({
  imports: [AssetModule, ProcessingModule],
  providers: [
    {
      provide: AssetLifecycleSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): AssetLifecycleSettings => {
        const get = <K extends keyof Env>(key: K): Env[K] =>
          config.get(key, { infer: true });
        return {
          gc: {
            minAgeMs: get('ASSET_GC_MIN_AGE'),
            dryRun: get('ASSET_GC_DRY_RUN'),
            maxPerRun: get('ASSET_GC_MAX_PER_RUN'),
          },
          deletion: {
            waitForJobsMs: get('ASSET_DELETE_WAIT_FOR_JOBS'),
            recheckMs: get('ASSET_DELETE_RECHECK'),
            denyListTtlMs: get('EDGE_DENY_LIST_TTL'),
          },
          tombstoneRetentionMs: get('ASSET_TOMBSTONE_RETENTION'),
        };
      },
    },
    AttachAsset,
    DetachAsset,
    RequestAssetDeletion,
    DeleteAsset,
    CollectUnattachedAssets,
    RetryAsset,
  ],
  exports: [
    AssetLifecycleSettings,
    AttachAsset,
    DetachAsset,
    RequestAssetDeletion,
    DeleteAsset,
    CollectUnattachedAssets,
    RetryAsset,
  ],
})
export class AssetLifecycleModule {}
