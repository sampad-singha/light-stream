import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  IdempotencyStorage,
  type IdempotencyAcquireResult,
  type IdempotencyStore,
  type IdempotencyStoredPayload,
} from '@nestjs/idempotency';
import { Clock } from '../../../common/clock/clock.js';
import { PrismaService } from '../../../lib/database/prisma.service.js';

/** Bounded retries when a record vanishes between the failed insert and the read. */
const ACQUIRE_ATTEMPTS = 5;

/**
 * The primary key for a package key. Keys may be any length and any Unicode (lone surrogates
 * included), so they are hashed over their UTF-16 code units: fixed size, and two different
 * strings never collide in practice. (UTF-8 would map lone surrogates to the same U+FFFD.)
 */
export function idempotencyKeyHash(key: string): string {
  return createHash('sha256').update(Buffer.from(key, 'utf16le')).digest('hex');
}

/**
 * `@nestjs/idempotency`'s store on our PostgreSQL `idempotency_records` table.
 *
 * - `acquire()` is one `INSERT … ON CONFLICT DO UPDATE … WHERE expires_at <= now`: of any
 *   number of concurrent callers for a free or expired key, exactly one gets a row back.
 * - `complete()`, `release()` and `extend()` are single compare-and-set statements on
 *   `owner` and a live `expires_at`, so a stale attempt can't touch a newer owner's record.
 * - Responses are stored as JSON text: `jsonb` rejects `\u0000`, which a payload may contain.
 * - Time comes from the `Clock` port (not the database's `now()`), so tests control expiry.
 * - Deliberately uses the plain client, never a surrounding transaction: a lock must commit
 *   on its own so concurrent requests see it.
 */
@Injectable()
export class PrismaIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    storage: IdempotencyStorage,
  ) {
    storage.registerSource(this);
  }

  async acquire(
    key: string,
    owner: string,
    fingerprint: string,
    lockTtl: number,
  ): Promise<IdempotencyAcquireResult> {
    const keyHash = idempotencyKeyHash(key);
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt++) {
      const now = this.clock.now();
      const lockExpiry = new Date(now.getTime() + lockTtl);
      const taken = await this.prisma.$queryRaw<{ key_hash: string }[]>`
        INSERT INTO idempotency_records (key_hash, owner, fingerprint, response, expires_at, created_at)
        VALUES (${keyHash}, ${owner}, ${fingerprint}, NULL, ${lockExpiry}, ${now})
        ON CONFLICT (key_hash) DO UPDATE
          SET owner = EXCLUDED.owner,
              fingerprint = EXCLUDED.fingerprint,
              response = NULL,
              expires_at = EXCLUDED.expires_at,
              created_at = EXCLUDED.created_at
          WHERE idempotency_records.expires_at <= ${now}
        RETURNING key_hash`;
      if (taken.length === 1) return { state: 'acquired' };

      const existing = await this.prisma.idempotencyRecord.findFirst({
        where: { keyHash, expiresAt: { gt: now } },
        select: { fingerprint: true, response: true },
      });
      // Gone (released or expired) since the insert: try to take it again.
      if (!existing) continue;
      return existing.response === null
        ? { state: 'in-flight', fingerprint: existing.fingerprint }
        : {
            state: 'completed',
            fingerprint: existing.fingerprint,
            response: JSON.parse(existing.response) as IdempotencyStoredPayload,
          };
    }
    throw new Error(
      `Could not acquire idempotency key after ${ACQUIRE_ATTEMPTS} attempts`,
    );
  }

  async complete(
    key: string,
    owner: string,
    response: IdempotencyStoredPayload,
    ttl: number,
  ): Promise<boolean> {
    const now = this.clock.now();
    const { count } = await this.prisma.idempotencyRecord.updateMany({
      where: {
        keyHash: idempotencyKeyHash(key),
        owner,
        expiresAt: { gt: now },
      },
      data: {
        owner: null,
        response: JSON.stringify(response),
        expiresAt: new Date(now.getTime() + ttl),
      },
    });
    return count === 1;
  }

  async release(key: string, owner: string): Promise<boolean> {
    const { count } = await this.prisma.idempotencyRecord.deleteMany({
      where: {
        keyHash: idempotencyKeyHash(key),
        owner,
        expiresAt: { gt: this.clock.now() },
      },
    });
    return count === 1;
  }

  async extend(key: string, owner: string, lockTtl: number): Promise<boolean> {
    const now = this.clock.now();
    const { count } = await this.prisma.idempotencyRecord.updateMany({
      where: {
        keyHash: idempotencyKeyHash(key),
        owner,
        expiresAt: { gt: now },
      },
      data: { expiresAt: new Date(now.getTime() + lockTtl) },
    });
    return count === 1;
  }
}
