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
