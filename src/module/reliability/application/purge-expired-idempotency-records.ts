import { Injectable } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { ExpiredIdempotencyRecords } from './ports/expired-idempotency-records.js';

const DEFAULT_BATCH = 1000;

/**
 * Retention for `Idempotency-Key` records (`IDEMPOTENCY_RETENTION_HOURS`, default 24 h).
 * Expired records are already ignored by every store operation; this only reclaims space.
 * Safe to run at any time, on any number of instances.
 *
 * TODO(Task 14): schedule it on the `maintenance` queue behind the single-runner lock.
 */
@Injectable()
export class PurgeExpiredIdempotencyRecords {
  constructor(
    private readonly records: ExpiredIdempotencyRecords,
    private readonly clock: Clock,
  ) {}

  /** Deletes expired records in batches until none are left; returns the total. */
  async execute(batchSize = DEFAULT_BATCH): Promise<number> {
    const now = this.clock.now();
    let total = 0;
    for (;;) {
      const deleted = await this.records.deleteExpired(now, batchSize);
      total += deleted;
      if (deleted < batchSize) return total;
    }
  }
}
