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

const TRANSITIONS: Readonly<Record<AssetStatus, readonly AssetStatus[]>> = {
  pending_upload: ['uploaded', 'expired'],
  uploaded: ['queued'],
  queued: ['processing'],
  processing: ['ready', 'failed'],
  ready: ['deleting'],
  failed: ['queued', 'deleting'], // queued = admin retry
  expired: [],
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
 * The outbox event type written for each status reached. Names match the webhook contract
 * (README §7.2) where one exists; `asset.queued` and `asset.deleting` are internal so every
 * transition has an event. Which ones are published to Main is decided in Task 11.
 */
export const STATUS_EVENT_TYPES: Readonly<
  Record<Exclude<AssetStatus, 'pending_upload'>, string>
> = {
  uploaded: 'asset.uploaded',
  queued: 'asset.queued',
  processing: 'asset.processing.started',
  ready: 'asset.processing.completed',
  failed: 'asset.processing.failed',
  expired: 'asset.expired',
  deleting: 'asset.deleting',
  deleted: 'asset.deleted',
};

/** Delivery (playback/download) is only allowed in this status. */
export function isDeliverable(status: AssetStatus): boolean {
  return status === 'ready';
}
