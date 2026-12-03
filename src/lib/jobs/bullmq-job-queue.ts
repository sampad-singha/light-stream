import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  JobQueue,
  type JobQueueName,
  type JobToEnqueue,
} from '../../common/jobs/job-queue.port.js';
import { JobQueueSettings } from './job-queue-settings.js';

/** Name of the retry delay strategy every job uses; the workers implement it. */
export const RETRY_BACKOFF = 'jittered-exponential';

/** The `JobQueue` port on BullMQ (ADR 018). One BullMQ queue per workload queue. */
@Injectable()
export class BullMqJobQueue extends JobQueue implements OnModuleDestroy {
  private readonly queues = new Map<JobQueueName, Queue>();

  constructor(private readonly settings: JobQueueSettings) {
    super();
  }

  async enqueue(job: JobToEnqueue): Promise<void> {
    // BullMQ ignores an add whose jobId it still holds, in any state: a duplicate is a no-op.
    // Attempts and backoff are fixed per job when it is added.
    const added = this.queue(job.queue).add(job.type, job.payload, {
      jobId: job.id,
      attempts: this.settings.queues[job.queue].attempts,
      backoff: { type: RETRY_BACKOFF },
    });
    // BullMQ waits for a first connection indefinitely; the caller must not. If the add lands
    // after the timeout, the retry's add is the no-op.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Could not reach Redis to enqueue job ${job.id} within ${this.settings.enqueueTimeoutMs} ms`,
            ),
          ),
        this.settings.enqueueTimeoutMs,
      );
    });
    added.catch(() => undefined); // reported through the race below, or moot after a timeout
    try {
      await Promise.race([added, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
    this.queues.clear();
  }

  private queue(name: JobQueueName): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, {
        prefix: this.settings.prefix,
        connection: {
          url: this.settings.redisUrl,
          // While Redis is down, fail an enqueue promptly instead of queueing it in memory:
          // the caller (the complete call, an object event) then fails and is retried.
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
        },
      });
      // Connection errors also surface on the failed `add`; don't crash on the event.
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
    return queue;
  }
}
