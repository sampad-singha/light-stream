import { Module } from '@nestjs/common';
import { DeliverOutboxBatch } from './application/deliver-outbox-batch.js';
import { OutboxDispatcher } from './interfaces/jobs/outbox-dispatcher.js';
import { OutboxGauges } from './interfaces/jobs/outbox-gauges.js';
import { OutboxModule } from './outbox.module.js';

/**
 * The webhook dispatcher (ADR 022 §6) and the outbox gauges (ADR 026). Imported by
 * `WorkerModule` only; needs the `EventPublisher` (`WebhooksModule`, global, worker only).
 */
@Module({
  imports: [OutboxModule],
  providers: [DeliverOutboxBatch, OutboxDispatcher, OutboxGauges],
  exports: [DeliverOutboxBatch, OutboxDispatcher],
})
export class OutboxJobsModule {}
