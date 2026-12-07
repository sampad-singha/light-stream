import type { OutboxEvent, OutboxStatus } from '../domain/outbox-event.js';

/** What the outbox gauges report (ADR 026 §1). */
export interface OutboxStats {
  readonly pending: number;
  readonly dead: number;
  /** How long the oldest due pending event has waited, by the database's clock; 0: none. */
  readonly oldestDueSeconds: number;
}

/** One event with its delivery state, for the admin views. Never a storage key or URL. */
export interface OutboxEventRecord {
  readonly id: string;
  readonly eventType: string;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly occurredAt: Date;
  readonly createdAt: Date;
  readonly deliveryStartedAt: Date;
  readonly nextAttemptAt: Date;
  readonly sentAt: Date | null;
  readonly deadAt: Date | null;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly correlationId: string | null;
}

export interface OutboxListFilter {
  readonly status?: OutboxStatus;
  readonly eventType?: string;
  readonly assetId?: string;
  /** Keyset cursor: events with an id below this one (newest first). */
  readonly beforeId?: string;
  readonly limit: number;
}

/** Which events an admin replay resets (ADR 022 §7). Pending events are never replayed. */
export interface ReplayFilter {
  /** Either an asset … */
  readonly assetId?: string;
  /** … or an `occurredAt` range: from inclusive, to exclusive. */
  readonly from?: Date;
  readonly to?: Date;
  readonly eventType?: string;
  readonly statuses: readonly ('sent' | 'dead')[];
}

/** One attempt's result, recorded only while `owner` still holds the event's lease. */
interface Recorded {
  readonly id: string;
  readonly owner: string;
  /** Attempts in the current window, this one included. */
  readonly attempts: number;
  readonly statusCode?: number;
}

/**
 * Port: the outbox table, for the dispatcher and the admin replay. Every write after a claim
 * checks the lease owner, so a dispatcher whose lease expired (and was taken over) changes
 * nothing; each returns whether it did.
 */
export abstract class OutboxStore {
  /**
   * Claims up to `limit` due events, oldest first: pending, `nextAttemptAt` reached, and no
   * live lease. One short statement (`FOR UPDATE SKIP LOCKED`), committed before anything
   * is sent, so concurrent dispatchers claim disjoint batches. Lease times use the
   * database's clock, the one every instance shares.
   */
  abstract claim(input: {
    owner: string;
    limit: number;
    leaseMs: number;
  }): Promise<OutboxEvent[]>;

  abstract markSent(input: Recorded & { at: Date }): Promise<boolean>;

  abstract markRetry(
    input: Recorded & { nextAttemptAt: Date; error: string },
  ): Promise<boolean>;

  abstract markDead(
    input: Recorded & { at: Date; error: string },
  ): Promise<boolean>;

  /** Gives events back unsent (shutdown, lease too short to send): no attempt is counted. */
  abstract release(input: {
    ids: readonly string[];
    owner: string;
  }): Promise<number>;

  abstract countForReplay(filter: ReplayFilter): Promise<number>;

  /**
   * Pending events due before `dueBefore` that nobody has claimed: the dispatcher isn't
   * sending (ADR 025). Their count and the oldest's due time.
   */
  abstract findStalled(
    dueBefore: Date,
  ): Promise<{ count: number; oldestDueAt: Date | null }>;

  /** Counts for the outbox gauges: pending, dead, and the oldest due event's wait. */
  abstract stats(): Promise<OutboxStats>;

  /** Events newest first (by id), for the admin views. */
  abstract list(filter: OutboxListFilter): Promise<OutboxEventRecord[]>;

  /** Deletes up to `limit` events in `status` finished before `before`. Returns how many. */
  abstract purge(input: {
    status: 'sent' | 'dead';
    before: Date;
    limit: number;
  }): Promise<number>;

  /**
   * Resets up to `limit` matching events to pending, due at `at`, with a fresh retry budget
   * (attempts 0, window from `at`). The event ids stay the same. Returns how many.
   */
  abstract replay(input: {
    filter: ReplayFilter;
    at: Date;
    limit: number;
  }): Promise<number>;
}
