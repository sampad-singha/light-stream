import { Injectable } from '@nestjs/common';
import type { Asset } from '../domain/asset.js';
import type { AssetOutput } from '../domain/asset-output.js';
import { AssetNotFoundError } from '../domain/errors.js';
import { AssetOutputRepository } from './ports/asset-output.repository.js';
import { AssetRepository } from './ports/asset.repository.js';

export interface AssetWithOutputs {
  asset: Asset;
  outputs: readonly AssetOutput[];
}

/** Read side for Main: technical status, metadata and which outputs exist. */
@Injectable()
export class AssetQueries {
  constructor(
    private readonly assets: AssetRepository,
    private readonly outputs: AssetOutputRepository,
  ) {}

  async get(assetId: string): Promise<AssetWithOutputs> {
    const asset = await this.assets.findById(assetId);
    if (!asset) throw new AssetNotFoundError(assetId);
    return { asset, outputs: await this.outputs.listByAsset(assetId) };
  }

  /** In request order, duplicates removed; ids that don't exist are listed in `notFound`. */
  async getMany(
    assetIds: readonly string[],
  ): Promise<{ found: AssetWithOutputs[]; notFound: string[] }> {
    const ids = [...new Set(assetIds)];
    const [assets, outputs] = await Promise.all([
      this.assets.findManyByIds(ids),
      this.outputs.listByAssets(ids),
    ]);
    const byId = new Map(assets.map((a) => [a.id, a]));
    const found: AssetWithOutputs[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const asset = byId.get(id);
      if (!asset) {
        notFound.push(id);
        continue;
      }
      found.push({ asset, outputs: outputs.filter((o) => o.assetId === id) });
    }
    return { found, notFound };
  }
}
