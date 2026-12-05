import type { AssetReference } from '../../domain/asset-reference.js';

/** Main's records that use each asset (ADR 024). */
export abstract class AssetReferenceRepository {
  /** Adds it; one that exists already is left as is. Returns whether it was added. */
  abstract add(reference: AssetReference): Promise<boolean>;
  /** Removes it. Returns whether it existed. */
  abstract remove(input: {
    assetId: string;
    refType: string;
    refId: string;
  }): Promise<boolean>;
  abstract count(assetId: string): Promise<number>;
  /** Per asset; assets without references are absent from the map. */
  abstract countByAssets(
    assetIds: readonly string[],
  ): Promise<ReadonlyMap<string, number>>;
  abstract deleteByAsset(assetId: string): Promise<number>;
}
