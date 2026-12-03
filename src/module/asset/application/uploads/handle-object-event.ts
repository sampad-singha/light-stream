import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { DomainError } from '../../../../common/errors/domain-error.js';
import type { ReceivedMessage } from '../../../../common/object-events/object-event-source.port.js';
import { InboxRepository } from '../../../reliability/application/ports/inbox.repository.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { ConfirmUpload } from './confirm-upload.js';

/**
 * What became of one message. Every outcome means "acknowledge it": the message will never
 * have another effect. A transient failure (database or storage unavailable) is thrown
 * instead, so the message stays unacknowledged and is delivered again.
 */
export type ObjectEventOutcome =
  | { kind: 'confirmed'; assetId: string; uploadId: string }
  /** The session was already completed (by the complete call): a normal duplicate. */
  | { kind: 'already_confirmed'; assetId: string; uploadId: string }
  /** The inbox has this message as processed: a redelivery. */
  | { kind: 'duplicate' }
  /** No upload session owns the key. */
  | { kind: 'not_an_upload'; key: string }
  /** Not an object-created event. */
  | { kind: 'ignored'; providerAction: string; key: string }
  /** `ConfirmUpload` refused it for good (expired session, size mismatch…). */
  | {
      kind: 'refused';
      assetId: string;
      uploadId: string;
      errorCode: string;
      message: string;
    }
  | { kind: 'malformed'; reason: string };

/**
 * The backup trigger for uploads (ADR 017): an "object created" event from storage runs
 * the same idempotent `ConfirmUpload` as Main's complete call. That covers a single PUT
 * whose complete call never came, and a multipart upload whose storage completion
 * succeeded but whose database commit didn't. An event never *completes* a multipart
 * upload: the object only exists once the complete call has done that.
 *
 * Dedupe: the message is recorded in the inbox when received and marked processed once its
 * outcome is committed. A crash in between redelivers it, and `ConfirmUpload` returns the
 * same result.
 */
@Injectable()
export class HandleObjectEvent {
  constructor(
    private readonly inbox: InboxRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly confirm: ConfirmUpload,
    private readonly clock: Clock,
  ) {}

  async execute(
    source: string,
    message: ReceivedMessage,
  ): Promise<ObjectEventOutcome> {
    if (message.kind === 'malformed') {
      return { kind: 'malformed', reason: message.reason };
    }
    const { event } = message;
    if (event.type !== 'object-created') {
      return {
        kind: 'ignored',
        providerAction: event.providerAction,
        key: event.key,
      };
    }

    const ref = { source, messageId: message.messageId };
    if (await this.inbox.wasProcessed(ref)) return { kind: 'duplicate' };
    await this.inbox.recordIfNew(ref, this.clock.now());

    const outcome = await this.confirmUploadAt(event.key);
    // Only an outcome reaches this line; a transient failure was thrown and stays
    // unprocessed, so its redelivery runs again.
    await this.inbox.markProcessed(ref, this.clock.now());
    return outcome;
  }

  private async confirmUploadAt(key: string): Promise<ObjectEventOutcome> {
    const session = await this.sessions.findByObjectKey(key);
    if (!session) return { kind: 'not_an_upload', key };
    const ids = { assetId: session.assetId, uploadId: session.id };
    if (session.state === 'completed') {
      return { kind: 'already_confirmed', ...ids };
    }

    try {
      await this.confirm.execute(session.id);
      return { kind: 'confirmed', ...ids };
    } catch (error) {
      // A domain error is a decision about this upload; retrying the message can't change it.
      if (error instanceof DomainError) {
        return {
          kind: 'refused',
          ...ids,
          errorCode: error.code,
          message: error.message,
        };
      }
      throw error;
    }
  }
}
