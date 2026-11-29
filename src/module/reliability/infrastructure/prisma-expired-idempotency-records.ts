import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../lib/database/prisma.service.js';
import { ExpiredIdempotencyRecords } from '../application/ports/expired-idempotency-records.js';

@Injectable()
export class PrismaExpiredIdempotencyRecords extends ExpiredIdempotencyRecords {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async deleteExpired(now: Date, limit: number): Promise<number> {
    // Batched, so a large backlog never becomes one long-locking statement.
    return this.prisma.$executeRaw`
      DELETE FROM idempotency_records
      WHERE key_hash IN (
        SELECT key_hash FROM idempotency_records
        WHERE expires_at <= ${now}
        LIMIT ${limit}
      )`;
  }
}
