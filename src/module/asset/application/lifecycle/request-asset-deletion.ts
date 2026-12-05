import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { JobQueue } from '../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import type { AssetStatus } from '../../domain/asset-status.js';
import { AssetAttachedError, AssetNotFoundError } from '../../domain/errors.js';
import { AssetReferenceRepository } from '../ports/asset-reference.repository.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { deleteAssetJob } from './lifecycle-jobs.js';

/**
 * Main asks to delete an asset (ADR 024, README §5.6). In one transaction, under the row
 * lock: an attached asset needs `force` (the controller checks the admin scope), then the
 * asset becomes `deleting` and an open upload session is aborted (no upload can land any
 * more). Then the delete job is enqueued, which does the rest.
 *
 * Idempotent: an asset already `deleting` or `deleted` answers its status, and a `deleting`
 * one gets its job enqueued again (a lost enqueue is repaired by retrying the request).
 */
@Injectable()
export class RequestAssetDeletion {
  private readonly logger = new Logger(RequestAssetDeletion.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly references: AssetReferenceRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly queue: JobQueue,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    assetId: string;
    force: boolean;
    requestedBy: string;
  }): Promise<{ assetId: string; status: AssetStatus }> {
    const status = await this.transaction.run(async () => {
      const asset = await this.assets.lockById(input.assetId);
      if (!asset) throw new AssetNotFoundError(input.assetId);
      if (asset.status === 'deleting' || asset.status === 'deleted') {
        return asset.status;
      }
      const referenceCount = await this.references.count(asset.id);
      if (referenceCount > 0 && !input.force) {
        throw new AssetAttachedError(asset.id, referenceCount);
      }
      const now = this.clock.now();
      asset.transitionTo('deleting', { at: now });
      await this.assets.save(asset);
      const session = await this.sessions.findByAssetId(asset.id);
      if (session?.state === 'open') {
        session.abort(now);
        await this.sessions.save(session);
      }
      const forced =
        referenceCount > 0 ? ` (forced; ${referenceCount} reference(s))` : '';
      this.logger.log(
        `Asset ${asset.id} deleting at the request of ${input.requestedBy}${forced}`,
      );
      return asset.status;
    });
    if (status === 'deleting') {
      await this.queue.enqueue(deleteAssetJob(input.assetId));
    }
    return { assetId: input.assetId, status };
  }
}
