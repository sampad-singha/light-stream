import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import type { JobRun } from '../../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../../common/transaction/transaction-runner.js';
import { ProcessingJobRepository } from '../../ports/processing-job.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import { PipelineRunner } from '../pipeline-runner.js';
import { ProcessingMetrics } from '../processing-metrics.js';
import { FinalizeStep } from '../steps/finalize.step.js';
import { MasterPlaylistStep } from './master-playlist.step.js';
import { PosterStep } from './poster.step.js';
import { RecordRenditionsStep } from './record-renditions.step.js';
import { ThumbnailsStep } from './thumbnails.step.js';
import { processingJobIdOf } from './video-jobs.js';

/**
 * A video's finalize job (ADRs 020, 021): the queue runs it only once every rendition and
 * the audio succeeded. It continues the processing job's checkpointed steps:
 * renditions_recorded → master_playlist → poster → thumbnails → finalizing (`ready`), then
 * marks the job `succeeded`. A retry after a crash resumes at the first step not done, so
 * no output is written twice and the ready event is written once.
 */
@Injectable()
export class RunVideoFinalize {
  private readonly logger = new Logger(RunVideoFinalize.name);

  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly tasks: ProcessingTaskRepository,
    private readonly runner: PipelineRunner,
    private readonly recordRenditions: RecordRenditionsStep,
    private readonly masterPlaylist: MasterPlaylistStep,
    private readonly poster: PosterStep,
    private readonly thumbnails: ThumbnailsStep,
    private readonly finalizing: FinalizeStep,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
    private readonly metrics: ProcessingMetrics,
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
      [
        this.recordRenditions,
        this.masterPlaylist,
        this.poster,
        this.thumbnails,
        this.finalizing,
      ],
      {
        jobId,
        assetId: job.assetId,
        pipeline: 'video',
        attempt: run.attempt,
        maxAttempts: run.maxAttempts,
        signal: run.signal,
      },
    );
    const succeeded = await this.transaction.run(async () => {
      const current = await this.jobs.findById(jobId);
      if (current?.status !== 'running') return false;
      current.succeed(this.clock.now());
      await this.jobs.save(current);
      return true;
    });
    if (succeeded) this.metrics.jobSucceeded('video');
    this.logger.log(`Job ${jobId}: the video is ready`);
  }
}
