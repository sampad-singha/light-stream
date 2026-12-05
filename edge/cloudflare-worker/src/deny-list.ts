/**
 * The deny list (ADR 023 §10): assets Streaming has blocked, as Workers KV keys
 * `asset:{assetId}` that expire on their own. Each Worker instance remembers an answer for
 * `DENY_LIST_CACHE_SECONDS` (≈60 s), so a block reaches every edge within about a minute.
 */
export const denyListKey = (assetId: string) => `asset:${assetId}`;

const MAX_ENTRIES = 10_000;

export class DenyList {
  private readonly memo = new Map<
    string,
    { blocked: boolean; until: number }
  >();

  constructor(
    private readonly kv: KVNamespace,
    private readonly cacheSeconds: number,
  ) {}

  /**
   * Whether the asset is blocked. If KV can't be read, the answer is "not blocked": a KV
   * outage must not stop all playback, and blocks are rare (logged).
   */
  async isBlocked(assetId: string, nowMs: number): Promise<boolean> {
    const known = this.memo.get(assetId);
    if (known && known.until > nowMs) return known.blocked;

    let blocked: boolean;
    try {
      const value = await this.kv.get(
        denyListKey(assetId),
        this.cacheSeconds >= 60 ? { cacheTtl: this.cacheSeconds } : {},
      );
      blocked = value !== null;
    } catch (error) {
      console.error(`Deny list unavailable; serving ${assetId}:`, error);
      return false;
    }
    if (this.cacheSeconds > 0) {
      if (this.memo.size >= MAX_ENTRIES) this.memo.clear();
      this.memo.set(assetId, {
        blocked,
        until: nowMs + this.cacheSeconds * 1000,
      });
    }
    return blocked;
  }
}
