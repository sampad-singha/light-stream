import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetLifecycleModule } from './asset-lifecycle.module.js';
import {
  MaintenanceJobConsumer,
  MaintenanceJobConsumerSettings,
} from './interfaces/jobs/maintenance-job.consumer.js';

/** The `maintenance` queue's consumer: deletion and GC (ADR 024). Worker only. */
@Module({
  imports: [AssetLifecycleModule],
  providers: [
    MaintenanceJobConsumer,
    {
      provide: MaintenanceJobConsumerSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): MaintenanceJobConsumerSettings => ({
        enabled: config.get('JOB_CONSUMERS_ENABLED', { infer: true }),
      }),
    },
  ],
  exports: [MaintenanceJobConsumer],
})
export class AssetMaintenanceJobsModule {}
