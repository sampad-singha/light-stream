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
import { WebhooksModule } from '../lib/webhooks/webhooks.module.js';
import { EdgeDenyListModule } from '../lib/edge/edge-deny-list.module.js';
import { LocksModule } from '../lib/locks/locks.module.js';
import { TelemetryModule } from '../lib/telemetry/telemetry.module.js';
import { WorkspaceModule } from '../lib/workspace/workspace.module.js';
import { AssetEventsModule } from '../module/asset/asset-events.module.js';
import { AssetJobsModule } from '../module/asset/asset-jobs.module.js';
import { AssetModule } from '../module/asset/asset.module.js';
import { HealthModule } from '../module/health/health.module.js';
import { WorkerMetricsModule } from '../module/health/metrics-http.modules.js';
import { MaintenanceModule } from '../module/maintenance/maintenance.module.js';
import { OutboxJobsModule } from '../module/outbox/outbox-jobs.module.js';
import { ReliabilityModule } from '../module/reliability/reliability.module.js';

/**
 * Root module of the `worker` process: event consumers, job queue, pipelines, schedulers.
 * Its only HTTP surface is the health endpoints. It alone consumes storage object events
 * (`ObjectEventsModule` + `AssetEventsModule`) and runs the processing pipelines
 * (`AssetJobsModule`, with `MediaModule` and `FfmpegModule`), and sends webhooks to Main
 * (`WebhooksModule` + `OutboxJobsModule`), and deletes and collects assets
 * (`AssetMaintenanceJobsModule`, blocking them at the edge through `EdgeDenyListModule`). Its
 * readiness includes ffprobe. Its maintenance scheduler (`MaintenanceModule`, with
 * `LocksModule`) sweeps, reconciles and purges (ADR 025). Its health port also serves
 * `/metrics` (`TelemetryModule`, `WorkerMetricsModule`; ADR 026).
 */
@Module({
  imports: [
    AppConfigModule,
    CoreModule,
    TelemetryModule.forRoot('worker'),
    PrismaModule,
    RedisModule,
    StorageModule,
    ObjectEventsModule,
    JobsModule,
    MediaModule,
    FfmpegModule,
    WorkspaceModule,
    WebhooksModule,
    EdgeDenyListModule,
    LocksModule,
    HealthModule,
    WorkerMetricsModule,
    AssetModule,
    ReliabilityModule,
    AssetEventsModule,
    AssetJobsModule,
    OutboxJobsModule,
    MaintenanceModule,
  ],
})
export class WorkerModule {}
