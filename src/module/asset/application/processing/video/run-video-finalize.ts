import { Injectable, Logger } from '@nestjs/common';
import type { JobRun } from '../../../../../common/jobs/job-queue.port.js';
import { ProcessingJobRepository } from '../../ports/processing-job.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import { PipelineRunner } from '../pipeline-runner.js';
import { RecordRenditionsStep } from './record-renditions.step.js';
import { processingJobIdOf } from './video-jobs.js';

/**
 * A video's finalize job (ADR 020): the queue runs it only once every rendition and the
 * audio succeeded. It continues the processing job's checkpointed steps:
 * renditions_recorded now; HLS packaging, thumbnails and `ready` in Task 10.
 */
@Injectable()
export class RunVideoFinalize {
  private readonly logger = new Logger(RunVideoFinalize.name);

  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly tasks: ProcessingTaskRepository,
    private readonly runner: PipelineRunner,
    private readonly recordRenditions: RecordRenditionsStep,
  ) {}

  async execute(run: JobRun): Promise<void> {
    const jobId = processingJobIdOf(run.payload);
    const job = await this.jobs.findById(jobId);
    if (!job || job.isFinished) return;
    const unfinished = (await this.tasks.listByJob(jobId)).filter(
      (t) => t.status !== 'succeeded',
    );
    if (unfinished.length > 0) {
      // The queue runs this only after its children; the database must agree.
      throw new Error(
        `Job ${jobId} still has unfinished tasks: ${unfinished.map((t) => t.name).join(', ')}`,
      );
    }
    await this.runner.run(
      // TODO(Task 10): HLS packaging, thumbnails, then finalizing (`ready`, job succeeded).
      [this.recordRenditions],
      {
        jobId,
        assetId: job.assetId,
        pipeline: 'video',
        attempt: run.attempt,
        maxAttempts: run.maxAttempts,
        signal: run.signal,
      },
    );
    this.logger.log(`Job ${jobId}: every rendition is done`);
  }
}
