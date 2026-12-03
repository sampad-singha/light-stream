import { Module } from '@nestjs/common';
import { CoreModule } from '../common/core.module.js';
import { AppConfigModule } from '../config/config.module.js';
import { PrismaModule } from '../lib/database/prisma.module.js';
import { FfmpegModule } from '../lib/ffmpeg/ffmpeg.module.js';
import { JobsModule } from '../lib/jobs/jobs.module.js';
import { MediaModule } from '../lib/media/media.module.js';
import { ObjectEventsModule } from '../lib/object-events/object-events.module.js';
import { RedisModule } from '../lib/redis/redis.module.js';
import { StorageModule } from '../lib/storage/storage.module.js';
import { WorkspaceModule } from '../lib/workspace/workspace.module.js';
import { AssetEventsModule } from '../module/asset/asset-events.module.js';
import { AssetJobsModule } from '../module/asset/asset-jobs.module.js';
import { AssetModule } from '../module/asset/asset.module.js';
import { HealthModule } from '../module/health/health.module.js';
import { ReliabilityModule } from '../module/reliability/reliability.module.js';

/**
 * Root module of the `worker` process: event consumers, job queue, pipelines, schedulers.
 * Its only HTTP surface is the health endpoints. It alone consumes storage object events
 * (`ObjectEventsModule` + `AssetEventsModule`) and runs the processing pipelines
 * (`AssetJobsModule`, with `MediaModule` and `FfmpegModule`). Its readiness includes ffprobe.
 */
@Module({
  imports: [
    AppConfigModule,
    CoreModule,
    PrismaModule,
    RedisModule,
    StorageModule,
    ObjectEventsModule,
    JobsModule,
    MediaModule,
    FfmpegModule,
    WorkspaceModule,
    HealthModule,
    AssetModule,
    ReliabilityModule,
    AssetEventsModule,
    AssetJobsModule,
  ],
})
export class WorkerModule {}
