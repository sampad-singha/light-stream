import { isFinalOutcome } from './http-idempotency.module.js';
import { PurgeExpiredIdempotencyRecords } from './application/purge-expired-idempotency-records.js';
import { ExpiredIdempotencyRecords } from './application/ports/expired-idempotency-records.js';
import { FakeClock } from '../../../test/support/fake-clock.js';

describe('isFinalOutcome (what an Idempotency-Key stores and replays)', () => {
  it.each([200, 201, 202, 204, 400, 404, 410, 413, 415, 422])(
    'stores %i',
    (status) => {
      expect(isFinalOutcome(status)).toBe(true);
    },
  );

  it.each([401, 403, 408, 409, 425, 429, 500, 501, 502, 503, 504])(
    'does not store %i, so a retry runs again',
    (status) => {
      expect(isFinalOutcome(status)).toBe(false);
    },
  );
});

describe('PurgeExpiredIdempotencyRecords', () => {
  class FakeRecords extends ExpiredIdempotencyRecords {
    remaining = 2_500;
    calls: { now: Date; limit: number }[] = [];
    async deleteExpired(now: Date, limit: number): Promise<number> {
      this.calls.push({ now, limit });
      const deleted = Math.min(limit, this.remaining);
      this.remaining -= deleted;
      return deleted;
    }
  }

  it('deletes in batches until a batch comes back short, all with one cut-off time', async () => {
    const records = new FakeRecords();
    const clock = new FakeClock();

    const total = await new PurgeExpiredIdempotencyRecords(
      records,
      clock,
    ).execute(1000);

    expect(total).toBe(2_500);
    expect(records.calls.map((c) => c.limit)).toEqual([1000, 1000, 1000]);
    expect(new Set(records.calls.map((c) => c.now.getTime())).size).toBe(1);
  });
});
