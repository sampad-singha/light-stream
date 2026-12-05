import { Module } from '@nestjs/common';
import { AdminEventsController } from './interfaces/http/admin-events.controller.js';
import { OutboxModule } from './outbox.module.js';

/** The admin replay endpoint (ADR 022 §7). Imported by `ApiModule` only. */
@Module({
  imports: [OutboxModule],
  controllers: [AdminEventsController],
})
export class OutboxHttpModule {}
