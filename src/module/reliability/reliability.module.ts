import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { ExpiredIdempotencyRecords } from './application/ports/expired-idempotency-records.js';
import { ExpiredInboxMessages } from './application/ports/expired-inbox-messages.js';
import { InboxRepository } from './application/ports/inbox.repository.js';
import { PurgeExpiredIdempotencyRecords } from './application/purge-expired-idempotency-records.js';
import {
  InboxRetention,
  PurgeExpiredInboxMessages,
} from './application/purge-expired-inbox-messages.js';
import { PrismaExpiredIdempotencyRecords } from './infrastructure/prisma-expired-idempotency-records.js';
import { PrismaExpiredInboxMessages } from './infrastructure/prisma-expired-inbox-messages.js';
import { PrismaInboxRepository } from './infrastructure/prisma-inbox.repository.js';

/**
 * Inbox dedupe, and retention for inbox messages and idempotency records, for both
 * runtimes. The outbox is written by the asset repository; request idempotency itself is
 * `HttpIdempotencyModule` (api only).
 */
@Module({
  providers: [
    { provide: InboxRepository, useClass: PrismaInboxRepository },
    {
      provide: ExpiredIdempotencyRecords,
      useClass: PrismaExpiredIdempotencyRecords,
    },
    { provide: ExpiredInboxMessages, useClass: PrismaExpiredInboxMessages },
    {
      provide: InboxRetention,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): InboxRetention => ({
        days: config.get('INBOX_RETENTION_DAYS', { infer: true }),
      }),
    },
    PurgeExpiredIdempotencyRecords,
    PurgeExpiredInboxMessages,
  ],
  exports: [
    InboxRepository,
    PurgeExpiredIdempotencyRecords,
    PurgeExpiredInboxMessages,
  ],
})
export class ReliabilityModule {}
