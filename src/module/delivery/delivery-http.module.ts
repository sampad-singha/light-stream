import { Module } from '@nestjs/common';
import { DeliveryModule } from './delivery.module.js';
import { AdminAssetsController } from './interfaces/http/admin-assets.controller.js';
import { DeliverySessionsController } from './interfaces/http/delivery-sessions.controller.js';

/** The session endpoints and the admin block (ADR 023). Imported by `ApiModule` only. */
@Module({
  imports: [DeliveryModule],
  controllers: [DeliverySessionsController, AdminAssetsController],
})
export class DeliveryHttpModule {}
