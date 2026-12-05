import { Module } from '@nestjs/common';
import { DeliverOutboxBatch } from './application/deliver-outbox-batch.js';
import { OutboxDispatcher } from './interfaces/jobs/outbox-dispatcher.js';
import { OutboxModule } from './outbox.module.js';

/**
 * The webhook dispatcher (ADR 022 §6). Imported by `WorkerModule` only; needs the
 * `EventPublisher` (`WebhooksModule`, global, worker only).
 */
@Module({
  imports: [OutboxModule],
  providers: [DeliverOutboxBatch, OutboxDispatcher],
  exports: [DeliverOutboxBatch, OutboxDispatcher],
})
export class OutboxJobsModule {}
