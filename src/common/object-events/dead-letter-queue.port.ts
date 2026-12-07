/**
 * Port: how many messages wait in the object-event dead-letter queue (ADR 017). Nothing
 * consumes the DLQ, so its depth is a metric with an alert (ADR 026).
 */
export abstract class DeadLetterQueue {
  /** `false` when no DLQ is configured: there is nothing to report. */
  abstract readonly configured: boolean;
  /** Messages in the DLQ now. Throws when the provider can't be asked. */
  abstract depth(): Promise<number>;
}
