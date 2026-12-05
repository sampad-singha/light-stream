import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { AssetLifecycleSettings } from '../lifecycle/asset-lifecycle-settings.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { AssetMaintenanceSettings } from './maintenance-settings.js';

/**
 * Deletes tombstones (ADR 024, 025): `deleted` assets whose deletion is older than
 * `ASSET_TOMBSTONE_RETENTION` (90 days); `GET` then answers 404. Their outbox events stay (no
 * foreign key) and go with their own retention. In batches of `PURGE_BATCH_SIZE`.
 */
@Injectable()
export class PurgeTombstones {
  constructor(
    private readonly assets: AssetRepository,
    private readonly lifecycle: AssetLifecycleSettings,
    private readonly settings: AssetMaintenanceSettings,
    private readonly clock: Clock,
  ) {}

  async execute(): Promise<number> {
    const before = new Date(
      this.clock.now().getTime() - this.lifecycle.tombstoneRetentionMs,
    );
    const batch = this.settings.purgeBatchSize;
    let total = 0;
    for (;;) {
      const deleted = await this.assets.purgeTombstones(before, batch);
      total += deleted;
      if (deleted < batch) return total;
    }
  }
}
