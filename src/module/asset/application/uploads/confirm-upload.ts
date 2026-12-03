import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { ConcurrencyConflictError } from '../../../../common/errors/domain-error.js';
import { IdGenerator } from '../../../../common/id/id-generator.js';
import { StoragePort } from '../../../../common/storage/storage.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import type { AssetStatus } from '../../domain/asset-status.js';
import {
  AssetNotFoundError,
  IncompleteUploadError,
  InvalidStateTransitionError,
  UploadNotFoundError,
  UploadSizeMismatchError,
} from '../../domain/errors.js';
import { ProcessingJob } from '../../domain/processing-job.js';
import { EnqueueProcessing } from '../processing/enqueue-processing.js';
import type { UploadSession } from '../../domain/upload-session.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { UploadStorage } from './upload-storage.js';

export interface UploadCompletion {
  assetId: string;
  uploadId: string;
  /** The asset's current status: `queued` right after completion, later whatever follows. */
  status: AssetStatus;
  /** Verified against storage. */
  sizeBytes: number;
  completedAt: Date;
}

/**
 * The one use case that accepts an upload (README §5.1 step 9), whatever triggered it: the
 * complete call from Main now, the single-PUT object event as a backup in Task 6.
 *
 * Checks the object storage holds against the session, then in one transaction: session
 * `completed`, asset `uploaded`, a processing job, asset `queued`, with an outbox event per
 * status change. Idempotent: confirming a completed session returns the same result, and
 * of two concurrent confirmations the asset's version check lets exactly one commit.
 *
 * After the commit, the processing job is put on its queue; every repeated call ensures it
 * is there (a no-op once it is).
 */
@Injectable()
export class ConfirmUpload {
  constructor(
    private readonly assets: AssetRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly jobs: ProcessingJobRepository,
    private readonly transaction: TransactionRunner,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly storage: StoragePort,
    private readonly uploadStorage: UploadStorage,
    private readonly enqueue: EnqueueProcessing,
  ) {}

  async execute(uploadId: string): Promise<UploadCompletion> {
    const session = await this.load(uploadId);
    if (session.state === 'completed') {
      // A repeated call also repairs an enqueue its first run lost (Redis was down).
      await this.enqueue.execute(session.assetId);
      return this.result(session);
    }
    session.assertOpenAt(this.clock.now());

    const head = await this.storage.headObject(
      this.uploadStorage.original(session),
    );
    if (!head) {
      throw new IncompleteUploadError(
        uploadId,
        'storage holds no file for it yet',
      );
    }
    if (head.sizeBytes !== session.expectedSizeBytes) {
      throw new UploadSizeMismatchError(
        uploadId,
        session.expectedSizeBytes,
        head.sizeBytes,
      );
    }

    try {
      await this.transaction.run(() => this.accept(session.assetId, uploadId));
    } catch (error) {
      // A concurrent confirmation that committed first shows up as a version conflict, or
      // as an asset already past pending_upload. Either way, if the session is completed
      // now, that is this call's result too.
      if (
        !(error instanceof ConcurrencyConflictError) &&
        !(error instanceof InvalidStateTransitionError)
      ) {
        throw error;
      }
      const latest = await this.load(uploadId);
      if (latest.state !== 'completed') throw error;
    }

    const final = await this.load(uploadId);
    if (final.state !== 'completed') {
      throw new Error(`Upload ${uploadId} is still open after confirmation`);
    }
    // Only after the commit (ADR 018). If Redis is down this throws, and the caller's retry
    // (Main's complete call, the redelivered object event) enqueues; a crash right here is
    // left to the reconciler (Task 14).
    await this.enqueue.execute(final.assetId);
    return this.result(final);
  }

  private async accept(assetId: string, uploadId: string): Promise<void> {
    // The asset first: it carries the version check. Under READ COMMITTED each query sees
    // the latest commit, so a session read after it is never older than the asset.
    const asset = await this.assets.findById(assetId);
    if (!asset) throw new AssetNotFoundError(assetId);
    const session = await this.load(uploadId);
    if (session.state === 'completed') return;

    const now = this.clock.now();
    session.assertOpenAt(now);
    session.complete(now);
    asset.transitionTo('uploaded', { at: now });
    const job = ProcessingJob.create({
      id: this.ids.generate('job'),
      assetId: asset.id,
      pipeline: asset.type,
      at: now,
    });
    asset.transitionTo('queued', { at: now });

    // The asset's version check comes first: a concurrent writer fails here and rolls back.
    await this.assets.save(asset);
    await this.sessions.save(session);
    await this.jobs.create(job);
  }

  private async load(uploadId: string): Promise<UploadSession> {
    const session = await this.sessions.findById(uploadId);
    if (!session) throw new UploadNotFoundError(uploadId);
    return session;
  }

  private async result(session: UploadSession): Promise<UploadCompletion> {
    const asset = await this.assets.findById(session.assetId);
    if (!asset) throw new AssetNotFoundError(session.assetId);
    return {
      assetId: asset.id,
      uploadId: session.id,
      status: asset.status,
      sizeBytes: session.expectedSizeBytes,
      completedAt: session.completedAt!,
    };
  }
}
