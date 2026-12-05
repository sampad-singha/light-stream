import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import type { AttachmentState } from '../../domain/asset-reference.js';
import { isDeletedOrDeleting } from '../../domain/asset-status.js';
import { AssetDeletedError, AssetNotFoundError } from '../../domain/errors.js';
import { AssetReferenceRepository } from '../ports/asset-reference.repository.js';
import { AssetRepository } from '../ports/asset.repository.js';

export interface ReferenceInput {
  assetId: string;
  refType: string;
  refId: string;
}

/**
 * Main's record starts using the asset (ADR 024). Idempotent per record. Allowed in every
 * state but `deleting` and `deleted` (409 ASSET_DELETED). It takes the asset's row lock, as
 * deletion does, so an attach racing GC either lands first (and GC skips the asset) or sees
 * it deleting.
 */
@Injectable()
export class AttachAsset {
  constructor(
    private readonly assets: AssetRepository,
    private readonly references: AssetReferenceRepository,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  execute(input: ReferenceInput): Promise<AttachmentState> {
    return this.transaction.run(async () => {
      const asset = await this.assets.lockById(input.assetId);
      if (!asset) throw new AssetNotFoundError(input.assetId);
      if (isDeletedOrDeleting(asset.status)) {
        throw new AssetDeletedError(asset.id, asset.status);
      }
      await this.references.add({ ...input, createdAt: this.clock.now() });
      const referenceCount = await this.references.count(asset.id);
      return {
        assetId: asset.id,
        attached: referenceCount > 0,
        referenceCount,
      };
    });
  }
}

/**
 * Main's record stops using the asset. Idempotent per record; removing a reference records
 * `lastDetachedAt`, from which GC counts. Allowed in any state (after deletion it's a no-op).
 */
@Injectable()
export class DetachAsset {
  constructor(
    private readonly assets: AssetRepository,
    private readonly references: AssetReferenceRepository,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  execute(input: ReferenceInput): Promise<AttachmentState> {
    return this.transaction.run(async () => {
      const asset = await this.assets.lockById(input.assetId);
      if (!asset) throw new AssetNotFoundError(input.assetId);
      if (await this.references.remove(input)) {
        await this.assets.recordDetach(asset.id, this.clock.now());
      }
      const referenceCount = await this.references.count(asset.id);
      return {
        assetId: asset.id,
        attached: referenceCount > 0,
        referenceCount,
      };
    });
  }
}
