import { DomainError } from '../../../common/errors/domain-error.js';

/** A replay would reset more events than one call may (`WEBHOOK_REPLAY_MAX_EVENTS`). */
export class ReplayTooLargeError extends DomainError {
  readonly code = 'REPLAY_TOO_LARGE';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(matched: number, maxEvents: number) {
    super(
      `${matched} events match; one replay may reset at most ${maxEvents}. Narrow the filter (assetId, a shorter time range, eventType).`,
    );
    this.details = { matched, maxEvents };
  }
}
