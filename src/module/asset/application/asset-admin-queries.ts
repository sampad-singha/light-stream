import { Injectable } from '@nestjs/common';
import { AssetNotFoundError } from '../domain/errors.js';
import {
  AssetAdminReadModel,
  type AssetHistory,
  type AssetListFilter,
  type AssetSummary,
} from './ports/asset-admin.read-model.js';

/** The admin views of assets (ADR 026 §6): a filtered list, and one asset's history. */
@Injectable()
export class AssetAdminQueries {
  constructor(private readonly readModel: AssetAdminReadModel) {}

  list(filter: AssetListFilter): Promise<AssetSummary[]> {
    return this.readModel.list(filter);
  }

  async history(
    assetId: string,
    jobs: { limit: number; beforeId?: string },
  ): Promise<AssetHistory> {
    const history = await this.readModel.history(assetId, jobs);
    if (!history) throw new AssetNotFoundError(assetId);
    return history;
  }
}
