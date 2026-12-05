import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { OutboxSettings } from './outbox-settings.js';
import { OutboxStore } from './outbox-store.port.js';

/** How long past due an unclaimed event may be before the stalled alert (`OUTBOX_STALLED_AFTER`). */
export abstract class OutboxMaintenanceSettings {
  abstract readonly stalledAfterMs: number;
  abstract readonly purgeBatchSize: number;
}

/**
 * Stalled delivery (ADR 025): events due for longer than `OUTBOX_STALLED_AFTER` that no
 * dispatcher has claimed mean nothing is sending them (no `WEBHOOK_URL`, the dispatcher
 * off, every worker down). Events waiting for their next retry aren't stalled. An alert,
 * not a fix: the dispatcher claims due events by itself once it runs.
 */
@Injectable()
export class CheckStalledOutbox {
  private readonly logger = new Logger(CheckStalledOutbox.name);

  constructor(
    private readonly store: OutboxStore,
    private readonly settings: OutboxMaintenanceSettings,
    private readonly clock: Clock,
  ) {}

  async execute(): Promise<{ stalled: number }> {
    const dueBefore = new Date(
      this.clock.now().getTime() - this.settings.stalledAfterMs,
    );
    const { count, oldestDueAt } = await this.store.findStalled(dueBefore);
    if (count > 0) {
      // TODO(Task 15): a metric and an alert rule; until then this log line is the alert.
      this.logger.error(
        `ALERT webhook delivery stalled: ${count} event(s) due since ${oldestDueAt?.toISOString() ?? '?'} and not being sent. Is a worker running the dispatcher (WEBHOOK_URL, WEBHOOK_DISPATCHER_ENABLED)?`,
      );
    }
    return { stalled: count };
  }
}

/**
 * Outbox retention (ADR 022, 025): sent events after `OUTBOX_SENT_RETENTION` (30 d), dead ones
 * after `OUTBOX_DEAD_RETENTION` (90 d), in batches. Pending events are never purged.
 */
@Injectable()
export class PurgeOutboxEvents {
  constructor(
    private readonly store: OutboxStore,
    private readonly outbox: OutboxSettings,
    private readonly settings: OutboxMaintenanceSettings,
    private readonly clock: Clock,
  ) {}

  async execute(): Promise<{ sent: number; dead: number }> {
    const now = this.clock.now().getTime();
    const purge = async (status: 'sent' | 'dead', retentionMs: number) => {
      const before = new Date(now - retentionMs);
      const limit = this.settings.purgeBatchSize;
      let total = 0;
      for (;;) {
        const deleted = await this.store.purge({ status, before, limit });
        total += deleted;
        if (deleted < limit) return total;
      }
    };
    return {
      sent: await purge('sent', this.outbox.retention.sentMs),
      dead: await purge('dead', this.outbox.retention.deadMs),
    };
  }
}
