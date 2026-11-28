import type { IdempotencyRecord } from '../../domain/idempotency-record.js';

export type ClaimResult =
  { claimed: true } | { claimed: false; existing: IdempotencyRecord };

/** Storage for `Idempotency-Key` results. Used by the idempotency middleware (Task 4). */
export abstract class IdempotencyRepository {
  /**
   * Atomically creates an `in_progress` record for the key, or returns the existing one.
   * Exactly one of concurrent claims for the same key wins.
   */
  abstract claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    at: Date;
    expiresAt: Date;
  }): Promise<ClaimResult>;
  abstract complete(
    scope: string,
    key: string,
    response: { status: number; body: unknown },
  ): Promise<void>;
  abstract find(scope: string, key: string): Promise<IdempotencyRecord | null>;
}
