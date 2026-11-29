import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { MultipartUploadNotFoundError } from '../../../../common/storage/storage.errors.js';
import { StoragePort } from '../../../../common/storage/storage.port.js';
import {
  IncompleteUploadError,
  UploadNotFoundError,
  UploadSizeMismatchError,
} from '../../domain/errors.js';
import { checkStoredParts } from '../../domain/upload-plan.js';
import type { UploadSession } from '../../domain/upload-session.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { ConfirmUpload, type UploadCompletion } from './confirm-upload.js';
import { UploadStorage } from './upload-storage.js';

/** How many missing part numbers an INCOMPLETE_UPLOAD error lists. */
const MISSING_PARTS_LISTED = 100;

/**
 * The browser finished uploading; Main calls complete. This is the normal, required trigger
 * for both modes (ADR 016). Nothing the client reports is trusted:
 *
 * - single PUT: `ConfirmUpload` heads the object and checks its size;
 * - multipart: the parts list comes from storage (ListParts), never from the client. It
 *   must hold parts 1…partCount with the planned sizes; then storage completes the upload
 *   from that list, and `ConfirmUpload` checks the resulting object.
 *
 * Any failed check changes nothing, so the client can upload what's missing and call again.
 * Repeating the call on a completed session returns the same result.
 */
@Injectable()
export class CompleteUpload {
  constructor(
    private readonly sessions: UploadSessionRepository,
    private readonly storage: StoragePort,
    private readonly uploadStorage: UploadStorage,
    private readonly confirm: ConfirmUpload,
    private readonly clock: Clock,
  ) {}

  async execute(uploadId: string): Promise<UploadCompletion> {
    const session = await this.sessions.findById(uploadId);
    if (!session) throw new UploadNotFoundError(uploadId);

    if (session.state !== 'completed') {
      session.assertOpenAt(this.clock.now());
      if (session.mode === 'multipart') await this.completeMultipart(session);
    }
    return this.confirm.execute(uploadId);
  }

  private async completeMultipart(session: UploadSession): Promise<void> {
    const plan = session.plan;
    if (plan.mode !== 'multipart') return;
    const storageUploadId = session.storageUploadId;
    if (!storageUploadId) {
      throw new IncompleteUploadError(session.id, 'no part has been uploaded', {
        missingPartCount: plan.partCount,
        partCount: plan.partCount,
      });
    }
    const location = this.uploadStorage.original(session);

    let stored;
    try {
      stored = await this.storage.listUploadedParts({
        ...location,
        uploadId: storageUploadId,
      });
    } catch (error) {
      // Storage already completed it: an earlier call crashed (or a concurrent one won)
      // before confirming. ConfirmUpload checks the object that completion produced.
      if (error instanceof MultipartUploadNotFoundError) return;
      throw error;
    }

    const verdict = checkStoredParts(plan, session.expectedSizeBytes, stored);
    if (verdict.kind === 'incomplete') {
      const missing = verdict.missingPartNumbers;
      throw new IncompleteUploadError(
        session.id,
        `${missing.length} of ${plan.partCount} parts have not been uploaded`,
        {
          missingPartNumbers: missing.slice(0, MISSING_PARTS_LISTED),
          missingPartCount: missing.length,
          partCount: plan.partCount,
        },
      );
    }
    if (verdict.kind === 'size_mismatch') {
      throw new UploadSizeMismatchError(
        session.id,
        verdict.expectedBytes,
        verdict.actualBytes,
        verdict.partNumber,
      );
    }

    try {
      await this.storage.completeMultipartUpload({
        ...location,
        uploadId: storageUploadId,
        parts: verdict.parts,
      });
    } catch (error) {
      // A concurrent call completed it between our ListParts and this request.
      if (!(error instanceof MultipartUploadNotFoundError)) throw error;
    }
  }
}
