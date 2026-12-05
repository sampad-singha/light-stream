import { Injectable, Logger } from '@nestjs/common';
import { isDeletedOrDeleting } from '../../domain/asset-status.js';
import { AssetDeletedError } from '../../domain/errors.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { PipelineSettings } from './pipeline-settings.js';

/** A running job's view of its asset being deleted. */
export interface CancellationWatch {
  /** Aborts with the job's own signal (timeout, shutdown), or when the asset is deleting. */
  readonly signal: AbortSignal;
  /** The asset is being deleted (or is gone). */
  readonly deleted: boolean;
  /** What to throw for an error the work ended with: `AssetDeletedError` if deletion stopped it. */
  translate(error: unknown): unknown;
  /** Stops watching. Call it in `finally`. */
  stop(): void;
}

/**
 * Deleting an asset cancels its running work (ADR 024). A job can run for an hour in FFmpeg,
 * so between steps isn't enough: while it runs, the asset's status is read every
 * `PROCESSING_CANCEL_CHECK_INTERVAL` (10 s), and when it is `deleting` (or the asset is gone)
 * the watch's signal aborts, which kills FFmpeg and stops uploads. The job then fails with
 * `ASSET_DELETED`, permanently, and the delete job, which waits for running work, goes on.
 */
@Injectable()
export class ProcessingCancellation {
  private readonly logger = new Logger(ProcessingCancellation.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly settings: PipelineSettings,
  ) {}

  watch(assetId: string, parent: AbortSignal): CancellationWatch {
    const controller = new AbortController();
    let deleted = false;
    let checking = false;

    const onParentAbort = () => controller.abort(parent.reason);
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onParentAbort, { once: true });

    const check = async () => {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const status = await this.assets.findStatus(assetId);
        if (status === null || isDeletedOrDeleting(status)) {
          deleted = true;
          this.logger.log(
            `Asset ${assetId} is ${status ?? 'gone'}: stopping its processing`,
          );
          controller.abort(new AssetDeletedError(assetId, status ?? 'gone'));
          stop();
        }
      } catch (error) {
        // A failed read is not a deletion; the next tick tries again.
        this.logger.warn(
          `Checking asset ${assetId} for deletion failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(
      () => void check(),
      this.settings.cancelCheckIntervalMs,
    );
    timer.unref();

    const stop = () => {
      clearInterval(timer);
      parent.removeEventListener('abort', onParentAbort);
    };

    return {
      signal: controller.signal,
      get deleted() {
        return deleted;
      },
      translate: (error) =>
        deleted && !(error instanceof AssetDeletedError)
          ? new AssetDeletedError(assetId, 'deleting')
          : error,
      stop,
    };
  }
}
