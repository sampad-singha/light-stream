import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import {
  StoragePort,
  type BucketRole,
} from '../../../../common/storage/storage.port.js';
import { ASSET_TYPES, type AssetStatus } from '../../domain/asset-status.js';
import { ASSET_ID_PATTERN } from '../../domain/ids.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { AssetMaintenanceSettings } from './maintenance-settings.js';

export interface OrphanFolder {
  assetId: string;
  bucket: BucketRole;
  prefix: string;
  /** The asset's status, or `null` when it has no row. */
  status: AssetStatus | null;
}

export interface OrphanReport {
  dryRun: boolean;
  /** Folders with no live asset whose newest object is past the grace period. */
  orphans: OrphanFolder[];
  deletedObjects: number;
}

/** A folder whose asset is gone, deleted or expired holds nothing anyone may still use. */
const DEAD: ReadonlySet<AssetStatus | null> = new Set([
  null,
  'deleted',
  'expired',
]);

/**
 * Orphan objects (ADR 025): asset folders in storage whose asset has no row, or is `deleted` or
 * `expired`, and whose newest object is older than the grace period (24 h). Storage is listed
 * by folder (a delimiter listing of `originals/{type}/`, `originals/` for pre-Task-13 folders,
 * and `outputs/`), never object by object; only a candidate folder's objects are listed, to
 * find its newest. Dry run (`ORPHAN_DRY_RUN`) reports and deletes nothing; at most
 * `ORPHAN_MAX_PER_RUN` folders per run.
 *
 * Old version folders (`outputs/{id}/v{n}/` below the current profile) are left for now.
 */
@Injectable()
export class SweepOrphanObjects {
  private readonly logger = new Logger(SweepOrphanObjects.name);

  constructor(
    private readonly storage: StoragePort,
    private readonly assets: AssetRepository,
    private readonly settings: AssetMaintenanceSettings,
    private readonly clock: Clock,
  ) {}

  /** `dryRun` overrides ORPHAN_DRY_RUN for this run (an admin run-now, ADR 026). */
  async execute(options: { dryRun?: boolean } = {}): Promise<OrphanReport> {
    const { graceMs, maxPerRun } = this.settings.orphans;
    const dryRun = options.dryRun ?? this.settings.orphans.dryRun;
    const folders = await this.assetFolders();
    const statuses = await this.assets.findStatuses([
      ...new Set(folders.map((f) => f.assetId)),
    ]);
    const settledBefore = this.clock.now().getTime() - graceMs;

    const orphans: OrphanFolder[] = [];
    let deletedObjects = 0;
    for (const folder of folders) {
      if (orphans.length >= maxPerRun) break;
      const status = statuses.get(folder.assetId) ?? null;
      if (!DEAD.has(status)) continue;
      const newest = await this.newestObject(folder);
      if (newest === null || newest >= settledBefore) continue;
      const orphan = { ...folder, status };
      orphans.push(orphan);
      if (dryRun) {
        this.logger.log(
          `Orphan sweep dry run: would delete ${folder.bucket}:${folder.prefix} (asset ${status ?? 'missing'})`,
        );
        continue;
      }
      deletedObjects += await this.storage.deletePrefix({
        bucket: folder.bucket,
        prefix: folder.prefix,
      });
      this.logger.warn(
        `Deleted orphan folder ${folder.bucket}:${folder.prefix} (asset ${status ?? 'missing'})`,
      );
    }
    return { dryRun, orphans, deletedObjects };
  }

  /** Every asset folder in both buckets. */
  private async assetFolders(): Promise<Omit<OrphanFolder, 'status'>[]> {
    const folders: Omit<OrphanFolder, 'status'>[] = [];
    const collect = async (bucket: BucketRole, prefix: string) => {
      for await (const folder of this.storage.listFolders({ bucket, prefix })) {
        const assetId = folder.slice(prefix.length, -1);
        if (ASSET_ID_PATTERN.test(assetId)) {
          folders.push({ assetId, bucket, prefix: folder });
        }
      }
    };
    for (const type of ASSET_TYPES) {
      await collect('originals', `originals/${type}/`);
    }
    await collect('originals', 'originals/'); // pre-Task-13 originals/{assetId}/
    await collect('outputs', 'outputs/');
    return folders;
  }

  /** Last-modified time of the folder's newest object (ms), or `null` when it's empty. */
  private async newestObject(
    folder: Omit<OrphanFolder, 'status'>,
  ): Promise<number | null> {
    let newest: number | null = null;
    for await (const object of this.storage.list({
      bucket: folder.bucket,
      prefix: folder.prefix,
    })) {
      const at = object.lastModified?.getTime() ?? Number.POSITIVE_INFINITY;
      newest = newest === null ? at : Math.max(newest, at);
    }
    return newest;
  }
}
