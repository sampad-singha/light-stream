import type { JobToEnqueue } from '../../../../common/jobs/job-queue.port.js';

/**
 * The asset lifecycle's job on the `maintenance` queue (ADR 024). Scheduled maintenance (GC,
 * sweeps, purges) runs from the scheduler, not the queue (ADR 025).
 */
export const LIFECYCLE_JOB_TYPES = {
  deleteAsset: 'asset.delete',
} as const;

/** One delete job per asset: enqueueing it again while the queue holds it does nothing. */
export function deleteAssetJob(assetId: string): JobToEnqueue {
  return {
    queue: 'maintenance',
    id: `delete-${assetId}`,
    type: LIFECYCLE_JOB_TYPES.deleteAsset,
    payload: { assetId },
  };
}

export function assetIdOf(payload: Readonly<Record<string, unknown>>): string {
  const assetId = payload.assetId;
  if (typeof assetId !== 'string') {
    throw new Error('A delete job needs payload.assetId');
  }
  return assetId;
}
