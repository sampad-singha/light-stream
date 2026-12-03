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

/** Pipelines that run in production today. Video joins in Task 9, with transcoding. */
export const PRODUCTION_PIPELINES: readonly ProcessingPipeline[] = [
  'document',
  'image',
  'file',
];

/**
 * The steps of each pipeline (plan Task 8, ADR 019):
 *
 * | Pipeline | Steps |
 * |---|---|
 * | document | validation → metadata_extraction → publishing → finalizing |
 * | image | validation → metadata_extraction → image_variants → publishing → finalizing |
 * | file | validation → metadata_extraction → content_scan → publishing → finalizing |
 * | video | validation → metadata_extraction → (Task 9: transcoding…) |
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
        // TODO(Task 9): transcoding, then packaging and thumbnails (Task 10), then finalizing.
        return [this.validation, this.metadata];
    }
  }

  handler(pipeline: ProcessingPipeline): PipelineHandler {
    const steps = this.steps(pipeline);
    return (run) => this.runner.run(steps, run);
  }

  /**
   * The handlers production registers. Video isn't among them until Task 9, so the video
   * queue isn't consumed and its jobs wait.
   */
  registry(): PipelineHandlerRegistry {
    const registry = new PipelineHandlerRegistry();
    for (const pipeline of PRODUCTION_PIPELINES) {
      registry.register(pipeline, this.handler(pipeline));
    }
    return registry;
  }
}
