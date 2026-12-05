/**
 * The only place where Prisma's generated enum types meet the domain types. Each mapping is
 * an exhaustive record in both directions, so adding a value on one side without the other
 * fails to compile.
 */
import type {
  AssetOutputKind as DbOutputKind,
  AssetStatus as DbAssetStatus,
  AssetType as DbAssetType,
  ProcessingJobStatus as DbJobStatus,
  ProcessingPipeline as DbPipeline,
  ProcessingTaskKind as DbTaskKind,
  UploadMode as DbUploadMode,
  UploadSessionState as DbSessionState,
} from '../../../generated/prisma/enums.js';
import type { AssetOutputKind } from '../domain/asset-output.js';
import type { AssetStatus, AssetType } from '../domain/asset-status.js';
import type {
  ProcessingJobStatus,
  ProcessingPipeline,
} from '../domain/processing-job.js';
import type { ProcessingTaskKind } from '../domain/processing-task.js';
import type {
  UploadMode,
  UploadSessionState,
} from '../domain/upload-session.js';

interface Codec<D extends string, P extends string> {
  toDb(value: D): P;
  fromDb(value: P): D;
}

function codec<D extends string, P extends string>(
  toDb: Record<D, P>,
  fromDb: Record<P, D>,
): Codec<D, P> {
  return { toDb: (v) => toDb[v], fromDb: (v) => fromDb[v] };
}

export const assetStatusCodec = codec<AssetStatus, DbAssetStatus>(
  {
    pending_upload: 'pending_upload',
    uploaded: 'uploaded',
    queued: 'queued',
    processing: 'processing',
    ready: 'ready',
    failed: 'failed',
    expired: 'expired',
    deleting: 'deleting',
    deleted: 'deleted',
  },
  {
    pending_upload: 'pending_upload',
    uploaded: 'uploaded',
    queued: 'queued',
    processing: 'processing',
    ready: 'ready',
    failed: 'failed',
    expired: 'expired',
    deleting: 'deleting',
    deleted: 'deleted',
  },
);

export const assetTypeCodec = codec<AssetType, DbAssetType>(
  { video: 'video', document: 'document', image: 'image', file: 'file' },
  { video: 'video', document: 'document', image: 'image', file: 'file' },
);

export const pipelineCodec = codec<ProcessingPipeline, DbPipeline>(
  { video: 'video', document: 'document', image: 'image', file: 'file' },
  { video: 'video', document: 'document', image: 'image', file: 'file' },
);

export const jobStatusCodec = codec<ProcessingJobStatus, DbJobStatus>(
  {
    queued: 'queued',
    running: 'running',
    succeeded: 'succeeded',
    failed: 'failed',
  },
  {
    queued: 'queued',
    running: 'running',
    succeeded: 'succeeded',
    failed: 'failed',
  },
);

export const uploadModeCodec = codec<UploadMode, DbUploadMode>(
  { single: 'single', multipart: 'multipart' },
  { single: 'single', multipart: 'multipart' },
);

export const sessionStateCodec = codec<UploadSessionState, DbSessionState>(
  {
    open: 'open',
    completed: 'completed',
    expired: 'expired',
    aborted: 'aborted',
  },
  {
    open: 'open',
    completed: 'completed',
    expired: 'expired',
    aborted: 'aborted',
  },
);

export const outputKindCodec = codec<AssetOutputKind, DbOutputKind>(
  {
    hls_master: 'hls_master',
    hls_rendition: 'hls_rendition',
    poster: 'poster',
    thumbnail_sheet: 'thumbnail_sheet',
    thumbnail_vtt: 'thumbnail_vtt',
    audio: 'audio',
    document: 'document',
    file: 'file',
    image_original: 'image_original',
    image_variant: 'image_variant',
  },
  {
    hls_master: 'hls_master',
    hls_rendition: 'hls_rendition',
    poster: 'poster',
    thumbnail_sheet: 'thumbnail_sheet',
    thumbnail_vtt: 'thumbnail_vtt',
    audio: 'audio',
    document: 'document',
    file: 'file',
    image_original: 'image_original',
    image_variant: 'image_variant',
  },
);

export const taskKindCodec = codec<ProcessingTaskKind, DbTaskKind>(
  { rendition: 'rendition', audio: 'audio' },
  { rendition: 'rendition', audio: 'audio' },
);

/** JSON columns hold plain objects; anything else (never written by us) reads as empty. */
export function jsonObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
