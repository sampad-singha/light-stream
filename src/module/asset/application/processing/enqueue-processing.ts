import { Injectable } from '@nestjs/common';
import { JobQueue } from '../../../../common/jobs/job-queue.port.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { PIPELINE_QUEUES } from './processing-queues.js';

/**
 * Puts an asset's processing job on its queue, after the transaction that created it has
 * committed (ADR 018). The queue job's id is the `ProcessingJob` id, so calling this again
 * (a repeated complete call) is a no-op while the queue holds the job.
 *
 * The database decides: only a job that is `queued` there is enqueued. If the process dies
 * between the commit and this call, the job stays `queued` with nothing in the queue; the
 * reconciler (Task 14) finds those. If Redis is down, this throws, so the caller fails and
 * its retry enqueues.
 */
@Injectable()
export class EnqueueProcessing {
  constructor(
    private readonly jobs: ProcessingJobRepository,
    private readonly queue: JobQueue,
  ) {}

  /** Whether a job was handed to the queue (or already there). */
  async execute(assetId: string): Promise<boolean> {
    const latest = (await this.jobs.listByAsset(assetId)).at(-1);
    if (!latest || latest.status !== 'queued') return false;
    await this.queue.enqueue({
      queue: PIPELINE_QUEUES[latest.pipeline],
      id: latest.id,
      type: latest.pipeline,
      payload: { assetId },
    });
    return true;
  }
}
