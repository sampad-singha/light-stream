/**
 * An event waiting in, or delivered from, the transactional outbox (ADR 022). Written in the
 * same transaction as the asset change it reports; sent by the worker's dispatcher.
 */
export const OUTBOX_STATUSES = ['pending', 'sent', 'dead'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface OutboxEvent {
  /** `evt_…`: the webhook's `eventId`, the same on every attempt and replay. */
  readonly id: string;
  readonly eventType: string;
  readonly schemaVersion: number;
  readonly assetId: string;
  readonly assetVersion: number;
  /** The webhook's `data`, exactly as sent. */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
  readonly correlationId: string | null;
  /** The W3C trace context of the change that wrote it, sent with the webhook (ADR 026). */
  readonly traceparent: string | null;
  readonly tracestate: string | null;
  /** Attempts in the current delivery window. */
  readonly attempts: number;
  /** Start of the current delivery window: creation, or the last replay. */
  readonly deliveryStartedAt: Date;
}

/** The webhook body (ADR 022 §4). No asset snapshot, no storage keys or URLs. */
export interface WebhookEnvelope {
  readonly eventId: string;
  readonly eventType: string;
  readonly schemaVersion: number;
  readonly occurredAt: string;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export function webhookEnvelope(event: OutboxEvent): WebhookEnvelope {
  return {
    eventId: event.id,
    eventType: event.eventType,
    schemaVersion: event.schemaVersion,
    occurredAt: event.occurredAt.toISOString(),
    assetId: event.assetId,
    assetVersion: event.assetVersion,
    data: event.payload,
  };
}

/** `X-Correlation-Id`: the request that caused the change, else the event's own id. */
export function correlationIdOf(event: OutboxEvent): string {
  return event.correlationId ?? event.id;
}
