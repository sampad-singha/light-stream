export type IdempotencyState = 'in_progress' | 'completed';

/** A stored result for one `Idempotency-Key`, so a repeated request returns the same response. */
export interface IdempotencyRecord {
  scope: string;
  key: string;
  /** Hash of the request; the same key with a different body is a client error. */
  requestHash: string;
  state: IdempotencyState;
  responseStatus: number | null;
  responseBody: unknown;
  createdAt: Date;
  expiresAt: Date;
}
