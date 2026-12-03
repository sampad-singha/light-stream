export interface InboxMessageRef {
  /** Where the message came from, e.g. "cloudflare-queue". */
  source: string;
  messageId: string;
}

/**
 * Dedupe table for incoming external messages (ADR 017). A message is recorded when it is
 * first received and marked processed once its outcome is committed; a processed message
 * is a duplicate. A crash between the two leaves it unprocessed, so the redelivery runs the
 * work again: the work itself must be idempotent (`ConfirmUpload` is).
 */
export abstract class InboxRepository {
  /**
   * Records the message. Returns `false` if it was already recorded. Safe under
   * concurrency: of N simultaneous calls with the same message, exactly one returns `true`.
   */
  abstract recordIfNew(message: InboxMessageRef, at: Date): Promise<boolean>;
  /** Whether the message was recorded and its outcome committed. */
  abstract wasProcessed(message: InboxMessageRef): Promise<boolean>;
  /** The message must have been recorded first. */
  abstract markProcessed(message: InboxMessageRef, at: Date): Promise<void>;
}
