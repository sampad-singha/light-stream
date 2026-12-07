import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { FlowProducer, Queue, type FlowJob } from 'bullmq';
import {
  JobQueue,
  type JobFlow,
  type JobQueueName,
  type JobToEnqueue,
  type QueueStats,
} from '../../common/jobs/job-queue.port.js';
import { RequestContext } from '../../common/request-context/request-context.js';
import { Tracing } from '../../common/telemetry/tracing.port.js';
import { JobQueueSettings } from './job-queue-settings.js';

/** Name of the retry delay strategy every job uses; the workers implement it. */
export const RETRY_BACKOFF = 'jittered-exponential';

/** Key of a job's own timeout in its BullMQ data; never part of the payload consumers see. */
export const TIMEOUT_KEY = '_timeoutMs';
/** The enqueuer's trace context (W3C carrier), so the job continues its trace (ADR 026 §2). */
export const TRACE_KEY = '_trace';
/** The correlation id of the request that enqueued the job, for the job's logs. */
export const CORRELATION_KEY = '_correlationId';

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

  constructor(
    private readonly settings: JobQueueSettings,
    private readonly tracing: Tracing,
  ) {
    super();
  }

  async enqueue(job: JobToEnqueue): Promise<void> {
    // BullMQ ignores an add whose jobId it still holds, in any state: a duplicate is a no-op
    // (the job keeps the trace of its first add). Attempts and backoff are fixed per job.
    await this.producerSpan(job, () =>
      this.withinTimeout(
        job.id,
        this.queue(job.queue).add(job.type, this.data(job), this.options(job)),
      ),
    );
  }

  async enqueueFlow(flow: JobFlow): Promise<void> {
    // BullMQ flows: the parent waits in "waiting-children" until every child completes. A child
    // that fails for good moves the parent to failed (failParentOnFailure). Ids it still holds
    // are not added again.
    const node = (job: JobToEnqueue): FlowJob => ({
      name: job.type,
      queueName: job.queue,
      data: this.data(job),
      opts: this.options(job),
    });
    await this.producerSpan(flow.parent, () =>
      this.withinTimeout(
        flow.parent.id,
        this.flowProducer().add({
          ...node(flow.parent),
          children: flow.children.map((child) => ({
            ...node(child),
            opts: { ...this.options(child), failParentOnFailure: true },
          })),
        }),
      ),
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

  async stats(name: JobQueueName): Promise<QueueStats> {
    const queue = this.queue(name);
    let stats: QueueStats | undefined;
    await this.withinTimeout(
      `stats:${name}`,
      (async () => {
        const counts = await queue.getJobCounts(
          'waiting',
          'prioritized',
          'active',
          'delayed',
          'failed',
        );
        // Oldest first: a list's tail is the next job a worker takes.
        const [oldest] = await queue.getJobs(['waiting'], 0, 0, true);
        const since = oldest
          ? Math.max(oldest.timestamp, oldest.processedOn ?? 0)
          : undefined;
        stats = {
          queue: name,
          waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
          oldestWaitingSince: since === undefined ? null : new Date(since),
        };
      })(),
    );
    return stats!;
  }

  /** A producer span around the add: the job's data carries it as the consumer's parent. */
  private producerSpan(job: JobToEnqueue, add: () => Promise<void>) {
    return this.tracing.inSpan(
      `enqueue ${job.queue}`,
      {
        kind: 'producer',
        attributes: {
          'messaging.system': 'bullmq',
          'messaging.destination.name': job.queue,
          'messaging.message.id': job.id,
          'job.type': job.type,
        },
      },
      add,
    );
  }

  /** The payload, plus the job's own timeout, trace context and correlation id. */
  private data(job: JobToEnqueue): Record<string, unknown> {
    const data: Record<string, unknown> = { ...job.payload };
    if (job.timeoutMs !== undefined) data[TIMEOUT_KEY] = job.timeoutMs;
    const trace = this.tracing.currentCarrier();
    if (trace.traceparent) data[TRACE_KEY] = trace;
    const correlationId = RequestContext.correlationId();
    if (correlationId) data[CORRELATION_KEY] = correlationId;
    return data;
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
