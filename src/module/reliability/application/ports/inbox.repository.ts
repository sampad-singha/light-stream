export interface InboxMessageRef {
  /** Where the message came from, e.g. "r2-queue" or "reconciler". */
  source: string;
  messageId: string;
}

/** Dedupe table for incoming external messages. */
export abstract class InboxRepository {
  /**
   * Records the message. Returns `false` if it was already recorded (a duplicate). Safe under
   * concurrency: of N simultaneous calls with the same message, exactly one returns `true`.
   * Call it inside the same transaction as the work, so a rollback forgets the message too.
   */
  abstract recordIfNew(message: InboxMessageRef, at: Date): Promise<boolean>;
  abstract markProcessed(message: InboxMessageRef, at: Date): Promise<void>;
}
