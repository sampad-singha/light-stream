import { Injectable } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { ExpiredInboxMessages } from './ports/expired-inbox-messages.js';

const DEFAULT_BATCH = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How long inbox messages are kept (`INBOX_RETENTION_DAYS`, default 7). */
export abstract class InboxRetention {
  abstract readonly days: number;
}

/**
 * Inbox retention (ADR 017): deletes messages received more than `INBOX_RETENTION_DAYS`
 * ago. That retention is longer than the queue's own message retention (checked at
 * startup), so no message can be redelivered after its inbox row is gone. Safe to run at
 * any time, on any number of instances.
 *
 * TODO(Task 14): schedule it on the `maintenance` queue behind the single-runner lock.
 */
@Injectable()
export class PurgeExpiredInboxMessages {
  constructor(
    private readonly messages: ExpiredInboxMessages,
    private readonly retention: InboxRetention,
    private readonly clock: Clock,
  ) {}

  /** Deletes old messages in batches until none are left; returns the total. */
  async execute(batchSize = DEFAULT_BATCH): Promise<number> {
    const cutoff = new Date(
      this.clock.now().getTime() - this.retention.days * DAY_MS,
    );
    let total = 0;
    for (;;) {
      const deleted = await this.messages.deleteReceivedBefore(
        cutoff,
        batchSize,
      );
      total += deleted;
      if (deleted < batchSize) return total;
    }
  }
}
