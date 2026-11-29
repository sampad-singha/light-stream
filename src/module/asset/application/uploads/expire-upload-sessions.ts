import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { ConcurrencyConflictError } from '../../../../common/errors/domain-error.js';
import { StoragePort } from '../../../../common/storage/storage.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { InvalidStateTransitionError } from '../../domain/errors.js';
import type { UploadSession } from '../../domain/upload-session.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { UploadSettings } from './upload-settings.js';
import { UploadStorage } from './upload-storage.js';

/**
 * Expires abandoned uploads (README §12, "upload never happens"): open sessions whose TTL
 * passed more than `UPLOAD_EXPIRY_GRACE_SECONDS` ago. For each, storage is cleaned first
 * (every multipart upload for the key is aborted, orphans included, and any object at the
 * key is deleted), then one transaction sets the session and the asset to `expired`, with
 * an `asset.expired` outbox event.
 *
 * Cleaning storage first makes a crash harmless: the session stays open, so the next run
 * repeats the idempotent cleanup. Completion is refused once the TTL has passed, and the
 * grace period keeps this sweep away from a completion that started just before it (on a
 * host whose clock is slightly behind). Multipart uploads are never completed here: an
 * upload nobody called complete for is abandoned, and the user uploads again.
 *
 * TODO(Task 14): schedule this on the maintenance queue, behind the single-runner lock.
 */
@Injectable()
export class ExpireUploadSessions {
  constructor(
    private readonly assets: AssetRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly transaction: TransactionRunner,
    private readonly storage: StoragePort,
    private readonly uploadStorage: UploadStorage,
    private readonly settings: UploadSettings,
    private readonly clock: Clock,
  ) {}

  /** Returns how many sessions were expired. Stops after `maxBatches` batches. */
  async run(
    options: { batchSize?: number; maxBatches?: number } = {},
  ): Promise<number> {
    const { batchSize = 100, maxBatches = 10 } = options;
    let expired = 0;
    for (let batch = 0; batch < maxBatches; batch++) {
      const cutoff = new Date(
        this.clock.now().getTime() - this.settings.expiryGraceSeconds * 1000,
      );
      const due = await this.sessions.listOpenExpiredBefore(cutoff, batchSize);
      for (const session of due) {
        if (await this.expire(session)) expired++;
      }
      if (due.length < batchSize) break;
    }
    return expired;
  }

  /** Returns false when the session was no longer open by the time it was expired. */
  async expire(session: UploadSession): Promise<boolean> {
    const latest = await this.sessions.findById(session.id);
    if (!latest || latest.state !== 'open') return false;

    const location = this.uploadStorage.original(session);
    await this.storage.abortAllMultipartUploads(location);
    await this.storage.deleteObject(location);

    try {
      return await this.transaction.run(async () => {
        // The asset first (it carries the version check), so the session is never older.
        const asset = await this.assets.findById(session.assetId);
        const current = await this.sessions.findById(session.id);
        const now = this.clock.now();
        if (!current || !asset || current.state !== 'open') return false;
        if (!current.isExpiredAt(now)) return false;

        current.expire(now);
        asset.transitionTo('expired', { at: now });
        await this.assets.save(asset);
        await this.sessions.save(current);
        return true;
      });
    } catch (error) {
      // A confirmation committed first: the asset moved on, and the session isn't open.
      if (
        error instanceof ConcurrencyConflictError ||
        error instanceof InvalidStateTransitionError
      ) {
        return false;
      }
      throw error;
    }
  }
}
