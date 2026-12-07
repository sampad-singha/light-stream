import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { JobQueue } from '../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { isCollectable } from '../../domain/asset-lifecycle.js';
import { AssetReferenceRepository } from '../ports/asset-reference.repository.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { AssetLifecycleSettings } from './asset-lifecycle-settings.js';
import { deleteAssetJob } from './lifecycle-jobs.js';

export interface CollectionReport {
  dryRun: boolean;
  /** What the query found, oldest first (at most `maxPerRun`). */
  candidates: string[];
  /** Moved to `deleting`, their delete job enqueued. */
  collected: string[];
}

/**
 * Garbage collection of unattached assets (ADR 024), scheduled hourly (ADR 025): unattached `ready`
 * and `failed` assets settled for the GC age (7 days, from the later of the status change
 * and the last detach), and unattached `expired` assets at once. At most `maxPerRun` per run.
 *
 * Each candidate is checked again inside the transaction that moves it to `deleting`, under
 * the asset's row lock, which attach also takes: an attach that got there first wins and the
 * asset stays. Then its delete job does the rest.
 *
 * Dry run (`ASSET_GC_DRY_RUN`, on by default for the first production week): logs the
 * candidates and changes nothing.
 */
@Injectable()
export class CollectUnattachedAssets {
  private readonly logger = new Logger(CollectUnattachedAssets.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly references: AssetReferenceRepository,
    private readonly queue: JobQueue,
    private readonly settings: AssetLifecycleSettings,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  /** `dryRun` overrides ASSET_GC_DRY_RUN for this run (an admin run-now, ADR 026). */
  async execute(options: { dryRun?: boolean } = {}): Promise<CollectionReport> {
    const { minAgeMs, maxPerRun } = this.settings.gc;
    const dryRun = options.dryRun ?? this.settings.gc.dryRun;
    const now = this.clock.now();
    const settledBefore = new Date(now.getTime() - minAgeMs);
    const candidates = await this.assets.findCollectableIds({
      settledBefore,
      limit: maxPerRun,
    });

    if (dryRun) {
      for (const id of candidates) {
        this.logger.log(`GC dry run: would delete asset ${id}`);
      }
      this.logger.log(
        `GC dry run: ${candidates.length} candidate(s), nothing deleted (ASSET_GC_DRY_RUN)`,
      );
      return { dryRun, candidates, collected: [] };
    }

    const collected: string[] = [];
    for (const id of candidates) {
      if (await this.markDeleting(id, settledBefore)) {
        await this.queue.enqueue(deleteAssetJob(id));
        collected.push(id);
      }
    }

    // A deletion whose enqueue is lost (a crash after the commit) is the lost-work
    // reconciler's (ADR 025).
    if (candidates.length > 0) {
      this.logger.log(
        `GC: ${collected.length} of ${candidates.length} candidate(s) collected`,
      );
    }
    return { dryRun, candidates, collected };
  }

  /** Under the row lock: still collectable? Then `deleting`. */
  private markDeleting(assetId: string, settledBefore: Date): Promise<boolean> {
    return this.transaction.run(async () => {
      const asset = await this.assets.lockById(assetId);
      if (!asset) return false;
      const referenceCount = await this.references.count(assetId);
      if (
        !isCollectable({
          status: asset.status,
          statusChangedAt: asset.statusChangedAt,
          lastDetachedAt: asset.lastDetachedAt,
          referenceCount,
          settledBefore,
        })
      ) {
        this.logger.log(
          `GC: asset ${assetId} is no longer collectable (attached or changed meanwhile); kept`,
        );
        return false;
      }
      asset.transitionTo('deleting', { at: this.clock.now() });
      await this.assets.save(asset);
      return true;
    });
  }
}
