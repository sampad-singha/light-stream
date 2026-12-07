/**
 * One outbox event, ready to send. The envelope is the request body, as Main receives it
 * (ADR 022 §4).
 */
export interface OutgoingEvent {
  readonly eventId: string;
  readonly eventType: string;
  /** Sent as `X-Correlation-Id`: the request that caused the change, or the event id. */
  readonly correlationId: string;
  readonly envelope: Readonly<Record<string, unknown>>;
  /**
   * Sent as W3C `traceparent` / `tracestate` (ADR 026): Main continues the trace of the change
   * that wrote the event. Absent for events written before Task 15.
   */
  readonly trace?: {
    readonly traceparent?: string;
    readonly tracestate?: string;
  };
}

/**
 * What one attempt achieved (ADR 022 §2):
 * - `delivered`: any 2xx;
 * - `rejected`: 400, 410 or 422, an event Main will never accept: it goes dead at once;
 * - `failed`: everything else (other statuses, timeouts, network errors): retried.
 */
export type PublishResult =
  | { readonly outcome: 'delivered'; readonly statusCode: number }
  | {
      readonly outcome: 'rejected';
      readonly statusCode: number;
      readonly reason: string;
    }
  | {
      readonly outcome: 'failed';
      /** Absent when no response came (timeout, network error). */
      readonly statusCode?: number;
      readonly reason: string;
      /** From `Retry-After` on a 429 or 503: the next attempt waits at least this long. */
      readonly retryAfterMs?: number;
      /** 401, 403 or 404: the endpoint or the keys are likely misconfigured. */
      readonly endpointRefused: boolean;
    };

/** Port: sends events to Main. The adapter is the signed HTTP webhook (`src/lib/webhooks`). */
export abstract class EventPublisher {
  /** For logs. */
  abstract readonly name: string;
  /** `false` when no endpoint is configured: nothing may be sent, events wait. */
  abstract readonly enabled: boolean;

  /**
   * One attempt. Never throws for a delivery problem: the result says what happened.
   * `signal` aborts the request (shutdown); the attempt then reports `failed`.
   */
  abstract publish(
    event: OutgoingEvent,
    signal: AbortSignal,
  ): Promise<PublishResult>;
}
