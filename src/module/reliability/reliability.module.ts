import { Module } from '@nestjs/common';
import { InboxRepository } from './application/ports/inbox.repository.js';
import { ExpiredIdempotencyRecords } from './application/ports/expired-idempotency-records.js';
import { PurgeExpiredIdempotencyRecords } from './application/purge-expired-idempotency-records.js';
import { PrismaExpiredIdempotencyRecords } from './infrastructure/prisma-expired-idempotency-records.js';
import { PrismaInboxRepository } from './infrastructure/prisma-inbox.repository.js';

/**
 * Inbox dedupe and idempotency-record retention, for both runtimes. The outbox is written by
 * the asset repository; request idempotency itself is `HttpIdempotencyModule` (api only).
 */
@Module({
  providers: [
    { provide: InboxRepository, useClass: PrismaInboxRepository },
    {
      provide: ExpiredIdempotencyRecords,
      useClass: PrismaExpiredIdempotencyRecords,
    },
    PurgeExpiredIdempotencyRecords,
  ],
  exports: [InboxRepository, PurgeExpiredIdempotencyRecords],
})
export class ReliabilityModule {}
