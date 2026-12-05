import { Injectable } from '@nestjs/common';
import type { ProcessingPipeline } from '../../domain/processing-job.js';
import {
  PipelineHandlerRegistry,
  type PipelineHandler,
} from './pipeline-handlers.js';
import { PipelineRunner } from './pipeline-runner.js';
import type { PipelineStep } from './pipeline-step.js';
import { ContentScanStep } from './steps/content-scan.step.js';
import { FinalizeStep } from './steps/finalize.step.js';
import { ImageVariantsStep } from './steps/image-variants.step.js';
import { MetadataStep } from './steps/metadata.step.js';
import { PublishStep } from './steps/publish.step.js';
import { ValidationStep } from './steps/validation.step.js';
import { PipelineSettings } from './pipeline-settings.js';
import { TranscodingStep } from './video/transcoding.step.js';

/**
 * The steps of each pipeline (plan Task 8, ADR 019):
 *
 * | Pipeline | Steps |
 * |---|---|
 * | document | validation → metadata_extraction → publishing → finalizing |
 * | image | validation → metadata_extraction → image_variants → publishing → finalizing |
 * | file | validation → metadata_extraction → content_scan → publishing → finalizing |
 * | video | validation → metadata_extraction → transcoding, then child jobs, then finalize:
 *   renditions_recorded → master_playlist → poster → thumbnails → finalizing (ADRs 020, 021) |
 */
@Injectable()
export class ProcessingPipelines {
  constructor(
    private readonly runner: PipelineRunner,
    private readonly validation: ValidationStep,
    private readonly metadata: MetadataStep,
    private readonly contentScan: ContentScanStep,
    private readonly imageVariants: ImageVariantsStep,
    private readonly publishing: PublishStep,
    private readonly finalizing: FinalizeStep,
    private readonly transcoding: TranscodingStep,
    private readonly settings: PipelineSettings,
  ) {}

  steps(pipeline: ProcessingPipeline): readonly PipelineStep[] {
    switch (pipeline) {
      case 'document':
        return [
          this.validation,
          this.metadata,
          this.publishing,
          this.finalizing,
        ];
      case 'image':
        return [
          this.validation,
          this.metadata,
          this.imageVariants,
          this.publishing,
          this.finalizing,
        ];
      case 'file':
        return [
          this.validation,
          this.metadata,
          this.contentScan,
          this.publishing,
          this.finalizing,
        ];
      case 'video':
        // Then each rendition and the audio run as child jobs (encode + HLS), and the
        // finalize job carries on (RunVideoFinalize): master playlist, poster, thumbnails,
        // `ready`.
        return [this.validation, this.metadata, this.transcoding];
    }
  }

  handler(pipeline: ProcessingPipeline): PipelineHandler {
    const steps = this.steps(pipeline);
    if (pipeline === 'video') {
      // The job goes on in its child jobs; their finalize job finishes it.
      return async (run) => {
        await this.runner.run(steps, run);
        return 'handed_off';
      };
    }
    return (run) => this.runner.run(steps, run);
  }

  /**
   * The handlers of the switched-on pipelines (`PIPELINE_*_ENABLED`, ADR 021). A switched-off
   * pipeline's jobs wait in their queue. Video is off by default: it is switched on in a test
   * environment first, and in production only after Task 12's end-to-end playback check.
   */
  registry(): PipelineHandlerRegistry {
    const registry = new PipelineHandlerRegistry();
    for (const pipeline of ['document', 'image', 'file', 'video'] as const) {
      if (this.settings.enabled[pipeline]) {
        registry.register(pipeline, this.handler(pipeline));
      }
    }
    return registry;
  }
}
