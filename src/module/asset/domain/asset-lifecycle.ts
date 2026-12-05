import type { AssetStatus } from './asset-status.js';

/**
 * Garbage collection (ADR 024): an unattached `ready` or `failed` asset whose status and last
 * detach are both older than the GC age, or an unattached `expired` asset (at once). The
 * repository's candidate query applies the same rule; this re-checks it under the row lock.
 */
export function isCollectable(input: {
  status: AssetStatus;
  statusChangedAt: Date;
  lastDetachedAt: Date | null;
  referenceCount: number;
  settledBefore: Date;
}): boolean {
  if (input.referenceCount > 0) return false;
  if (input.status === 'expired') return true;
  if (input.status !== 'ready' && input.status !== 'failed') return false;
  const settled = Math.max(
    input.statusChangedAt.getTime(),
    input.lastDetachedAt?.getTime() ?? 0,
  );
  return settled < input.settledBefore.getTime();
}
