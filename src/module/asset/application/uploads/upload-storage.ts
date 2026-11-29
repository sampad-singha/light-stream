import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import {
  StoragePort,
  type PresignedPart,
  type PresignedRequest,
} from '../../../../common/storage/storage.port.js';
import { ObjectKeys, type ObjectKeyRef } from '../../domain/object-keys.js';
import type { UploadSession } from '../../domain/upload-session.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { UploadSettings } from './upload-settings.js';

/**
 * The storage side of an upload session: where the original goes, the multipart upload
 * behind it, and short-lived URLs for the browser. Shared by the upload use cases.
 */
@Injectable()
export class UploadStorage {
  constructor(
    private readonly storage: StoragePort,
    private readonly sessions: UploadSessionRepository,
    private readonly settings: UploadSettings,
    private readonly clock: Clock,
  ) {}

  /** The original's location, always derived from the asset id (README §11). */
  original(session: UploadSession): ObjectKeyRef {
    return ObjectKeys.original(session.assetId);
  }

  /**
   * Storage's multipart upload id for the session, creating the upload if the session has
   * none yet: the first create, or a retry after a crash between the database commit and
   * storage. Two callers racing here both create one; the compare-and-set keeps the first
   * and the loser aborts its own.
   */
  async ensureMultipartUpload(session: UploadSession): Promise<string> {
    if (session.storageUploadId) return session.storageUploadId;

    const location = this.original(session);
    const { uploadId } = await this.storage.createMultipartUpload({
      ...location,
      contentType: session.expectedContentType,
    });
    if (
      await this.sessions.recordStorageUploadId(
        session.id,
        uploadId,
        this.clock.now(),
      )
    ) {
      return uploadId;
    }

    await this.storage.abortMultipartUpload({ ...location, uploadId });
    const winner = (await this.sessions.findById(session.id))?.storageUploadId;
    if (!winner) {
      throw new Error(
        `Upload session ${session.id} closed while its multipart upload was being created`,
      );
    }
    return winner;
  }

  /** A fresh single PUT, signed for exactly the declared type and size. */
  presignPut(session: UploadSession): Promise<PresignedRequest> {
    return this.storage.presignPut({
      ...this.original(session),
      contentType: session.expectedContentType,
      contentLength: session.expectedSizeBytes,
      expiresInSeconds: this.urlTtlSeconds(session),
    });
  }

  async presignParts(
    session: UploadSession,
    partNumbers: readonly number[],
  ): Promise<PresignedPart[]> {
    const uploadId = await this.ensureMultipartUpload(session);
    return this.storage.presignUploadParts({
      ...this.original(session),
      uploadId,
      partNumbers,
      expiresInSeconds: this.urlTtlSeconds(session),
    });
  }

  /** The configured URL lifetime, but never past the session's own expiry. */
  private urlTtlSeconds(session: UploadSession): number {
    const remaining = Math.floor(
      (session.expiresAt.getTime() - this.clock.now().getTime()) / 1000,
    );
    return Math.max(1, Math.min(this.settings.urlTtlSeconds, remaining));
  }
}
