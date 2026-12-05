import type { Asset } from '../../domain/asset.js';
import type { AssetStatus } from '../../domain/asset-status.js';

export abstract class AssetRepository {
  abstract findById(id: string): Promise<Asset | null>;
  /**
   * Loads the asset and locks its row until the surrounding transaction ends (`FOR UPDATE`).
   * Attach and deletion both take this lock, so a concurrent attach and a GC deletion run one
   * after the other (ADR 024). Must be called inside `TransactionRunner.run`.
   */
  abstract lockById(id: string): Promise<Asset | null>;
  /** Just the status: the cheap read cancellation polls. `null` when the asset is gone. */
  abstract findStatus(id: string): Promise<AssetStatus | null>;
  /** Sets `lastDetachedAt` (not a status change: no version bump, no event). */
  abstract recordDetach(id: string, at: Date): Promise<void>;
  /**
   * GC candidates, oldest first (ADR 024): unattached `ready` and `failed` assets whose status
   * and last detach are both older than `settledBefore`, and unattached `expired` assets of
   * any age.
   */
  abstract findCollectableIds(input: {
    settledBefore: Date;
    limit: number;
  }): Promise<string[]>;
  /** The status of each asset that exists among `ids`. */
  abstract findStatuses(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, AssetStatus>>;
  /** Ids of assets in `status` since before `changedBefore`, oldest first. */
  abstract findIdsInStatusSince(input: {
    status: AssetStatus;
    changedBefore: Date;
    limit: number;
  }): Promise<string[]>;
  /**
   * Deletes up to `limit` tombstones (`deleted` assets) whose deletion is older than
   * `deletedBefore`, with what still hangs on them. Returns how many.
   */
  abstract purgeTombstones(deletedBefore: Date, limit: number): Promise<number>;
  /** Ids of assets in a status, oldest status change first. */
  abstract findIdsInStatus(
    status: AssetStatus,
    limit: number,
  ): Promise<string[]>;
  /** The assets that exist among `ids`, in no particular order. */
  abstract findManyByIds(ids: readonly string[]): Promise<Asset[]>;
  /** Inserts a new asset (`asset.isNew`). */
  abstract create(asset: Asset): Promise<void>;
  /**
   * Persists changes and writes one outbox event per recorded status change, atomically.
   * Throws `ConcurrencyConflictError` if the stored version is no longer `persistedVersion`.
   */
  abstract save(asset: Asset): Promise<void>;
}
