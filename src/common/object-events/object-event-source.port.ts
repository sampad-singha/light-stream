/**
 * Something happened to an object in storage. Provider-neutral: each adapter maps its own
 * notification format onto this.
 */
export interface ObjectEvent {
  /**
   * `object-created` covers every way an object comes to exist: a single PUT, a copy, and
   * the completion of a multipart upload. Anything else is `other`.
   */
  type: 'object-created' | 'other';
  /** The provider's bucket name, as reported. */
  bucket: string;
  /** The object key, as reported. */
  key: string;
  sizeBytes: number | null;
  eTag: string | null;
  occurredAt: Date | null;
  /** The provider's own name for the action (`PutObject`, …), for logs. */
  providerAction: string;
}

interface DeliveredMessage {
  /** Stable across redeliveries of this message: the inbox dedupe key. */
  messageId: string;
  /** Opaque handle to acknowledge this delivery (a lease, a receipt). */
  receipt: string;
  /** How many times this message has been delivered, this delivery included. */
  attempts: number;
}

export type ReceivedMessage =
  | (DeliveredMessage & { kind: 'event'; event: ObjectEvent })
  /** The message couldn't be read as an object event; it will never become readable. */
  | (DeliveredMessage & { kind: 'malformed'; reason: string });

/**
 * Port: a source of storage object events, delivered at least once. A message stays leased
 * to the receiver until it is acknowledged; one that is never acknowledged is delivered
 * again (with `attempts` + 1) after the source's visibility timeout, until the source's own
 * retry limit sends it to a dead-letter queue.
 */
export abstract class ObjectEventSource {
  /** Names the source in the inbox, so message ids from different sources never collide. */
  abstract readonly name: string;

  /** Up to `maxMessages` messages; an empty list when there are none (no long polling). */
  abstract receive(maxMessages: number): Promise<ReceivedMessage[]>;

  /** Acknowledges deliveries for good: these messages are never delivered again. */
  abstract acknowledge(receipts: readonly string[]): Promise<void>;
}

/** The source couldn't be reached or refused a request. Transient: try again later. */
export class ObjectEventSourceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ObjectEventSourceError';
  }
}
