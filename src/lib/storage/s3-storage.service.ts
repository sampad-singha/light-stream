import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Clock } from '../../common/clock/clock.js';
import {
  InvalidStorageRequestError,
  MultipartUploadNotFoundError,
  ObjectNotFoundError,
} from '../../common/storage/storage.errors.js';
import {
  IMMUTABLE_CACHE_CONTROL,
  MAX_MULTIPART_PARTS,
  MAX_PRESIGN_SECONDS,
  PRIVATE_CACHE_CONTROL,
  StoragePort,
  type BucketRole,
  type ListedObject,
  type ObjectBody,
  type ObjectHead,
  type ObjectLocation,
  type PresignedPart,
  type PresignedRequest,
  type UploadedPart,
} from '../../common/storage/storage.port.js';
import type { Env } from '../../config/env.schema.js';

/** S3 DeleteObjects accepts at most 1000 keys per request. */
const DELETE_BATCH = 1000;
/** Streams larger than this go up as multipart; 8 MiB parts, 4 in flight. */
const UPLOAD_PART_SIZE = 8 * 1024 * 1024;
const UPLOAD_QUEUE_SIZE = 4;

/**
 * `StoragePort` over any S3-compatible API. R2, S3 and MinIO differ only in configuration:
 * endpoint, region, credentials and path-style addressing.
 */
@Injectable()
export class S3StorageService extends StoragePort implements OnModuleDestroy {
  private readonly client: S3Client;
  /** Signs browser-facing URLs; a separate client only when the public host differs. */
  private readonly presigner: S3Client;
  private readonly buckets: Readonly<Record<BucketRole, string>>;

  constructor(
    config: ConfigService<Env, true>,
    private readonly clock: Clock,
  ) {
    super();
    const endpoint = config.get('STORAGE_ENDPOINT', { infer: true });
    const presignEndpoint = config.get('STORAGE_PRESIGN_ENDPOINT', {
      infer: true,
    });
    const base = {
      region: config.get('STORAGE_REGION', { infer: true }),
      forcePathStyle: config.get('STORAGE_FORCE_PATH_STYLE', { infer: true }),
      credentials: {
        accessKeyId: config.get('STORAGE_ACCESS_KEY_ID', { infer: true }),
        secretAccessKey: config.get('STORAGE_SECRET_ACCESS_KEY', {
          infer: true,
        }),
      },
      // By default the SDK adds a CRC32 checksum to every upload, and for presigned URLs it puts
      // `x-amz-checksum-crc32` (computed over an empty body) into the query string. A provider
      // that enforces it rejects the browser's real upload; MinIO ignores it, so the contract
      // tests only assert the parameter is absent. Send checksums only where an API requires one.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.client = new S3Client({ ...base, endpoint });
    this.presigner =
      presignEndpoint && presignEndpoint !== endpoint
        ? new S3Client({ ...base, endpoint: presignEndpoint })
        : this.client;
    this.buckets = {
      originals: config.get('STORAGE_ORIGINALS_BUCKET', { infer: true }),
      outputs: config.get('STORAGE_OUTPUTS_BUCKET', { infer: true }),
    };
  }

  // ── Presigned uploads ──────────────────────────────────────────────────────

  async presignPut(
    input: ObjectLocation & {
      contentType: string;
      contentLength: number;
      expiresInSeconds: number;
    },
  ): Promise<PresignedRequest> {
    assertTtl(input.expiresInSeconds);
    if (!Number.isSafeInteger(input.contentLength) || input.contentLength < 0) {
      throw new InvalidStorageRequestError(
        `Invalid content length: ${input.contentLength}`,
      );
    }
    const command = new PutObjectCommand({
      Bucket: this.bucket(input.bucket),
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.contentLength,
    });
    const signingDate = this.clock.now();
    const url = await getSignedUrl(this.presigner, command, {
      expiresIn: input.expiresInSeconds,
      signingDate,
      // The S3 presigner leaves Content-Type unsigned by default. Sign it and the length, so
      // storage refuses a body of another type or size.
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return {
      method: 'PUT',
      url,
      headers: { 'Content-Type': input.contentType },
      expiresAt: addSeconds(signingDate, input.expiresInSeconds),
    };
  }

  async createMultipartUpload(
    input: ObjectLocation & { contentType: string },
  ): Promise<{ uploadId: string }> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket(input.bucket),
        Key: input.key,
        ContentType: input.contentType,
        CacheControl: defaultCacheControl(input.bucket),
      }),
    );
    if (!out.UploadId)
      throw new Error(`Storage returned no UploadId for ${input.key}`);
    return { uploadId: out.UploadId };
  }

  async presignUploadParts(
    input: ObjectLocation & {
      uploadId: string;
      partNumbers: readonly number[];
      expiresInSeconds: number;
    },
  ): Promise<PresignedPart[]> {
    assertTtl(input.expiresInSeconds);
    for (const n of input.partNumbers) {
      if (!Number.isInteger(n) || n < 1 || n > MAX_MULTIPART_PARTS) {
        throw new InvalidStorageRequestError(`Invalid part number: ${n}`);
      }
    }
    const signingDate = this.clock.now();
    const at = addSeconds(signingDate, input.expiresInSeconds);
    return Promise.all(
      input.partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await getSignedUrl(
          this.presigner,
          new UploadPartCommand({
            Bucket: this.bucket(input.bucket),
            Key: input.key,
            UploadId: input.uploadId,
            PartNumber: partNumber,
          }),
          { expiresIn: input.expiresInSeconds, signingDate },
        ),
        expiresAt: at,
      })),
    );
  }

  async listUploadedParts(
    input: ObjectLocation & { uploadId: string },
  ): Promise<UploadedPart[]> {
    const parts: UploadedPart[] = [];
    let marker: string | undefined;
    try {
      do {
        const page = await this.client.send(
          new ListPartsCommand({
            Bucket: this.bucket(input.bucket),
            Key: input.key,
            UploadId: input.uploadId,
            PartNumberMarker: marker,
          }),
        );
        for (const p of page.Parts ?? []) {
          if (p.PartNumber === undefined || !p.ETag) continue;
          parts.push({
            partNumber: p.PartNumber,
            etag: unquote(p.ETag),
            sizeBytes: p.Size ?? 0,
          });
        }
        marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
      } while (marker);
    } catch (error) {
      throw this.mapUploadError(error, input);
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(
    input: ObjectLocation & {
      uploadId: string;
      parts: readonly Pick<UploadedPart, 'partNumber' | 'etag'>[];
    },
  ): Promise<void> {
    if (input.parts.length === 0) {
      throw new InvalidStorageRequestError(
        'A multipart upload needs at least one part',
      );
    }
    const parts = [...input.parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => ({ PartNumber: p.partNumber, ETag: `"${unquote(p.etag)}"` }));
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket(input.bucket),
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
    } catch (error) {
      throw this.mapUploadError(error, input);
    }
  }

  async abortMultipartUpload(
    input: ObjectLocation & { uploadId: string },
  ): Promise<void> {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket(input.bucket),
          Key: input.key,
          UploadId: input.uploadId,
        }),
      );
    } catch (error) {
      if (s3Code(error) !== 'NoSuchUpload') throw error;
    }
  }

  async abortAllMultipartUploads(location: ObjectLocation): Promise<number> {
    const bucket = this.bucket(location.bucket);
    const uploadIds: string[] = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    do {
      // Prefix = the key itself (MinIO only lists uploads for an exact object name); keys
      // that merely start with it are filtered out below.
      const page = await this.client.send(
        new ListMultipartUploadsCommand({
          Bucket: bucket,
          Prefix: location.key,
          KeyMarker: keyMarker,
          UploadIdMarker: uploadIdMarker,
        }),
      );
      for (const upload of page.Uploads ?? []) {
        if (upload.Key === location.key && upload.UploadId) {
          uploadIds.push(upload.UploadId);
        }
      }
      const more = page.IsTruncated === true;
      keyMarker = more ? page.NextKeyMarker : undefined;
      uploadIdMarker = more ? page.NextUploadIdMarker : undefined;
    } while (keyMarker || uploadIdMarker);

    for (const uploadId of uploadIds) {
      await this.abortMultipartUpload({ ...location, uploadId });
    }
    return uploadIds.length;
  }

  // ── Objects ────────────────────────────────────────────────────────────────

  async headObject(location: ObjectLocation): Promise<ObjectHead | null> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket(location.bucket),
          Key: location.key,
        }),
      );
      return {
        sizeBytes: out.ContentLength ?? 0,
        contentType: out.ContentType ?? null,
        etag: out.ETag ? unquote(out.ETag) : null,
        lastModified: out.LastModified ?? null,
        cacheControl: out.CacheControl ?? null,
      };
    } catch (error) {
      // HEAD responses have no body, so a missing object is only visible as a 404.
      if (s3Status(error) === 404) return null;
      throw error;
    }
  }

  async getObjectStream(
    location: ObjectLocation & { range?: { start: number; end?: number } },
  ): Promise<Readable> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket(location.bucket),
          Key: location.key,
          Range: location.range ? toRangeHeader(location.range) : undefined,
        }),
      );
      if (!(out.Body instanceof Readable)) {
        throw new Error(
          `Storage returned no readable body for ${location.key}`,
        );
      }
      return out.Body;
    } catch (error) {
      if (s3Code(error) === 'NoSuchKey') {
        throw new ObjectNotFoundError(location.bucket, location.key);
      }
      throw error;
    }
  }

  async putObject(
    input: ObjectLocation & {
      body: ObjectBody;
      contentType: string;
      cacheControl?: string;
    },
  ): Promise<void> {
    // lib-storage sends small bodies as one PutObject and streams large or unknown-length
    // bodies as multipart, aborting the upload if any part fails.
    await new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket(input.bucket),
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        CacheControl: input.cacheControl ?? defaultCacheControl(input.bucket),
      },
      partSize: UPLOAD_PART_SIZE,
      queueSize: UPLOAD_QUEUE_SIZE,
      leavePartsOnError: false,
    }).done();
  }

  async copyObject(input: {
    from: ObjectLocation;
    to: ObjectLocation;
    contentType: string;
    cacheControl?: string;
  }): Promise<void> {
    try {
      await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket(input.to.bucket),
          Key: input.to.key,
          // "bucket/key", with the key URL-encoded per segment (keys keep their slashes).
          CopySource: `${this.bucket(input.from.bucket)}/${input.from.key
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`,
          // Replace, not copy, the metadata: the copy gets its own type and caching.
          MetadataDirective: 'REPLACE',
          ContentType: input.contentType,
          CacheControl:
            input.cacheControl ?? defaultCacheControl(input.to.bucket),
        }),
      );
    } catch (error) {
      if (s3Code(error) === 'NoSuchKey' || s3Status(error) === 404) {
        throw new ObjectNotFoundError(input.from.bucket, input.from.key);
      }
      throw error;
    }
  }

  async presignGet(
    input: ObjectLocation & { expiresInSeconds: number },
  ): Promise<{ url: string; expiresAt: Date }> {
    assertTtl(input.expiresInSeconds);
    const signingDate = this.clock.now();
    // The service's own client and endpoint: these URLs are for the worker's tools only.
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket(input.bucket),
        Key: input.key,
      }),
      { expiresIn: input.expiresInSeconds, signingDate },
    );
    return { url, expiresAt: addSeconds(signingDate, input.expiresInSeconds) };
  }

  async putFile(
    input: ObjectLocation & {
      filePath: string;
      contentType: string;
      cacheControl?: string;
    },
  ): Promise<void> {
    await this.putObject({ ...input, body: createReadStream(input.filePath) });
  }

  async deleteObject(location: ObjectLocation): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket(location.bucket),
        Key: location.key,
      }),
    );
  }

  async deletePrefix(input: {
    bucket: BucketRole;
    prefix: string;
  }): Promise<number> {
    assertPrefix(input.prefix);
    const bucket = this.bucket(input.bucket);
    let deleted = 0;
    let batch: string[] = [];

    const flush = async () => {
      if (batch.length === 0) return;
      const out = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      if (out.Errors?.length) {
        const first = out.Errors[0];
        throw new Error(
          `Failed to delete ${out.Errors.length} object(s) under ${input.prefix}: ${first?.Key} ${first?.Code}`,
        );
      }
      deleted += batch.length;
      batch = [];
    };

    for await (const object of this.list(input)) {
      batch.push(object.key);
      if (batch.length === DELETE_BATCH) await flush();
    }
    await flush();
    return deleted;
  }

  async *list(input: {
    bucket: BucketRole;
    prefix: string;
  }): AsyncIterable<ListedObject> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket(input.bucket),
          Prefix: input.prefix,
          ContinuationToken: token,
        }),
      );
      for (const o of page.Contents ?? []) {
        if (!o.Key) continue;
        yield {
          key: o.Key,
          sizeBytes: o.Size ?? 0,
          etag: o.ETag ? unquote(o.ETag) : null,
          lastModified: o.LastModified ?? null,
        };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async *listFolders(input: {
    bucket: BucketRole;
    prefix: string;
  }): AsyncIterable<string> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket(input.bucket),
          Prefix: input.prefix,
          Delimiter: '/',
          ContinuationToken: token,
        }),
      );
      for (const p of page.CommonPrefixes ?? []) {
        if (p.Prefix) yield p.Prefix;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async checkHealth(): Promise<void> {
    const names = new Set(Object.values(this.buckets));
    await Promise.all(
      [...names].map((Bucket) =>
        this.client.send(new HeadBucketCommand({ Bucket })),
      ),
    );
  }

  onModuleDestroy(): void {
    this.client.destroy();
    if (this.presigner !== this.client) this.presigner.destroy();
  }

  private bucket(role: BucketRole): string {
    return this.buckets[role];
  }

  private mapUploadError(
    error: unknown,
    input: ObjectLocation & { uploadId: string },
  ): unknown {
    return s3Code(error) === 'NoSuchUpload'
      ? new MultipartUploadNotFoundError(
          input.bucket,
          input.key,
          input.uploadId,
        )
      : error;
  }
}

function defaultCacheControl(bucket: BucketRole): string {
  return bucket === 'outputs' ? IMMUTABLE_CACHE_CONTROL : PRIVATE_CACHE_CONTROL;
}

function assertTtl(seconds: number): void {
  if (
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > MAX_PRESIGN_SECONDS
  ) {
    throw new InvalidStorageRequestError(
      `Presign lifetime must be 1–${MAX_PRESIGN_SECONDS} seconds, got ${seconds}`,
    );
  }
}

function assertPrefix(prefix: string): void {
  if (!prefix.endsWith('/') || prefix === '/' || prefix.startsWith('/')) {
    throw new InvalidStorageRequestError(
      `A delete prefix must be non-empty, relative and end in "/": "${prefix}"`,
    );
  }
}

function toRangeHeader(range: { start: number; end?: number }): string {
  const { start, end } = range;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    (end !== undefined && (!Number.isSafeInteger(end) || end < start))
  ) {
    throw new InvalidStorageRequestError(
      `Invalid byte range: ${start}-${end ?? ''}`,
    );
  }
  return `bytes=${start}-${end ?? ''}`;
}

function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000);
}

function unquote(etag: string): string {
  return etag.replace(/^"+|"+$/g, '');
}

interface S3ErrorShape {
  name?: string;
  Code?: string;
  $metadata?: { httpStatusCode?: number };
}

function s3Code(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as S3ErrorShape;
  return e.Code ?? e.name;
}

function s3Status(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return (error as S3ErrorShape).$metadata?.httpStatusCode;
}
