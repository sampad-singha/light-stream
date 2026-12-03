import { Injectable } from '@nestjs/common';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import {
  InboxRepository,
  type InboxMessageRef,
} from '../application/ports/inbox.repository.js';

@Injectable()
export class PrismaInboxRepository extends InboxRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async recordIfNew(message: InboxMessageRef, at: Date): Promise<boolean> {
    // INSERT … ON CONFLICT DO NOTHING: a concurrent duplicate waits for the first insert's
    // transaction, then inserts nothing (count 0).
    const { count } = await this.prisma.db.inboxMessage.createMany({
      data: [
        {
          source: message.source,
          messageId: message.messageId,
          receivedAt: at,
        },
      ],
      skipDuplicates: true,
    });
    return count === 1;
  }

  async wasProcessed(message: InboxMessageRef): Promise<boolean> {
    const row = await this.prisma.db.inboxMessage.findUnique({
      where: {
        source_messageId: {
          source: message.source,
          messageId: message.messageId,
        },
      },
      select: { processedAt: true },
    });
    return row?.processedAt != null;
  }

  async markProcessed(message: InboxMessageRef, at: Date): Promise<void> {
    await this.prisma.db.inboxMessage.update({
      where: {
        source_messageId: {
          source: message.source,
          messageId: message.messageId,
        },
      },
      data: { processedAt: at },
    });
  }
}
