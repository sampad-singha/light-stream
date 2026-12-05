import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { FlowProducer, Queue, type FlowJob } from 'bullmq';
import {
  JobQueue,
  type JobFlow,
  type JobQueueName,
  type JobToEnqueue,
} from '../../common/jobs/job-queue.port.js';
import { JobQueueSettings } from './job-queue-settings.js';

/** Name of the retry delay strategy every job uses; the workers implement it. */
export const RETRY_BACKOFF = 'jittered-exponential';

/** Key of a job's own timeout in its BullMQ data; never part of the payload consumers see. */
export const TIMEOUT_KEY = '_timeoutMs';

/** BullMQ states in which a job will still run. */
const LIVE_STATES = new Set([
  'waiting',
  'delayed',
  'active',
  'prioritized',
  'waiting-children',
]);

/** The `JobQueue` port on BullMQ (ADR 018). One BullMQ queue per workload queue. */
@Injectable()
export class BullMqJobQueue extends JobQueue implements OnModuleDestroy {
  private readonly queues = new Map<JobQueueName, Queue>();
  private flows: FlowProducer | undefined;

  constructor(private readonly settings: JobQueueSettings) {
    super();
  }

  async enqueue(job: JobToEnqueue): Promise<void> {
    // BullMQ ignores an add whose jobId it still holds, in any state: a duplicate is a no-op.
    // Attempts and backoff are fixed per job when it is added.
    await this.withinTimeout(
      job.id,
      this.queue(job.queue).add(job.type, data(job), this.options(job)),
    );
  }

  async enqueueFlow(flow: JobFlow): Promise<void> {
    // BullMQ flows: the parent waits in "waiting-children" until every child completes. A child
    // that fails for good moves the parent to failed (failParentOnFailure). Ids it still holds
    // are not added again.
    const node = (job: JobToEnqueue): FlowJob => ({
      name: job.type,
      queueName: job.queue,
      data: data(job),
      opts: this.options(job),
    });
    await this.withinTimeout(
      flow.parent.id,
      this.flowProducer().add({
        ...node(flow.parent),
        children: flow.children.map((child) => ({
          ...node(child),
          opts: { ...this.options(child), failParentOnFailure: true },
        })),
      }),
    );
  }

  async isLive(queue: JobQueueName, id: string): Promise<boolean> {
    let state = '';
    await this.withinTimeout(
      id,
      this.queue(queue)
        .getJobState(id)
        .then((s) => {
          state = s;
        }),
    );
    return LIVE_STATES.has(state);
  }

  async requeue(job: JobToEnqueue): Promise<void> {
    const existing = await this.queue(job.queue).getJob(job.id);
    if (existing) {
      const state = await existing.getState();
      if (LIVE_STATES.has(state)) return;
      await existing.remove();
    }
    await this.enqueue(job);
  }

  /** Attempts and backoff are fixed per job when it is added. */
  private options(job: JobToEnqueue) {
    return {
      jobId: job.id,
      attempts: this.settings.queues[job.queue].attempts,
      backoff: { type: RETRY_BACKOFF },
    };
  }

  /**
   * BullMQ waits for a first connection indefinitely; the caller must not. If the add lands
   * after the timeout, the retry's add is the no-op.
   */
  private async withinTimeout(
    id: string,
    added: Promise<unknown>,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Could not reach Redis to enqueue job ${id} within ${this.settings.enqueueTimeoutMs} ms`,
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
    await Promise.all([
      ...[...this.queues.values()].map((queue) => queue.close()),
      this.flows?.close(),
    ]);
    this.queues.clear();
    this.flows = undefined;
  }

  private flowProducer(): FlowProducer {
    this.flows ??= new FlowProducer({
      prefix: this.settings.prefix,
      connection: this.connection(),
    });
    return this.flows;
  }

  private connection() {
    return {
      url: this.settings.redisUrl,
      // While Redis is down, fail an enqueue promptly instead of queueing it in memory:
      // the caller (the complete call, an object event) then fails and is retried.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    };
  }

  private queue(name: JobQueueName): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, {
        prefix: this.settings.prefix,
        connection: this.connection(),
      });
      // Connection errors also surface on the failed `add`; don't crash on the event.
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
    return queue;
  }
}

/** The payload, plus the job's own timeout when it has one. */
function data(job: JobToEnqueue): Record<string, unknown> {
  return job.timeoutMs === undefined
    ? { ...job.payload }
    : { ...job.payload, [TIMEOUT_KEY]: job.timeoutMs };
}
