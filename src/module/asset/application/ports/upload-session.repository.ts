import type { UploadSession } from '../../domain/upload-session.js';

/** Another session already holds this caller's Idempotency-Key (the database enforces it). */
export class DuplicateUploadRequestError extends Error {
  constructor(
    readonly createdBy: string,
    readonly idempotencyKey: string,
  ) {
    super(`An upload session already exists for this Idempotency-Key`);
    this.name = 'DuplicateUploadRequestError';
  }
}

export abstract class UploadSessionRepository {
  abstract findById(id: string): Promise<UploadSession | null>;
  abstract findByAssetId(assetId: string): Promise<UploadSession | null>;
  abstract findByObjectKey(objectKey: string): Promise<UploadSession | null>;
  abstract findByIdempotencyKey(
    createdBy: string,
    idempotencyKey: string,
  ): Promise<UploadSession | null>;
  /** Open sessions whose TTL passed before `cutoff`, oldest first. */
  abstract listOpenExpiredBefore(
    cutoff: Date,
    limit: number,
  ): Promise<UploadSession[]>;
  /**
   * Inserts a new session. Throws `DuplicateUploadRequestError` when the caller's
   * Idempotency-Key is taken; the surrounding transaction is then unusable.
   */
  /**
   * Open single-PUT sessions created in [`createdAfter`, `createdBefore`), oldest first: the
   * missed-upload reconciler's candidates (ADR 025).
   */
  abstract listOpenSingleCreatedBetween(input: {
    createdAfter: Date;
    createdBefore: Date;
    limit: number;
  }): Promise<UploadSession[]>;
  abstract create(session: UploadSession): Promise<void>;
  /**
   * Records storage's multipart upload id, only if none is recorded yet and the session is
   * still open (compare-and-set). Returns whether this call recorded it.
   */
  abstract recordStorageUploadId(
    sessionId: string,
    storageUploadId: string,
    at: Date,
  ): Promise<boolean>;
  abstract save(session: UploadSession): Promise<void>;
}
