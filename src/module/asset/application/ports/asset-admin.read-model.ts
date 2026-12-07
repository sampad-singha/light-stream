import type { AssetStatus, AssetType } from '../../domain/asset-status.js';
import type {
  ProcessingJobStatus,
  ProcessingPipeline,
} from '../../domain/processing-job.js';

/** One asset in an admin list (ADR 026 §6). */
export interface AssetSummary {
  readonly id: string;
  readonly type: AssetType;
  readonly status: AssetStatus;
  readonly version: number;
  readonly errorCode: string | null;
  readonly referenceCount: number;
  readonly statusChangedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AssetListFilter {
  readonly status?: AssetStatus;
  readonly type?: AssetType;
  readonly errorCode?: string;
  /** Keyset cursor: assets with an id below this one (newest first). */
  readonly beforeId?: string;
  readonly limit: number;
}

export interface JobStepRecord {
  readonly step: string;
  /** Absent for steps completed before Task 15. */
  readonly startedAt: Date | null;
  readonly completedAt: Date;
}

export interface JobTaskRecord {
  readonly id: string;
  readonly kind: 'rendition' | 'audio';
  readonly name: string;
  readonly status: ProcessingJobStatus;
  readonly attempts: number;
  readonly progress: number;
  readonly errorCode: string | null;
  readonly waitingForDiskSince: Date | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface JobRecord {
  readonly id: string;
  readonly pipeline: ProcessingPipeline;
  readonly status: ProcessingJobStatus;
  readonly attempts: number;
  readonly progress: number;
  readonly errorCode: string | null;
  readonly recoveryCount: number;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly updatedAt: Date;
  readonly steps: readonly JobStepRecord[];
  readonly tasks: readonly JobTaskRecord[];
}

export interface ReferenceRecord {
  readonly refType: string;
  readonly refId: string;
  readonly createdAt: Date;
}

export interface EventRecord {
  readonly id: string;
  readonly eventType: string;
  readonly assetVersion: number;
  readonly status: 'pending' | 'sent' | 'dead';
  readonly attempts: number;
  readonly occurredAt: Date;
  readonly nextAttemptAt: Date;
  readonly sentAt: Date | null;
  readonly deadAt: Date | null;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
}

/** Everything recorded about one asset, for support (ADR 026 §6). */
export interface AssetHistory {
  readonly asset: AssetSummary & {
    readonly detectedContentType: string | null;
    readonly profileVersion: number | null;
    readonly lastDetachedAt: Date | null;
  };
  /** Newest first, one page. */
  readonly jobs: readonly JobRecord[];
  /** The first `REFERENCES_SHOWN`, oldest first; `asset.referenceCount` has them all. */
  readonly references: readonly ReferenceRecord[];
  /** The newest `EVENTS_SHOWN`; `eventCount` has them all. */
  readonly events: readonly EventRecord[];
  readonly eventCount: number;
}

export const REFERENCES_SHOWN = 100;
export const EVENTS_SHOWN = 100;

/** Port: read-only queries for the admin views. Never a storage key or URL. */
export abstract class AssetAdminReadModel {
  abstract list(filter: AssetListFilter): Promise<AssetSummary[]>;

  /** `null`: no such asset (or its tombstone was purged). */
  abstract history(
    assetId: string,
    jobs: { limit: number; beforeId?: string },
  ): Promise<AssetHistory | null>;
}
