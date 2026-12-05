import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { EdgeDenyList } from '../../../../common/edge/edge-deny-list.port.js';
import { JobDeferral } from '../../../../common/jobs/job-errors.js';
import { StoragePort } from '../../../../common/storage/storage.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { ObjectKeys } from '../../domain/object-keys.js';
import { AssetOutputRepository } from '../ports/asset-output.repository.js';
import { AssetReferenceRepository } from '../ports/asset-reference.repository.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { AssetLifecycleSettings } from './asset-lifecycle-settings.js';

export type DeletionOutcome =
  | { kind: 'deleted'; objects: number }
  | { kind: 'already_deleted' }
  | { kind: 'not_deleting'; status: string }
  | { kind: 'gone' };

/**
 * The delete job (ADR 024), for an asset in `deleting`:
 *
 * 0. **Wait** while any of its processing jobs or video tasks is `running` (they stop on their
 *    own: they check the status and their FFmpeg gets the abort). Each check that finds work
 *    defers the job without using an attempt. Past `waitForJobsMs` it proceeds anyway.
 *    Waiting means a late upload from a dying job can't recreate objects after cleanup.
 * 1. **Block it at the edge** (the deny list), so no cached copy is served either.
 * 2. **Delete every object** under its prefixes, in batches: originals (and an original left
 *    at the pre-Task-13 key) and outputs; abort its multipart uploads.
 * 3. **In one transaction:** delete its outputs, processing jobs (with their tasks) and
 *    references; the asset becomes `deleted` and `asset.deleted` goes to the outbox, which
 *    doesn't depend on the asset row. The row stays as a tombstone.
 *
 * Every step is idempotent, so a retry (or a second job) just does it again.
 */
@Injectable()
export class DeleteAsset {
  private readonly logger = new Logger(DeleteAsset.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly outputs: AssetOutputRepository,
    private readonly jobs: ProcessingJobRepository,
    private readonly references: AssetReferenceRepository,
    private readonly storage: StoragePort,
    private readonly denyList: EdgeDenyList,
    private readonly settings: AssetLifecycleSettings,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  async execute(assetId: string): Promise<DeletionOutcome> {
    const asset = await this.assets.findById(assetId);
    if (!asset) return { kind: 'gone' };
    if (asset.status === 'deleted') return { kind: 'already_deleted' };
    if (asset.status !== 'deleting') {
      this.logger.warn(
        `Delete job for asset ${assetId}, which is ${asset.status}; nothing to do`,
      );
      return { kind: 'not_deleting', status: asset.status };
    }

    // 0. Running work stops by itself; wait for it, within a limit.
    const running = await this.jobs.countRunningWork(assetId);
    if (running > 0) {
      const waited =
        this.clock.now().getTime() - asset.statusChangedAt.getTime();
      const { waitForJobsMs, recheckMs } = this.settings.deletion;
      if (waited < waitForJobsMs) {
        throw new JobDeferral(
          recheckMs,
          `asset ${assetId} still has ${running} running processing job(s) or task(s)`,
        );
      }
      this.logger.warn(
        `Asset ${assetId}: ${running} processing job(s) or task(s) still running after ${Math.round(waited / 1000)} s; deleting anyway`,
      );
    }

    // 1. Refuse it at the edge first.
    if (this.denyList.enabled) {
      await this.denyList.block({
        assetId,
        ttlMs: this.settings.deletion.denyListTtlMs,
        reason: 'asset deleted',
        blockedBy: 'streaming:deletion',
        at: this.clock.now(),
      });
    }

    // 2. The objects.
    const session = await this.sessions.findByAssetId(assetId);
    const original = ObjectKeys.original(asset.type, assetId);
    const originalsPrefix = ObjectKeys.originalsPrefix(asset.type, assetId);
    await this.storage.abortAllMultipartUploads(original);
    let objects =
      (await this.storage.deletePrefix(originalsPrefix)) +
      (await this.storage.deletePrefix(ObjectKeys.outputsPrefix(assetId)));
    if (session && !session.objectKey.startsWith(originalsPrefix.prefix)) {
      // Uploaded before Task 13, at originals/{assetId}/source.
      await this.storage.abortAllMultipartUploads(session.original);
      await this.storage.deleteObject(session.original);
      objects += 1;
    }

    // 3. The rows, the status and the event, together.
    const done = await this.transaction.run(async () => {
      const current = await this.assets.lockById(assetId);
      if (current?.status !== 'deleting') return false;
      await this.outputs.deleteByAsset(assetId);
      await this.jobs.deleteByAsset(assetId);
      await this.references.deleteByAsset(assetId);
      const open = await this.sessions.findByAssetId(assetId);
      if (open?.state === 'open') {
        open.abort(this.clock.now());
        await this.sessions.save(open);
      }
      current.transitionTo('deleted', { at: this.clock.now() });
      await this.assets.save(current);
      return true;
    });
    if (!done) return { kind: 'already_deleted' };
    this.logger.log(
      `Asset ${assetId} deleted (${objects} object(s) removed; a tombstone stays)`,
    );
    return { kind: 'deleted', objects };
  }
}
