import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { DomainError } from '../../../../common/errors/domain-error.js';
import { IdGenerator } from '../../../../common/id/id-generator.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import type { AssetStatus } from '../../domain/asset-status.js';
import { AssetNotFoundError } from '../../domain/errors.js';
import { ProcessingJob } from '../../domain/processing-job.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { EnqueueProcessing } from '../processing/enqueue-processing.js';

/** Only a `failed` asset is retried. */
export class AssetNotFailedError extends DomainError {
  readonly code = 'ASSET_NOT_FAILED';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, status: AssetStatus) {
    super(`Asset ${assetId} is ${status}; only a failed asset can be retried`);
    this.details = { status };
  }
}

/**
 * Admin retry (README §7.1, ADR 025): a `failed` asset goes back to `queued` with a fresh
 * processing job (recovery count 0), which starts from the beginning. For PROCESSING_LOST,
 * and for failures fixed on our side (disk, a stalled encoder).
 */
@Injectable()
export class RetryAsset {
  private readonly logger = new Logger(RetryAsset.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly jobs: ProcessingJobRepository,
    private readonly enqueue: EnqueueProcessing,
    private readonly transaction: TransactionRunner,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    assetId: string;
    requestedBy: string;
  }): Promise<{ assetId: string; status: AssetStatus }> {
    const previous = await this.transaction.run(async () => {
      const asset = await this.assets.lockById(input.assetId);
      if (!asset) throw new AssetNotFoundError(input.assetId);
      if (asset.status !== 'failed') {
        throw new AssetNotFailedError(asset.id, asset.status);
      }
      const errorCode = asset.errorCode;
      const now = this.clock.now();
      asset.transitionTo('queued', { at: now });
      await this.assets.save(asset);
      await this.jobs.create(
        ProcessingJob.create({
          id: this.ids.generate('job'),
          assetId: asset.id,
          pipeline: asset.type,
          at: now,
        }),
      );
      return errorCode;
    });
    await this.enqueue.execute(input.assetId);
    this.logger.log(
      `Asset ${input.assetId} (failed with ${previous ?? '?'}) retried by ${input.requestedBy}`,
    );
    return { assetId: input.assetId, status: 'queued' };
  }
}
