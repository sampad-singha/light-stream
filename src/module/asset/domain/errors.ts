import { DomainError } from '../../../common/errors/domain-error.js';

export class InvalidStateTransitionError extends DomainError {
  readonly code = 'INVALID_STATE_TRANSITION';

  constructor(
    readonly entity: string,
    readonly id: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`${entity} ${id} cannot move from ${from} to ${to}`);
  }
}

export class MissingErrorCodeError extends DomainError {
  readonly code = 'MISSING_ERROR_CODE';

  constructor(entity: string, id: string) {
    super(`${entity} ${id} cannot fail without an errorCode`);
  }
}

/**
 * The asset is being deleted or is gone (ADR 024): no attach, and running work stops. Permanent:
 * a processing job that meets it fails at once, with no retry.
 */
export class AssetDeletedError extends DomainError {
  readonly code = 'ASSET_DELETED';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, status: string) {
    super(`Asset ${assetId} is ${status}`);
    this.details = { status };
  }
}

/** Main's records still use the asset; deleting it needs `force` (and the admin scope). */
export class AssetAttachedError extends DomainError {
  readonly code = 'ASSET_ATTACHED';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, referenceCount: number) {
    super(
      `Asset ${assetId} is used by ${referenceCount} record(s); detach them first, or delete with force`,
    );
    this.details = { referenceCount };
  }
}

export class AssetNotFoundError extends DomainError {
  readonly code = 'ASSET_NOT_FOUND';

  constructor(readonly assetId: string) {
    super(`Asset ${assetId} does not exist`);
  }
}

// ── Upload sessions ─────────────────────────────────────────────────────────

export class ContentTypeNotAllowedError extends DomainError {
  readonly code = 'CONTENT_TYPE_NOT_ALLOWED';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    assetType: string,
    contentType: string,
    allowedContentTypes: readonly string[],
  ) {
    super(`Content type ${contentType} is not allowed for ${assetType} assets`);
    this.details = {
      assetType,
      contentType,
      allowedContentTypes: [...allowedContentTypes],
    };
  }
}

export class UploadTooLargeError extends DomainError {
  readonly code = 'UPLOAD_TOO_LARGE';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetType: string, sizeBytes: number, maxSizeBytes: number) {
    super(
      `${sizeBytes} bytes is over the ${maxSizeBytes}-byte limit for ${assetType} assets`,
    );
    this.details = { assetType, sizeBytes, maxSizeBytes };
  }
}

export class UploadNotFoundError extends DomainError {
  readonly code = 'UPLOAD_NOT_FOUND';

  constructor(readonly uploadId: string) {
    super(`Upload ${uploadId} does not exist`);
  }
}

/** The session's TTL has passed: the upload is abandoned and the user must upload again. */
export class UploadExpiredError extends DomainError {
  readonly code = 'UPLOAD_EXPIRED';

  constructor(readonly uploadId: string) {
    super(`Upload ${uploadId} has expired; start a new upload`);
  }
}

/** The session was completed or aborted, so it takes no more URLs. */
export class UploadNotOpenError extends DomainError {
  readonly code = 'UPLOAD_NOT_OPEN';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    readonly uploadId: string,
    state: string,
  ) {
    super(`Upload ${uploadId} is ${state}`);
    this.details = { state };
  }
}

export class UploadModeMismatchError extends DomainError {
  readonly code = 'UPLOAD_MODE_MISMATCH';

  constructor(uploadId: string, mode: string, operation: string) {
    super(
      `Upload ${uploadId} is a ${mode} upload: ${operation} does not apply`,
    );
  }
}

export class InvalidPartNumberError extends DomainError {
  readonly code = 'INVALID_PART_NUMBER';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(partNumbers: readonly number[], partCount: number) {
    super(
      `Part numbers must be between 1 and ${partCount}; got ${partNumbers.join(', ')}`,
    );
    this.details = { invalidPartNumbers: [...partNumbers], partCount };
  }
}

/** Storage doesn't hold the whole file yet. Nothing changed; upload the rest and retry. */
export class IncompleteUploadError extends DomainError {
  readonly code = 'INCOMPLETE_UPLOAD';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    uploadId: string,
    reason: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(`Upload ${uploadId} is not complete: ${reason}`);
    this.details = details;
  }
}

/** Storage holds a different number of bytes than the session declared. */
export class UploadSizeMismatchError extends DomainError {
  readonly code = 'UPLOAD_SIZE_MISMATCH';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    uploadId: string,
    expectedBytes: number,
    actualBytes: number,
    partNumber?: number,
  ) {
    super(
      partNumber === undefined
        ? `Upload ${uploadId} holds ${actualBytes} bytes; ${expectedBytes} were declared`
        : `Part ${partNumber} of upload ${uploadId} holds ${actualBytes} bytes; ${expectedBytes} were expected`,
    );
    this.details = {
      expectedBytes,
      actualBytes,
      ...(partNumber === undefined ? {} : { partNumber }),
    };
  }
}

/**
 * The caller reused an `Idempotency-Key` for a different upload. The idempotency layer
 * catches this while it still has the record; this covers retries after the record expired.
 */
export class UploadRequestMismatchError extends DomainError {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';

  constructor(uploadId: string) {
    super(
      `This Idempotency-Key already created upload ${uploadId} for a different file`,
    );
  }
}

// ── Processing: the file itself is the problem (permanent: no retry, ADR 019) ─────

/** The bytes match no format the service knows (not even text). */
export class UnsupportedFileTypeError extends DomainError {
  readonly code = 'UNSUPPORTED_FILE_TYPE';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, reason = 'the bytes match no known file type') {
    super(`Asset ${assetId}: ${reason}`);
    this.details = { reason };
  }
}

/** The real type, from the bytes, isn't allowed for the asset type. */
export class TypeNotAllowedError extends DomainError {
  readonly code = 'TYPE_NOT_ALLOWED';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    assetId: string,
    assetType: string,
    detectedContentType: string,
    allowedContentTypes: readonly string[],
  ) {
    super(
      `Asset ${assetId}: the file is ${detectedContentType}, which is not allowed for ${assetType} assets`,
    );
    this.details = {
      assetType,
      detectedContentType,
      allowedContentTypes: [...allowedContentTypes],
    };
  }
}

/** Storage holds a different number of bytes than the upload verified (it was replaced). */
export class SizeMismatchError extends DomainError {
  readonly code = 'SIZE_MISMATCH';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, expectedBytes: number, actualBytes: number) {
    super(
      `Asset ${assetId}: storage holds ${actualBytes} bytes; the upload had ${expectedBytes}`,
    );
    this.details = { expectedBytes, actualBytes };
  }
}

/** Over the asset type's size limit. */
export class FileTooLargeError extends DomainError {
  readonly code = 'FILE_TOO_LARGE';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, sizeBytes: number, maxSizeBytes: number) {
    super(
      `Asset ${assetId}: ${sizeBytes} bytes is over the ${maxSizeBytes}-byte limit`,
    );
    this.details = { sizeBytes, maxSizeBytes };
  }
}

/** A recognised format that can't be read: a damaged container, header or stream. */
export class CorruptFileError extends DomainError {
  readonly code = 'CORRUPT_FILE';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, reason: string) {
    super(`Asset ${assetId}: the file is damaged or unreadable: ${reason}`);
    this.details = { reason };
  }
}

/** An Office document carrying VBA macros. */
export class MacroEnabledDocumentError extends DomainError {
  readonly code = 'MACRO_ENABLED_DOCUMENT';
  readonly permanent = true;

  constructor(assetId: string) {
    super(`Asset ${assetId}: documents with macros are not accepted`);
  }
}

/** An image with more pixels than allowed. */
export class ImageDimensionsTooLargeError extends DomainError {
  readonly code = 'IMAGE_DIMENSIONS_TOO_LARGE';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    assetId: string,
    width: number,
    height: number,
    maxPixels: number,
  ) {
    super(
      `Asset ${assetId}: ${width}×${height} is over the ${maxPixels}-pixel limit`,
    );
    this.details = { width, height, maxPixels };
  }
}

// ── Video (permanent unless noted, ADR 020) ───────────────────────────────────

/** Longer than VIDEO_MAX_DURATION. */
export class DurationTooLongError extends DomainError {
  readonly code = 'DURATION_TOO_LONG';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, durationSeconds: number, maxSeconds: number) {
    super(
      `Asset ${assetId}: ${durationSeconds} s is over the ${maxSeconds}-second limit`,
    );
    this.details = { durationSeconds, maxSeconds };
  }
}

/** Above 4K (or the configured limit), in either orientation. */
export class ResolutionTooHighError extends DomainError {
  readonly code = 'RESOLUTION_TOO_HIGH';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    assetId: string,
    width: number,
    height: number,
    maxLongSide: number,
    maxShortSide: number,
  ) {
    super(
      `Asset ${assetId}: ${width}x${height} is above the ${maxLongSide}x${maxShortSide} limit`,
    );
    this.details = { width, height, maxLongSide, maxShortSide };
  }
}

/**
 * No worker had enough free disk for the job for too long. Permanent: the asset fails, and
 * operators are alerted (the worker's disk is too small for the upload limit).
 */
export class InsufficientWorkerDiskError extends DomainError {
  readonly code = 'INSUFFICIENT_WORKER_DISK';
  readonly permanent = true;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    taskId: string,
    neededBytes: number,
    freeBytes: number,
    waitedMs: number,
  ) {
    super(
      `Task ${taskId}: no worker had ${neededBytes} bytes free (last saw ${freeBytes}) for ${Math.round(waitedMs / 60_000)} min`,
    );
    this.details = { neededBytes, freeBytes, waitedMs };
  }
}
