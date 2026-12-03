import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../lib/database/prisma.service.js';
import { ExpiredInboxMessages } from '../application/ports/expired-inbox-messages.js';

@Injectable()
export class PrismaExpiredInboxMessages extends ExpiredInboxMessages {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async deleteReceivedBefore(cutoff: Date, limit: number): Promise<number> {
    // Batched, so a large backlog never becomes one long-locking statement.
    return this.prisma.$executeRaw`
      DELETE FROM inbox_messages
      WHERE (source, message_id) IN (
        SELECT source, message_id FROM inbox_messages
        WHERE received_at < ${cutoff}
        LIMIT ${limit}
      )`;
  }
}
