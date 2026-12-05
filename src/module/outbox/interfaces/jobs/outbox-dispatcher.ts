import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { EventPublisher } from '../../../../common/events/event-publisher.port.js';
import {
  DeliverOutboxBatch,
  type BatchReport,
} from '../../application/deliver-outbox-batch.js';
import { OutboxSettings } from '../../application/outbox-settings.js';

const IDLE_GROWTH = 1.5;

/**
 * The worker's webhook dispatcher (ADR 022 §6): a polling loop over the outbox table. Each
 * round claims a batch and sends it (`DeliverOutboxBatch`). It polls every
 * `WEBHOOK_POLL_BUSY_INTERVAL` while there is work, and from `WEBHOOK_POLL_IDLE_MIN` up to
 * `WEBHOOK_POLL_IDLE_MAX` while there is none.
 *
 * Any number of workers may run it: claims are disjoint, and a crashed instance's batch is
 * claimed again once its lease expires. Off without `WEBHOOK_URL`.
 */
@Injectable()
export class OutboxDispatcher
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(OutboxDispatcher.name);
  /** This instance's lease owner id. */
  readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private abort = new AbortController();

  constructor(
    private readonly deliver: DeliverOutboxBatch,
    private readonly publisher: EventPublisher,
    private readonly settings: OutboxSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.settings.dispatcherEnabled) {
      this.logger.log('Webhook dispatcher is off (WEBHOOK_DISPATCHER_ENABLED)');
      return;
    }
    if (!this.publisher.enabled) {
      this.logger.warn(
        'No WEBHOOK_URL: webhooks are not sent; events wait in the outbox until one is set',
      );
      return;
    }
    this.start();
  }

  /** Before Prisma disconnects: the batch in hand can still record its results. */
  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.log(
      `Sending webhooks via ${this.publisher.name} (batch ${this.settings.batchSize}, concurrency ${this.settings.concurrency}, owner ${this.owner})`,
    );
    this.loop = this.run();
  }

  /**
   * Stops polling and aborts requests in flight. Events not answered are given back without
   * counting an attempt; answered ones are recorded.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    this.wake?.();
    await this.loop;
    this.loop = undefined;
    // Ready for a later start() or pollOnce().
    this.abort = new AbortController();
  }

  /** One round: claim a batch and send it. */
  pollOnce(): Promise<BatchReport> {
    return this.deliver.execute({
      owner: this.owner,
      signal: this.abort.signal,
    });
  }

  private async run(): Promise<void> {
    const { busyMs, idleMinMs, idleMaxMs } = this.settings.poll;
    let idleMs = idleMinMs;
    while (this.running) {
      let found = false;
      try {
        found = (await this.pollOnce()).claimed > 0;
      } catch (error) {
        this.logger.error(`Webhook dispatch round failed: ${describe(error)}`);
      }
      if (!this.running) break;
      if (found) {
        idleMs = idleMinMs;
        await this.sleep(busyMs);
      } else {
        await this.sleep(idleMs);
        idleMs = Math.min(idleMaxMs, Math.round(idleMs * IDLE_GROWTH));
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
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
