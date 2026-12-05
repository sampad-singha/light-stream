import type { AssetOutput } from '../../domain/asset-output.js';

export abstract class AssetOutputRepository {
  /** Idempotent: an output whose object key is already recorded is skipped (safe on retry). */
  abstract addMany(outputs: readonly AssetOutput[]): Promise<void>;
  abstract listByAsset(assetId: string): Promise<AssetOutput[]>;
  /** The asset's output rows (their objects are deleted separately). */
  abstract deleteByAsset(assetId: string): Promise<number>;
  /** Outputs of several assets, oldest first. */
  abstract listByAssets(assetIds: readonly string[]): Promise<AssetOutput[]>;
}
