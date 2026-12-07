import { Module } from '@nestjs/common';
import { AdminEventsController } from './interfaces/http/admin-events.controller.js';
import { AdminOutboxController } from './interfaces/http/admin-outbox.controller.js';
import { OutboxModule } from './outbox.module.js';

/**
 * The admin replay endpoint (ADR 022 §7) and the outbox listing (ADR 026 §6). Imported by
 * `ApiModule` only.
 */
@Module({
  imports: [OutboxModule],
  controllers: [AdminEventsController, AdminOutboxController],
})
export class OutboxHttpModule {}
