import { Module } from '@nestjs/common';
import { CoreModule } from '../common/core.module.js';
import { AppConfigModule } from '../config/config.module.js';
import { PrismaModule } from '../lib/database/prisma.module.js';
import { RedisModule } from '../lib/redis/redis.module.js';
import { StorageModule } from '../lib/storage/storage.module.js';
import { AssetModule } from '../module/asset/asset.module.js';
import { HealthModule } from '../module/health/health.module.js';
import { ReliabilityModule } from '../module/reliability/reliability.module.js';

/**
 * Root module of the `worker` process: event consumers, job queue, pipelines, schedulers.
 * Its only HTTP surface is the health endpoints.
 */
@Module({
  imports: [
    AppConfigModule,
    CoreModule,
    PrismaModule,
    RedisModule,
    StorageModule,
    HealthModule,
    AssetModule,
    ReliabilityModule,
  ],
})
export class WorkerModule {}
