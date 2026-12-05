import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { isPermanentFailure } from '../../../../common/jobs/job-errors.js';
import {
  JobWorkers,
  type JobConsumer,
  type JobConsumption,
  type JobQueueName,
} from '../../../../common/jobs/job-queue.port.js';
import { PipelineHandlers } from '../../application/processing/pipeline-handlers.js';
import {
  PROCESSING_QUEUES,
  pipelinesOn,
  processingErrorCode,
} from '../../application/processing/processing-queues.js';
import {
  RecordProcessingFailure,
  ReleaseProcessingJob,
} from '../../application/processing/record-processing-outcome.js';
import { RunProcessingJob } from '../../application/processing/run-processing-job.js';
import { RecordTaskFailure } from '../../application/processing/video/record-task-outcome.js';
import { RunVideoFinalize } from '../../application/processing/video/run-video-finalize.js';
import { RunVideoTask } from '../../application/processing/video/run-video-task.js';
import {
  VIDEO_JOB_TYPES,
  isVideoTaskJob,
  processingJobIdOf,
} from '../../application/processing/video/video-jobs.js';

export abstract class ProcessingJobConsumerSettings {
  /** `JOB_CONSUMERS_ENABLED`. */
  enabled: boolean;
}

/**
 * Consumes the processing queues in the worker (ADR 018). A queue is consumed only once
 * every pipeline routed to it has a handler; until then (before Task 8) its jobs wait.
 *
 * Stops in `onModuleDestroy`, which Nest runs before the global modules' (Prisma, Redis),
 * so running jobs still have the database while they finish or are handed back.
 */
@Injectable()
export class ProcessingJobConsumer
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ProcessingJobConsumer.name);
  private consumptions: JobConsumption[] = [];
  private readonly consumer: JobConsumer = {
    // A pipeline's own job, or one of a video's child jobs (ADR 020).
    run: (job) => {
      if (isVideoTaskJob(job.type)) return this.runTask.execute(job);
      if (job.type === VIDEO_JOB_TYPES.finalize) {
        return this.runFinalize.execute(job);
      }
      return this.runJob.execute(job);
    },
    failed: async (job, failure) => {
      const outcome = isVideoTaskJob(job.type)
        ? await this.taskFailure.execute(job.id, failure)
        : job.type === VIDEO_JOB_TYPES.finalize
          ? failure.final
            ? await this.recordFailure.record(
                processingJobIdOf(job.payload),
                failure,
              )
            : {
                kind: 'retrying' as const,
                errorCode: processingErrorCode(failure.error),
              }
          : await this.recordFailure.execute(job, failure);
      const why =
        failure.error instanceof Error
          ? failure.error.message
          : String(failure.error);
      if (outcome.kind === 'retrying') {
        this.logger.warn(
          `Job ${job.id} (${job.type}) attempt ${job.attempt}/${job.maxAttempts} failed with ${outcome.errorCode}: ${why}; it will be retried`,
        );
      } else if (
        outcome.kind === 'failed' &&
        isPermanentFailure(failure.error)
      ) {
        // The file's fault, not the service's: no retry, and nothing for operators to fix.
        this.logger.warn(
          `Job ${job.id} (${job.type}) rejected the file with ${outcome.errorCode}: ${why}; asset ${outcome.assetId} is failed`,
        );
      } else if (outcome.kind === 'failed') {
        this.logger.error(
          `Job ${job.id} (${job.type}) failed for good with ${outcome.errorCode}: ${why}; asset ${outcome.assetId} is failed`,
        );
      }
    },
    released: async (job) => {
      if (isVideoTaskJob(job.type)) return this.taskFailure.release(job.id);
      // A finalize job changes nothing until its commit: nothing to undo.
      if (job.type === VIDEO_JOB_TYPES.finalize) return;
      return this.release.execute(job.id);
    },
  };

  constructor(
    private readonly workers: JobWorkers,
    private readonly handlers: PipelineHandlers,
    private readonly runJob: RunProcessingJob,
    private readonly recordFailure: RecordProcessingFailure,
    private readonly release: ReleaseProcessingJob,
    private readonly runTask: RunVideoTask,
    private readonly taskFailure: RecordTaskFailure,
    private readonly runFinalize: RunVideoFinalize,
    private readonly settings: ProcessingJobConsumerSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.settings.enabled) {
      this.logger.log('Processing job consumers are off');
      return;
    }
    this.start();
  }

  /** Starts consuming every queue with a switched-on pipeline. Returns those queues. */
  start(): JobQueueName[] {
    if (this.consumptions.length > 0) return [];
    const started: JobQueueName[] = [];
    for (const queue of PROCESSING_QUEUES) {
      const pipelines = pipelinesOn(queue);
      const off = pipelines.filter((p) => !this.handlers.get(p));
      if (off.length === pipelines.length) {
        this.logger.log(
          `Not consuming the ${queue} queue: ${off.join(', ')} switched off, so its jobs wait`,
        );
        continue;
      }
      if (off.length > 0) {
        this.logger.log(
          `Consuming the ${queue} queue; ${off.join(', ')} switched off, so those jobs wait`,
        );
      }
      this.consumptions.push(this.workers.consume(queue, this.consumer));
      started.push(queue);
    }
    return started;
  }

  async stop(): Promise<void> {
    const running = this.consumptions;
    this.consumptions = [];
    await Promise.all(running.map((consumption) => consumption.close()));
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }
}
