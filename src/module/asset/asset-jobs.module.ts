import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetModule } from './asset.module.js';
import { PipelineHandlers } from './application/processing/pipeline-handlers.js';
import { PipelineRunner } from './application/processing/pipeline-runner.js';
import { PipelineSettings } from './application/processing/pipeline-settings.js';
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
import { pipelineSettingsFromEnv } from './infrastructure/pipeline-settings.from-env.js';
import {
  ProcessingJobConsumer,
  ProcessingJobConsumerSettings,
} from './interfaces/jobs/processing-job.consumer.js';

/**
 * The processing pipelines and their job consumers (ADR 018, 019). Imported by
 * `WorkerModule` only, like `AssetEventsModule`. Needs `JobWorkers` (`JobsModule`) and the
 * media ports (`MediaModule`, `FfmpegModule`), all global and worker only.
 *
 * Production registers the document, image and file pipelines; video waits for Task 9.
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
    ValidationStep,
    MetadataStep,
    ContentScanStep,
    ImageVariantsStep,
    PublishStep,
    FinalizeStep,
    PipelineRunner,
    ProcessingPipelines,
    {
      provide: PipelineHandlers,
      inject: [ProcessingPipelines],
      useFactory: (pipelines: ProcessingPipelines) => pipelines.registry(),
    },
    RunProcessingJob,
    RecordProcessingFailure,
    ReleaseProcessingJob,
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
