import type { Asset } from '../../domain/asset.js';

export abstract class AssetRepository {
  abstract findById(id: string): Promise<Asset | null>;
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
