import { randomUUID } from 'node:crypto';
import {
  ObjectEventSource,
  type ObjectEvent,
  type ReceivedMessage,
} from '../../src/common/object-events/object-event-source.port.js';

type Payload =
  { kind: 'event'; event: ObjectEvent } | { kind: 'malformed'; reason: string };

interface Stored {
  messageId: string;
  payload: Payload;
  attempts: number;
  /** Set while leased to a receiver. */
  receipt?: string;
}

/**
 * An in-memory `ObjectEventSource` for tests, with the semantics of a real queue: received
 * messages are leased until acknowledged; `expireLeases()` plays the visibility timeout,
 * delivering every unacknowledged message again (attempts + 1) until `maxRetries`, after
 * which it moves to `deadLetters`.
 */
export class FakeObjectEventSource extends ObjectEventSource {
  readonly name = 'fake';
  readonly acknowledged: string[] = [];
  readonly deadLetters: Stored[] = [];
  readonly receiveCalls: number[] = [];
  private readonly messages: Stored[] = [];

  constructor(private readonly maxRetries = 5) {
    super();
  }

  /** Publishes an event; returns its message id. */
  publish(
    event: Partial<ObjectEvent> & { key: string },
    messageId: string = randomUUID(),
  ): string {
    this.messages.push({
      messageId,
      attempts: 0,
      payload: {
        kind: 'event',
        event: {
          type: 'object-created',
          bucket: 'originals-bucket',
          sizeBytes: null,
          eTag: null,
          occurredAt: new Date(),
          providerAction: 'PutObject',
          ...event,
        },
      },
    });
    return messageId;
  }

  publishMalformed(reason: string, messageId: string = randomUUID()): string {
    this.messages.push({
      messageId,
      attempts: 0,
      payload: { kind: 'malformed', reason },
    });
    return messageId;
  }

  receive(maxMessages: number): Promise<ReceivedMessage[]> {
    this.receiveCalls.push(maxMessages);
    const batch = this.messages
      .filter((m) => m.receipt === undefined)
      .slice(0, maxMessages);
    return Promise.resolve(
      batch.map((m) => {
        m.attempts += 1;
        m.receipt = randomUUID();
        return {
          ...m.payload,
          messageId: m.messageId,
          receipt: m.receipt,
          attempts: m.attempts,
        } as ReceivedMessage;
      }),
    );
  }

  acknowledge(receipts: readonly string[]): Promise<void> {
    for (const receipt of receipts) {
      const i = this.messages.findIndex((m) => m.receipt === receipt);
      if (i >= 0) this.messages.splice(i, 1);
      this.acknowledged.push(receipt);
    }
    return Promise.resolve();
  }

  /** The visibility timeout passes: unacknowledged messages become deliverable again. */
  expireLeases(): void {
    // Backwards, so removing a message doesn't skip the next one.
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.receipt === undefined) continue;
      m.receipt = undefined;
      if (m.attempts >= this.maxRetries) {
        this.messages.splice(i, 1);
        this.deadLetters.unshift(m);
      }
    }
  }

  /** Empties the queue and the recorded calls (between tests). */
  reset(): void {
    this.messages.length = 0;
    this.acknowledged.length = 0;
    this.deadLetters.length = 0;
    this.receiveCalls.length = 0;
  }

  /** Messages still in the queue (leased or not). */
  get pending(): number {
    return this.messages.length;
  }
}
