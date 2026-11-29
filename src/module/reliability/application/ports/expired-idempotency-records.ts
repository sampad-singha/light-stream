/** Port: removes idempotency records (locks or responses) that expired before `now`. */
export abstract class ExpiredIdempotencyRecords {
  /** Deletes at most `limit` expired records and returns how many it deleted. */
  abstract deleteExpired(now: Date, limit: number): Promise<number>;
}
