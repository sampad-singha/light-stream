import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { ReplayTooLargeError } from '../domain/errors.js';
import { OutboxSettings } from './outbox-settings.js';
import { OutboxStore, type ReplayFilter } from './outbox-store.port.js';

export interface ReplayResult {
  /** Events the filter matches now. */
  readonly matched: number;
  /** Events reset to pending (0 on a dry run). */
  readonly replayed: number;
  readonly dryRun: boolean;
}

/**
 * Admin replay (ADR 022 §7): resets matching sent or dead events to pending, with a fresh
 * retry budget and the SAME event id, so Main dedupes what it already has. A dry run only
 * counts. More matches than `WEBHOOK_REPLAY_MAX_EVENTS` is refused (REPLAY_TOO_LARGE).
 */
@Injectable()
export class ReplayEvents {
  private readonly logger = new Logger(ReplayEvents.name);

  constructor(
    private readonly store: OutboxStore,
    private readonly settings: OutboxSettings,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    filter: ReplayFilter;
    dryRun: boolean;
    /** Who asked: the service token's subject, for the audit log. */
    requestedBy: string;
  }): Promise<ReplayResult> {
    const { filter, dryRun } = input;
    const matched = await this.store.countForReplay(filter);
    if (dryRun) return { matched, replayed: 0, dryRun };

    const max = this.settings.replayMaxEvents;
    if (matched > max) throw new ReplayTooLargeError(matched, max);
    const replayed =
      matched === 0
        ? 0
        : await this.store.replay({ filter, at: this.clock.now(), limit: max });
    this.logger.log(
      `Replayed ${replayed} webhook event(s) for ${input.requestedBy}: ${describeFilter(filter)}`,
    );
    return { matched, replayed, dryRun };
  }
}

function describeFilter(filter: ReplayFilter): string {
  const parts = [
    filter.assetId && `asset ${filter.assetId}`,
    filter.from && `from ${filter.from.toISOString()}`,
    filter.to && `to ${filter.to.toISOString()}`,
    filter.eventType && `type ${filter.eventType}`,
    `status ${filter.statuses.join('+')}`,
  ];
  return parts.filter(Boolean).join(', ');
}
