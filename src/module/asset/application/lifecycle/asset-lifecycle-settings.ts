/** References, deletion and GC settings (ADR 024), from `ASSET_*` config. */
export abstract class AssetLifecycleSettings {
  abstract readonly gc: {
    /** How long an asset stays unattached and settled before it is collected. */
    readonly minAgeMs: number;
    /** Log the candidates; delete nothing. */
    readonly dryRun: boolean;
    readonly maxPerRun: number;
  };
  abstract readonly deletion: {
    /** How long the delete job waits for running processing work, then proceeds anyway. */
    readonly waitForJobsMs: number;
    /** How often it checks again meanwhile. */
    readonly recheckMs: number;
    /** How long the edge refuses a deleted asset (EDGE_DENY_LIST_TTL). */
    readonly denyListTtlMs: number;
  };
  /** How long a deleted asset's row stays as a tombstone; purged by Task 14's job. */
  abstract readonly tombstoneRetentionMs: number;
}
