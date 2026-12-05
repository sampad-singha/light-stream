/**
 * Port: the edge's deny list (ADR 023 §10). A blocked asset gets 403 at the edge, whatever
 * its tokens, until the entry expires (at least the longest token lifetime). Written by the
 * admin block endpoint and, from Task 13, when an asset is deleted.
 */
export abstract class EdgeDenyList {
  /** For logs. */
  abstract readonly name: string;
  /** `false` for the no-op adapter: nothing reaches the edge. */
  abstract readonly enabled: boolean;

  abstract block(input: {
    assetId: string;
    /** How long the entry lives. */
    ttlMs: number;
    /** Kept with the entry, for whoever looks at it. */
    reason?: string;
    blockedBy: string;
    at: Date;
  }): Promise<void>;
}
