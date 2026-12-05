import type { Readable } from 'node:stream';

/**
 * Logical buckets. Each maps to a configured bucket name; both may name the same bucket,
 * because object keys carry their own `originals/` or `outputs/` prefix.
 */
export type BucketRole = 'originals' | 'outputs';

export interface ObjectLocation {
  bucket: BucketRole;
  key: string;
}

/** Outputs never change once written (new encodes go under a new `v{n}/`), so CDNs may keep them forever. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** Originals are private and never served to learners. */
export const PRIVATE_CACHE_CONTROL = 'private, no-store';

/** Highest part number S3-compatible stores accept in one multipart upload. */
export const MAX_MULTIPART_PARTS = 10_000;
/** Longest lifetime SigV4 allows for a presigned URL (7 days). */
export const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;

export interface PresignedRequest {
  method: 'PUT';
  url: string;
  /**
   * Headers the client must send unchanged; they are covered by the signature.
   * `Content-Length` is signed too: the body must be exactly the declared size.
   */
  headers: Readonly<Record<string, string>>;
  expiresAt: Date;
}

export interface PresignedPart {
  partNumber: number;
  url: string;
  expiresAt: Date;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
  sizeBytes: number;
}

export interface ObjectHead {
  sizeBytes: number;
  contentType: string | null;
  etag: string | null;
  lastModified: Date | null;
  cacheControl: string | null;
}

export interface ListedObject {
  key: string;
  sizeBytes: number;
  etag: string | null;
  lastModified: Date | null;
}

export type ObjectBody = Readable | Uint8Array | string;

/**
 * Port: every file operation the service performs, provider-neutral. Callers deal in logical
 * buckets and object keys only; URLs exist only as short-lived presigned requests.
 */
export abstract class StoragePort {
  /** A presigned single PUT, constrained to the given content type and exact length. */
  abstract presignPut(
    input: ObjectLocation & {
      contentType: string;
      contentLength: number;
      expiresInSeconds: number;
    },
  ): Promise<PresignedRequest>;

  abstract createMultipartUpload(
    input: ObjectLocation & { contentType: string },
  ): Promise<{ uploadId: string }>;

  /** Presigned URLs for a batch of part numbers (1–10 000), signed on demand. */
  abstract presignUploadParts(
    input: ObjectLocation & {
      uploadId: string;
      partNumbers: readonly number[];
      expiresInSeconds: number;
    },
  ): Promise<PresignedPart[]>;

  /**
   * The parts storage actually holds, in part order. Completion uses this list, never one
   * reported by the client. Throws `MultipartUploadNotFoundError` if the upload is gone.
   */
  abstract listUploadedParts(
    input: ObjectLocation & { uploadId: string },
  ): Promise<UploadedPart[]>;

  /** Throws `MultipartUploadNotFoundError` if the upload was already completed or aborted. */
  abstract completeMultipartUpload(
    input: ObjectLocation & {
      uploadId: string;
      parts: readonly Pick<UploadedPart, 'partNumber' | 'etag'>[];
    },
  ): Promise<void>;

  /** Idempotent: aborting an upload that no longer exists succeeds. */
  abstract abortMultipartUpload(
    input: ObjectLocation & { uploadId: string },
  ): Promise<void>;

  /**
   * Aborts every in-progress multipart upload for exactly this key, including ones whose
   * upload id was never recorded (a crash right after creating it). Returns how many.
   */
  abstract abortAllMultipartUploads(location: ObjectLocation): Promise<number>;

  /** `null` when the object does not exist. */
  abstract headObject(location: ObjectLocation): Promise<ObjectHead | null>;

  /**
   * Streams an object, optionally a byte range (`end` inclusive).
   * Throws `ObjectNotFoundError` when the object does not exist.
   */
  abstract getObjectStream(
    location: ObjectLocation & { range?: { start: number; end?: number } },
  ): Promise<Readable>;

  /**
   * Writes an object from a stream (any length), bytes or a string. `cacheControl` defaults
   * to `IMMUTABLE_CACHE_CONTROL` for outputs and `PRIVATE_CACHE_CONTROL` for originals.
   */
  abstract putObject(
    input: ObjectLocation & {
      body: ObjectBody;
      contentType: string;
      cacheControl?: string;
    },
  ): Promise<void>;

  /**
   * Copies an object inside storage, across buckets too, without the bytes passing through
   * this process. The copy gets the given content type and `cacheControl` (default as in
   * `putObject`). One request: at most 5 GiB. Throws `ObjectNotFoundError` when the source
   * doesn't exist.
   */
  abstract copyObject(input: {
    from: ObjectLocation;
    to: ObjectLocation;
    contentType: string;
    cacheControl?: string;
  }): Promise<void>;

  /**
   * A short-lived presigned GET for the service's own tools (ffprobe reads only the bytes it
   * needs, with range requests). Signed for `STORAGE_ENDPOINT`. Never handed to clients.
   */
  abstract presignGet(
    input: ObjectLocation & { expiresInSeconds: number },
  ): Promise<{ url: string; expiresAt: Date }>;

  /** Same as `putObject`, streaming from a local file. */
  abstract putFile(
    input: ObjectLocation & {
      filePath: string;
      contentType: string;
      cacheControl?: string;
    },
  ): Promise<void>;

  /** Idempotent: deleting a missing object succeeds. */
  abstract deleteObject(location: ObjectLocation): Promise<void>;

  /**
   * Deletes every object under `prefix`, in batches. The prefix must end in `/`, so
   * `outputs/ast_1/` can never match `outputs/ast_10/`. Returns how many were deleted.
   */
  abstract deletePrefix(input: {
    bucket: BucketRole;
    prefix: string;
  }): Promise<number>;

  /**
   * The "folders" directly under `prefix` (a delimiter listing on `/`): each common prefix,
   * ending in `/`, page by page. Lists one level, never the objects inside.
   */
  abstract listFolders(input: {
    bucket: BucketRole;
    prefix: string;
  }): AsyncIterable<string>;

  /** Every object under `prefix`, page by page. */
  abstract list(input: {
    bucket: BucketRole;
    prefix: string;
  }): AsyncIterable<ListedObject>;

  /** Resolves when every configured bucket is reachable with the configured credentials. */
  abstract checkHealth(): Promise<void>;
}
