import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetModule } from './asset.module.js';
import { PipelineHandlers } from './application/processing/pipeline-handlers.js';
import { ProcessingMetrics } from './application/processing/processing-metrics.js';
import { PipelineRunner } from './application/processing/pipeline-runner.js';
import { PipelineSettings } from './application/processing/pipeline-settings.js';
import { ProcessingCancellation } from './application/processing/processing-cancellation.js';
import { ProcessingPipelines } from './application/processing/processing-pipelines.js';
import {
  RecordProcessingFailure,
  ReleaseProcessingJob,
} from './application/processing/record-processing-outcome.js';
import { RunProcessingJob } from './application/processing/run-processing-job.js';
import { ContentScanStep } from './application/processing/steps/content-scan.step.js';
import { FinalizeStep } from './application/processing/steps/finalize.step.js';
import { ImageVariantsStep } from './application/processing/steps/image-variants.step.js';
import { MetadataStep } from './application/processing/steps/metadata.step.js';
import { PublishStep } from './application/processing/steps/publish.step.js';
import { ValidationStep } from './application/processing/steps/validation.step.js';
import { RecordRenditionsStep } from './application/processing/video/record-renditions.step.js';
import { RecordTaskFailure } from './application/processing/video/record-task-outcome.js';
import { RunVideoFinalize } from './application/processing/video/run-video-finalize.js';
import { RunVideoTask } from './application/processing/video/run-video-task.js';
import { MasterPlaylistStep } from './application/processing/video/master-playlist.step.js';
import { PosterStep } from './application/processing/video/poster.step.js';
import { ThumbnailsStep } from './application/processing/video/thumbnails.step.js';
import { TranscodingStep } from './application/processing/video/transcoding.step.js';
import { VideoSettings } from './application/processing/video/video-settings.js';
import { pipelineSettingsFromEnv } from './infrastructure/pipeline-settings.from-env.js';
import { videoSettingsFromEnv } from './infrastructure/video-settings.from-env.js';
import {
  ProcessingJobConsumer,
  ProcessingJobConsumerSettings,
} from './interfaces/jobs/processing-job.consumer.js';

/**
 * The processing pipelines and their job consumers (ADR 018, 019). Imported by
 * `WorkerModule` only, like `AssetEventsModule`. Needs `JobWorkers` (`JobsModule`), the
 * media ports (`MediaModule`, `FfmpegModule`) and `Workspaces` (`WorkspaceModule`), all
 * global and worker only.
 *
 * Each pipeline runs only when its `PIPELINE_*_ENABLED` flag is on; video is off by default
 * (ADR 021).
 */
@Module({
  imports: [AssetModule],
  providers: [
    {
      provide: PipelineSettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        pipelineSettingsFromEnv(config),
    },
    {
      provide: VideoSettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        videoSettingsFromEnv(config),
    },
    ValidationStep,
    MetadataStep,
    ContentScanStep,
    ImageVariantsStep,
    PublishStep,
    FinalizeStep,
    TranscodingStep,
    RecordRenditionsStep,
    MasterPlaylistStep,
    PosterStep,
    ThumbnailsStep,
    PipelineRunner,
    ProcessingCancellation,
    ProcessingMetrics,
    ProcessingPipelines,
    {
      provide: PipelineHandlers,
      inject: [ProcessingPipelines],
      useFactory: (pipelines: ProcessingPipelines) => pipelines.registry(),
    },
    RunProcessingJob,
    RecordProcessingFailure,
    ReleaseProcessingJob,
    RunVideoTask,
    RecordTaskFailure,
    RunVideoFinalize,
    ProcessingJobConsumer,
    {
      provide: ProcessingJobConsumerSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): ProcessingJobConsumerSettings => ({
        enabled: config.get('JOB_CONSUMERS_ENABLED', { infer: true }),
      }),
    },
  ],
  exports: [ProcessingJobConsumer, ProcessingPipelines],
})
export class AssetJobsModule {}
