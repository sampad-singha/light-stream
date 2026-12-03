import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';

/**
 * In the finalize job, once every child succeeded: the renditions' facts (size, frame rate,
 * measured average and peak bitrate for the master playlist) and whether there is an audio
 * track, into the asset's metadata, and the job's progress to 100.
 */
@Injectable()
export class RecordRenditionsStep implements PipelineStep {
  readonly name = STEPS.renditionsRecorded;

  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly clock: Clock,
  ) {}

  async run({ run }: StepContext): Promise<StepCommit> {
    const tasks = await this.tasks.listByJob(run.jobId);
    const renditions = tasks
      .filter((t) => t.kind === 'rendition')
      .map((t) => ({
        name: t.name,
        width: t.result?.width,
        height: t.result?.height,
        frameRate: t.result?.frameRate,
        averageBitrate: t.result?.averageBitrate,
        peakBitrate: t.result?.peakBitrate,
      }));
    const audio = tasks.some((t) => t.kind === 'audio');
    return async (asset) => {
      asset.recordMetadata({ renditions, audioTrack: audio }, this.clock.now());
      await this.tasks.refreshJobProgress(run.jobId);
    };
  }
}
