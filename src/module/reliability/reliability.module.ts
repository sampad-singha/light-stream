import { Module } from '@nestjs/common';
import { IdempotencyRepository } from './application/ports/idempotency.repository.js';
import { InboxRepository } from './application/ports/inbox.repository.js';
import { PrismaIdempotencyRepository } from './infrastructure/prisma-idempotency.repository.js';
import { PrismaInboxRepository } from './infrastructure/prisma-inbox.repository.js';

/** Inbox dedupe and idempotency-key storage. The outbox is written by the asset repository. */
@Module({
  providers: [
    { provide: InboxRepository, useClass: PrismaInboxRepository },
    { provide: IdempotencyRepository, useClass: PrismaIdempotencyRepository },
  ],
  exports: [InboxRepository, IdempotencyRepository],
})
export class ReliabilityModule {}
