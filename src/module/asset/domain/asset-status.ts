/** Asset lifecycle (README §6). The only source of truth for which status changes are allowed. */
export const ASSET_STATUSES = [
  'pending_upload',
  'uploaded',
  'queued',
  'processing',
  'ready',
  'failed',
  'expired',
  'deleting',
  'deleted',
] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

export const ASSET_TYPES = ['video', 'document', 'image', 'file'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

/**
 * Any status but `deleting` and `deleted` can be deleted, processing included: running jobs
 * are cancelled first (ADR 024). Nothing leaves `deleting` but `deleted`, and `deleted` is
 * final (a tombstone).
 */
const TRANSITIONS: Readonly<Record<AssetStatus, readonly AssetStatus[]>> = {
  pending_upload: ['uploaded', 'expired', 'deleting'],
  uploaded: ['queued', 'deleting'],
  queued: ['processing', 'deleting'],
  processing: ['ready', 'failed', 'deleting'],
  ready: ['deleting'],
  failed: ['queued', 'deleting'], // queued = admin retry
  expired: ['deleting'],
  deleting: ['deleted'],
  deleted: [],
};

export function canTransition(from: AssetStatus, to: AssetStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function allowedTransitions(from: AssetStatus): readonly AssetStatus[] {
  return TRANSITIONS[from];
}

/**
 * The events sent to Main (README §7.2, ADR 022). Nothing else is ever published:
 * `asset.processing.progress` is gone (Main polls `GET /assets/{id}` for progress).
 */
export const PUBLISHED_EVENT_TYPES = [
  'asset.uploaded',
  'asset.processing.started',
  'asset.processing.completed',
  'asset.processing.failed',
  'asset.expired',
  'asset.deleted',
] as const;
export type PublishedEventType = (typeof PUBLISHED_EVENT_TYPES)[number];

/**
 * The event a status change writes to the outbox. `queued` and `deleting` are internal
 * steps: they write none (the asset's version still moves on, so Main may see gaps).
 */
export const STATUS_EVENT_TYPES: Readonly<
  Partial<Record<AssetStatus, PublishedEventType>>
> = {
  uploaded: 'asset.uploaded',
  processing: 'asset.processing.started',
  ready: 'asset.processing.completed',
  failed: 'asset.processing.failed',
  expired: 'asset.expired',
  deleted: 'asset.deleted',
};

/** Being deleted or gone: no attach, no processing, no delivery. */
export function isDeletedOrDeleting(status: AssetStatus): boolean {
  return status === 'deleting' || status === 'deleted';
}

/** Delivery (playback/download) is only allowed in this status. */
export function isDeliverable(status: AssetStatus): boolean {
  return status === 'ready';
}
