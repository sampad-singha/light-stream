import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  ObjectEventSource,
  type ReceivedMessage,
} from '../../../../common/object-events/object-event-source.port.js';
import {
  HandleObjectEvent,
  type ObjectEventOutcome,
} from '../../application/uploads/handle-object-event.js';

/** The consumer's settings, from `OBJECT_EVENTS_*` config. */
export abstract class ObjectEventConsumerSettings {
  /** Off when the source is `none` or `OBJECT_EVENTS_CONSUMER_ENABLED=false`. */
  abstract readonly enabled: boolean;
  abstract readonly batchSize: number;
  /** Wait after an empty or partial batch (or a failed poll); a full batch re-polls at once. */
  abstract readonly pollIntervalMs: number;
}

/**
 * Pulls storage object events and hands each to `HandleObjectEvent` (ADR 017). Runs in the
 * worker only.
 *
 * A message is acknowledged only after its outcome is committed. A transient failure leaves
 * it unacknowledged, so the source delivers it again after its visibility timeout and,
 * after its retry limit, moves it to the dead-letter queue.
 */
@Injectable()
export class ObjectEventConsumer
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ObjectEventConsumer.name);
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly source: ObjectEventSource,
    private readonly handle: HandleObjectEvent,
    private readonly settings: ObjectEventConsumerSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.settings.enabled) {
      this.logger.log(
        `Object event consumer is off (source: ${this.source.name})`,
      );
      return;
    }
    this.start();
  }

  /**
   * `onModuleDestroy`, not `onApplicationShutdown`: Nest runs it before the global modules
   * disconnect Prisma, so the batch in hand still has its database.
   */
  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.log(
      `Consuming object events from ${this.source.name} (batch ${this.settings.batchSize})`,
    );
    this.loop = this.run();
  }

  /** Finishes the batch in hand, then stops. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.loop = undefined;
  }

  /**
   * One poll: receive a batch, handle each message, acknowledge the ones that reached an
   * outcome. Returns how many messages were received.
   */
  async pollOnce(): Promise<number> {
    const messages = await this.source.receive(this.settings.batchSize);
    const done: string[] = [];
    for (const message of messages) {
      try {
        const outcome = await this.handle.execute(this.source.name, message);
        this.report(outcome, message);
        done.push(message.receipt);
      } catch (error) {
        this.logger.warn(
          `Object event ${message.messageId} failed (attempt ${message.attempts}); it will be delivered again: ${describe(error)}`,
        );
      }
    }
    // After every outcome above is committed. If this call fails, the messages come back,
    // and the inbox recognises them as processed.
    await this.source.acknowledge(done);
    return messages.length;
  }

  private async run(): Promise<void> {
    while (this.running) {
      let received = 0;
      try {
        received = await this.pollOnce();
      } catch (error) {
        this.logger.error(`Polling object events failed: ${describe(error)}`);
      }
      if (this.running && received < this.settings.batchSize) {
        await this.sleep(this.settings.pollIntervalMs);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      this.wake = done;
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  private report(outcome: ObjectEventOutcome, message: ReceivedMessage): void {
    const id = `Object event ${message.messageId}`;
    switch (outcome.kind) {
      case 'confirmed':
        this.logger.log(
          `${id} confirmed upload ${outcome.uploadId} (asset ${outcome.assetId})`,
        );
        return;
      case 'already_confirmed':
        this.logger.debug(
          `${id}: upload ${outcome.uploadId} was already confirmed`,
        );
        return;
      case 'duplicate':
        this.logger.debug(`${id} was already processed`);
        return;
      case 'not_an_upload':
        this.logger.warn(
          `${id}: no upload session owns key ${outcome.key}; ignored`,
        );
        return;
      case 'ignored':
        this.logger.warn(
          `${id}: ${outcome.providerAction} on ${outcome.key} is not an object-created event; ignored`,
        );
        return;
      case 'refused':
        this.logger.warn(
          `${id}: upload ${outcome.uploadId} not confirmed (${outcome.errorCode}): ${outcome.message}`,
        );
        return;
      case 'malformed':
        this.logger.error(
          `${id} is malformed and was dropped: ${outcome.reason}`,
        );
        return;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
