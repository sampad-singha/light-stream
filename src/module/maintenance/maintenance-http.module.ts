import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MaintenanceCatalog,
  maintenanceCatalogFromEnv,
} from './application/maintenance-catalog.js';
import { MaintenanceAdmin } from './application/maintenance-admin.js';
import { AdminMaintenanceController } from './interfaces/http/admin-maintenance.controller.js';

/**
 * The admin maintenance and queue endpoints (ADR 026 §6). Imported by `ApiModule` only;
 * needs `LockPort` (`LocksModule`) and `JobQueue` (`JobsModule`), both global. A run-now goes
 * to a worker through the `maintenance` queue.
 */
@Module({
  providers: [
    {
      provide: MaintenanceCatalog,
      inject: [ConfigService],
      useFactory: maintenanceCatalogFromEnv,
    },
    MaintenanceAdmin,
  ],
  controllers: [AdminMaintenanceController],
})
export class MaintenanceHttpModule {}
