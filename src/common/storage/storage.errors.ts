import { DomainError } from '../errors/domain-error.js';
import type { BucketRole } from './storage.port.js';

export class ObjectNotFoundError extends DomainError {
  readonly code = 'OBJECT_NOT_FOUND';

  constructor(
    readonly bucket: BucketRole,
    readonly key: string,
  ) {
    super(`No object at ${bucket}:${key}`);
  }
}

export class MultipartUploadNotFoundError extends DomainError {
  readonly code = 'MULTIPART_UPLOAD_NOT_FOUND';

  constructor(
    readonly bucket: BucketRole,
    readonly key: string,
    readonly uploadId: string,
  ) {
    super(`Multipart upload ${uploadId} for ${bucket}:${key} no longer exists`);
  }
}

/** A caller passed a value the storage contract forbids (bad prefix, part number, TTL…). */
export class InvalidStorageRequestError extends DomainError {
  readonly code = 'INVALID_STORAGE_REQUEST';
}
