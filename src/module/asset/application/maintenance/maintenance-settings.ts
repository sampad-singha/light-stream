/** Settings of the asset reconcilers and sweeps (ADR 025), from `LOST_*`, `MISSED_UPLOAD_*`, `ORPHAN_*` config. */
export abstract class AssetMaintenanceSettings {
  abstract readonly lostWork: {
    /** A `queued` asset with no live queue job for this long is recovered. */
    readonly queuedAfterMs: number;
    /** A `processing` asset with no progress (and no live queue job) for this long. */
    readonly processingAfterMs: number;
    /** The same for videos, whose single steps run longer. */
    readonly videoProcessingAfterMs: number;
    /** A `deleting` asset with no live delete job for this long. */
    readonly deletingAfterMs: number;
    /** Recoveries per asset before it fails with PROCESSING_LOST. */
    readonly maxRecoveries: number;
    /** Assets looked at per status per run. */
    readonly maxPerRun: number;
  };
  abstract readonly missedUploads: {
    /** A single-PUT session is looked at only once it is this old (Main's complete goes first). */
    readonly minAgeMs: number;
    readonly maxPerRun: number;
  };
  abstract readonly orphans: {
    /** An orphan folder is deleted once its newest object is this old. */
    readonly graceMs: number;
    readonly dryRun: boolean;
    /** Folders deleted (or, in a dry run, reported) per run. */
    readonly maxPerRun: number;
  };
  /** Rows per DELETE in the purges. */
  abstract readonly purgeBatchSize: number;
}
