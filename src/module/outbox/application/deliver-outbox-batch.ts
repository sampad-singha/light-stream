import { performance } from 'node:perf_hooks';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import {
  EventPublisher,
  type PublishResult,
} from '../../../common/events/event-publisher.port.js';
import { RequestContext } from '../../../common/request-context/request-context.js';
import { METRICS } from '../../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../../common/telemetry/metrics.port.js';
import { Tracing } from '../../../common/telemetry/tracing.port.js';
import { afterFailure } from '../domain/delivery-policy.js';
import {
  correlationIdOf,
  webhookEnvelope,
  type OutboxEvent,
} from '../domain/outbox-event.js';
import { OutboxSettings } from './outbox-settings.js';
import { OutboxStore } from './outbox-store.port.js';

export interface BatchReport {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly dead: number;
  /** Given back unsent: shutdown, or too little lease left for a request. */
  readonly released: number;
}

/** Leave a quarter of a request's time for recording the result before the lease ends. */
const LEASE_HEADROOM = 1.25;
const MAX_ERROR_LENGTH = 1000;

/**
 * One dispatcher round (ADR 022 §6): claim a batch in a short transaction, then send it
 * with bounded concurrency and record each result. No transaction is open while a request
 * is in flight.
 *
 * An event is sent only while a whole request (its timeout plus headroom) still fits in
 * the lease, so no other instance can claim it mid-send. A send that ran past the lease
 * anyway (a slow database write) may be sent twice: Main dedupes by `eventId`.
 */
@Injectable()
export class DeliverOutboxBatch {
  private readonly logger = new Logger('OutboxDispatcher');
  /** 401/403/404 answers in a row, across rounds. */
  private refusedInARow = 0;
  private readonly deliveries;
  private readonly refused;

  constructor(
    private readonly store: OutboxStore,
    private readonly publisher: EventPublisher,
    private readonly settings: OutboxSettings,
    private readonly clock: Clock,
    private readonly tracing: Tracing,
    metrics: MetricsPort,
  ) {
    this.deliveries = metrics.counter(METRICS.webhookDeliveries);
    this.refused = metrics.counter(METRICS.webhookRefused);
  }

  async execute(input: {
    owner: string;
    signal: AbortSignal;
  }): Promise<BatchReport> {
    const { owner, signal } = input;
    const claimedAt = performance.now();
    const events = await this.store.claim({
      owner,
      limit: this.settings.batchSize,
      leaseMs: this.settings.leaseMs,
    });
    const counts = { delivered: 0, retried: 0, dead: 0 };
    const unsent: string[] = [];
    const leaseLeft = () =>
      this.settings.leaseMs - (performance.now() - claimedAt);

    await forEachConcurrently(
      events,
      this.settings.concurrency,
      async (event) => {
        if (
          signal.aborted ||
          leaseLeft() < this.settings.requestTimeoutMs * LEASE_HEADROOM
        ) {
          unsent.push(event.id);
          return;
        }
        const result = await this.send(event, signal);
        if (
          signal.aborted &&
          result.outcome === 'failed' &&
          result.statusCode === undefined
        ) {
          // Shutdown cut it short before any answer: no attempt is counted.
          unsent.push(event.id);
          return;
        }
        try {
          counts[await this.record(event, result, owner)] += 1;
        } catch (error) {
          // The lease expires and the event is sent again (at least once).
          this.logger.error(
            `Recording the result of event ${event.id} failed; it will be sent again: ${describe(error)}`,
          );
        }
      },
    );

    if (unsent.length > 0) {
      await this.store.release({ ids: unsent, owner });
    }
    return { claimed: events.length, ...counts, released: unsent.length };
  }

  /**
   * One attempt, in a client span continuing the trace of the change that wrote the event
   * (a new trace for older rows); the webhook carries this span as `traceparent` (ADR 026).
   */
  private send(
    event: OutboxEvent,
    signal: AbortSignal,
  ): Promise<PublishResult> {
    const correlationId = correlationIdOf(event);
    return RequestContext.run({ correlationId, assetId: event.assetId }, () =>
      this.tracing.inSpan(
        `webhook ${event.eventType}`,
        {
          kind: 'client',
          parent: event.traceparent
            ? {
                traceparent: event.traceparent,
                ...(event.tracestate ? { tracestate: event.tracestate } : {}),
              }
            : null,
          attributes: {
            'event.id': event.id,
            'event.type': event.eventType,
            'asset.id': event.assetId,
            'webhook.attempt': event.attempts + 1,
          },
        },
        async (span) => {
          const result = await this.publisher
            .publish(
              {
                eventId: event.id,
                eventType: event.eventType,
                correlationId,
                envelope: { ...webhookEnvelope(event) },
                trace: this.tracing.currentCarrier(),
              },
              signal,
            )
            // A bug or misconfiguration in the adapter: a failed attempt, not a lost round.
            .catch((error: unknown): PublishResult => ({
              outcome: 'failed',
              reason: `Publisher error: ${describe(error)}`,
              endpointRefused: false,
            }));
          span.setAttribute('webhook.outcome', result.outcome);
          if ('statusCode' in result && result.statusCode !== undefined) {
            span.setAttribute('http.response.status_code', result.statusCode);
          }
          if (result.outcome !== 'delivered') {
            span.recordError(new Error(result.reason));
          }
          return result;
        },
      ),
    );
  }

  private async record(
    event: OutboxEvent,
    result: PublishResult,
    owner: string,
  ): Promise<'delivered' | 'retried' | 'dead'> {
    const attempts = event.attempts + 1;
    const now = this.clock.now();
    const label = `Event ${event.id} (${event.eventType}, asset ${event.assetId} v${event.assetVersion})`;
    this.trackRefusals(result);

    if (result.outcome === 'delivered') {
      const kept = await this.store.markSent({
        id: event.id,
        owner,
        attempts,
        statusCode: result.statusCode,
        at: now,
      });
      this.warnIfLeaseLost(kept, event);
      this.deliveries.add(1, { outcome: 'delivered' });
      this.logger.debug(`${label} delivered (attempt ${attempts})`);
      return 'delivered';
    }

    const decision =
      result.outcome === 'rejected'
        ? ({ kind: 'dead', reason: result.reason } as const)
        : afterFailure({
            attempts,
            now,
            deliveryStartedAt: event.deliveryStartedAt,
            retryAfterMs: result.retryAfterMs,
            policy: this.settings.retry,
          });
    const error = truncate(result.reason);

    if (decision.kind === 'retry') {
      const kept = await this.store.markRetry({
        id: event.id,
        owner,
        attempts,
        statusCode: result.statusCode,
        nextAttemptAt: decision.nextAttemptAt,
        error,
      });
      this.warnIfLeaseLost(kept, event);
      this.deliveries.add(1, { outcome: 'retried' });
      this.logger.warn(
        `${label}: attempt ${attempts} failed (${result.reason}); next at ${decision.nextAttemptAt.toISOString()}`,
      );
      return 'retried';
    }

    const kept = await this.store.markDead({
      id: event.id,
      owner,
      attempts,
      statusCode: result.statusCode,
      at: now,
      error: truncate(
        result.outcome === 'rejected'
          ? result.reason
          : `${decision.reason}; last: ${result.reason}`,
      ),
    });
    this.warnIfLeaseLost(kept, event);
    // Later events are not held back by this one (ADR 022 §3). Replay resends it.
    // Metric: streaming_webhook_deliveries_total{outcome="dead"}; rule StreamingWebhookDead.
    this.deliveries.add(1, { outcome: 'dead' });
    this.logger.error(
      `ALERT webhook dead: ${label} after ${attempts} attempt(s): ${decision.reason}${result.outcome === 'failed' ? ` (last: ${result.reason})` : ''}. Replay it with POST /internal/v1/admin/events/replay once fixed.`,
    );
    return 'dead';
  }

  private trackRefusals(result: PublishResult): void {
    if (result.outcome === 'failed' && result.endpointRefused) {
      this.refusedInARow += 1;
      // Metric: streaming_webhook_refused_total; rule StreamingWebhookEndpointRefusing.
      this.refused.add(1, { status_code: String(result.statusCode) });
      if (this.refusedInARow === this.settings.misconfiguredAlertAfter) {
        this.logger.error(
          `ALERT webhook endpoint likely misconfigured: ${this.refusedInARow} answers in a row were 401/403/404 (last: ${result.reason}). Check WEBHOOK_URL, and that Main has the current signing key (WEBHOOK_SIGNING_KEY_ID); events keep retrying.`,
        );
      }
      return;
    }
    this.refusedInARow = 0;
  }

  private warnIfLeaseLost(kept: boolean, event: OutboxEvent): void {
    if (!kept) {
      this.logger.warn(
        `Event ${event.id}: its lease expired before the result was recorded; another dispatcher may send it again`,
      );
    }
  }
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane),
  );
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_LENGTH
    ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…`
    : text;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
