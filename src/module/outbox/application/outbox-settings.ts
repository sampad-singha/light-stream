import type { RetryPolicy } from '../domain/delivery-policy.js';

/** Delivery and replay settings, from `WEBHOOK_*` and `OUTBOX_*` config (ADR 022). */
export abstract class OutboxSettings {
  /** `WEBHOOK_DISPATCHER_ENABLED`; the dispatcher also needs a configured endpoint. */
  abstract readonly dispatcherEnabled: boolean;
  /** Events claimed per poll, and how many of them are sent at once. */
  abstract readonly batchSize: number;
  abstract readonly concurrency: number;
  /** How long a claimed batch stays this dispatcher's. */
  abstract readonly leaseMs: number;
  /** Each request's limit (also the publisher's); an event is sent only while it fits the lease. */
  abstract readonly requestTimeoutMs: number;
  abstract readonly poll: {
    /** After a poll that found work. */
    readonly busyMs: number;
    /** After empty polls: starts at min, grows to max. */
    readonly idleMinMs: number;
    readonly idleMaxMs: number;
  };
  abstract readonly retry: RetryPolicy;
  /** 401/403/404 answers in a row before the misconfiguration alert. */
  abstract readonly misconfiguredAlertAfter: number;
  abstract readonly replayMaxEvents: number;
  /** Kept this long after sending or dying; purged by the maintenance job (Task 14). */
  abstract readonly retention: {
    readonly sentMs: number;
    readonly deadMs: number;
  };
}
