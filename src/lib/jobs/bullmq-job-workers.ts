import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  DelayedError,
  UnrecoverableError,
  WaitingError,
  Worker,
  type Job,
} from 'bullmq';
import {
  JobDeferral,
  JobInterruptedError,
  WorkerShutdownError,
  isPermanentFailure,
} from '../../common/jobs/job-errors.js';
import {
  JobWorkers,
  type JobConsumer,
  type JobConsumption,
  type JobInfo,
  type JobPayload,
  type JobQueueName,
} from '../../common/jobs/job-queue.port.js';
import { retryDelayMs } from '../../common/jobs/retry-backoff.js';
import { runAbortable } from '../../common/jobs/run-abortable.js';
import { RequestContext } from '../../common/request-context/request-context.js';
import { carrierFrom, Tracing } from '../../common/telemetry/tracing.port.js';
import { CORRELATION_KEY, TIMEOUT_KEY, TRACE_KEY } from './bullmq-job-queue.js';
import { JobQueueSettings } from './job-queue-settings.js';

/** BullMQ's own reason when it fails a job taken over from dead workers too often. */
const STALLED_LIMIT = 'job stalled more than allowable limit';

/** The `JobWorkers` port on BullMQ (ADR 018). */
@Injectable()
export class BullMqJobWorkers extends JobWorkers implements OnModuleDestroy {
  private readonly consumptions = new Set<BullMqConsumption>();

  constructor(
    private readonly settings: JobQueueSettings,
    private readonly tracing: Tracing,
  ) {
    super();
  }

  consume(queue: JobQueueName, consumer: JobConsumer): JobConsumption {
    const consumption = new BullMqConsumption(
      queue,
      consumer,
      this.settings,
      this.tracing,
    );
    this.consumptions.add(consumption);
    return {
      close: async () => {
        await consumption.close();
        this.consumptions.delete(consumption);
      },
    };
  }

  /** Backstop: whoever started a consumption normally closes it before this runs. */
  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.consumptions].map((c) => c.close()));
    this.consumptions.clear();
  }
}

/**
 * One BullMQ worker running one consumer. Beyond what BullMQ does itself (retries with the
 * delay below, re-queueing jobs whose worker died once their lock expires), it:
 *
 * - times each attempt out and aborts its work (BullMQ has no job timeout);
 * - fails a job on the first attempt when its error is permanent (`isPermanentFailure`);
 * - puts a job back after a delay, without using an attempt, when its consumer defers it;
 * - uses a job's own timeout when it has one (a video's renditions, ADR 020);
 * - tells the consumer about a failure before BullMQ records it, so the database is
 *   updated first;
 * - gives up on a job interrupted more than `maxStalledCount` times, database first too;
 * - on shutdown, lets running jobs finish within the grace, then stops them and puts them
 *   back in the queue without using an attempt;
 * - runs each attempt in a consumer span continuing the enqueuer's trace, with the job's
 *   correlation id, asset id and job id in the request context, for its logs (ADR 026).
 */
class BullMqConsumption {
  private readonly logger: Logger;
  private readonly worker: Worker;
  private readonly shutdown = new AbortController();
  /** Jobs whose final failure was reported from `process`, so the `failed` event skips them. */
  private readonly reportedFinal = new Set<string>();
  private lastError: string | undefined;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly queue: JobQueueName,
    private readonly consumer: JobConsumer,
    private readonly settings: JobQueueSettings,
    private readonly tracing: Tracing,
  ) {
    this.logger = new Logger(`JobWorker:${queue}`);
    const policy = settings.queues[queue];
    this.worker = new Worker(
      queue,
      // Three parameters, so BullMQ passes its cancellation signal too.
      (job: Job, token?: string, signal?: AbortSignal) =>
        this.process(job, token, signal),
      {
        prefix: settings.prefix,
        connection: { url: settings.redisUrl },
        concurrency: policy.concurrency,
        lockDuration: settings.lockDurationMs,
        stalledInterval: settings.stalledCheckIntervalMs,
        // `process` fails a job interrupted too often itself, database first. BullMQ's own
        // limit sits one higher, a backstop that the `failed` event reports.
        maxStalledCount: settings.maxStalledCount + 1,
        removeOnComplete: { age: Math.ceil(settings.keepCompletedMs / 1000) },
        removeOnFail: { age: Math.ceil(settings.keepFailedMs / 1000) },
        // Jobs are added with backoff type RETRY_BACKOFF, which BullMQ resolves to this.
        settings: {
          backoffStrategy: (failedAttempts: number) =>
            retryDelayMs(failedAttempts, settings.backoff),
        },
      },
    );
    this.worker.on('failed', (job, error) => void this.onFailed(job, error));
    this.worker.on('error', (error) => this.onError(error));
    this.logger.log(
      `Consuming (concurrency ${policy.concurrency}, ${policy.attempts} attempts, timeout ${policy.timeoutMs} ms)`,
    );
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const grace = setTimeout(
        () => this.shutdown.abort(new WorkerShutdownError()),
        this.settings.shutdownGraceMs,
      );
      try {
        await this.worker.close();
      } finally {
        clearTimeout(grace);
      }
    })();
    return this.closing;
  }

  /** One attempt, in the job's own request context (logs: correlationId, assetId, jobId). */
  private process(
    job: Job,
    token: string | undefined,
    cancel: AbortSignal | undefined,
  ): Promise<void> {
    const data = (job.data ?? {}) as Record<string, unknown>;
    const correlationId = data[CORRELATION_KEY];
    const assetId = data.assetId;
    return RequestContext.run(
      {
        ...(typeof correlationId === 'string' ? { correlationId } : {}),
        ...(typeof assetId === 'string' ? { assetId } : {}),
        jobId: job.id!,
      },
      () => this.attempt(job, token, cancel),
    );
  }

  private async attempt(
    job: Job,
    token: string | undefined,
    cancel: AbortSignal | undefined,
  ): Promise<void> {
    const info = this.info(job, job.attemptsMade + 1);

    if (job.stalledCounter > this.settings.maxStalledCount) {
      const error = new JobInterruptedError(job.stalledCounter);
      await this.report(info, error, true);
      throw new UnrecoverableError(error.message);
    }

    try {
      await this.inConsumerSpan(job, info, () =>
        runAbortable((signal) => this.consumer.run({ ...info, signal }), {
          timeoutMs:
            ownTimeout(job) ?? this.settings.queues[this.queue].timeoutMs,
          graceMs: this.settings.abortGraceMs,
          signals: cancel
            ? [this.shutdown.signal, cancel]
            : [this.shutdown.signal],
          onAbandoned: (reason) =>
            this.logger.error(
              `Job ${job.id} did not stop within ${this.settings.abortGraceMs} ms of being aborted (${describe(reason)}); it may still be running`,
            ),
        }),
      );
    } catch (error) {
      if (error instanceof JobDeferral && token) {
        // Not now (e.g. not enough disk): back in the queue after the delay, attempt unused.
        await job.moveToDelayed(Date.now() + error.delayMs, token);
        this.logger.log(
          `Job ${job.id} deferred for ${error.delayMs} ms: ${error.message}`,
        );
        throw new DelayedError();
      }
      if (error instanceof WorkerShutdownError && token) {
        await this.consumer
          .released(info)
          .catch((e: unknown) =>
            this.logger.error(
              `Recording the release of job ${job.id} failed: ${describe(e)}`,
            ),
          );
        await job.moveToWait(token);
        this.logger.log(`Job ${job.id} handed back to the queue on shutdown`);
        throw new WaitingError();
      }
      // A permanent failure (the file itself is the problem) gets no retry: BullMQ's
      // unrecoverable error fails the job on this attempt.
      const permanent = isPermanentFailure(error);
      await this.report(
        info,
        error,
        permanent || info.attempt >= info.maxAttempts,
      );
      if (permanent) throw new UnrecoverableError(describe(error));
      throw error;
    }
  }

  /**
   * Runs the attempt in a consumer span whose parent is the enqueuer's context (the job's
   * `_trace`). A deferral or a shutdown hand-back ends the span without an error.
   */
  private async inConsumerSpan(
    job: Job,
    info: JobInfo,
    work: () => Promise<void>,
  ): Promise<void> {
    const outcome = await this.tracing.inSpan(
      `process ${this.queue} ${job.name}`,
      {
        kind: 'consumer',
        parent:
          carrierFrom(
            (job.data as Record<string, unknown> | undefined)?.[TRACE_KEY],
          ) ?? null,
        attributes: {
          'messaging.system': 'bullmq',
          'messaging.destination.name': this.queue,
          'messaging.message.id': info.id,
          'job.type': info.type,
          'job.attempt': info.attempt,
          'asset.id':
            typeof info.payload.assetId === 'string'
              ? info.payload.assetId
              : undefined,
        },
      },
      async (span) => {
        try {
          await work();
          return undefined;
        } catch (error) {
          if (error instanceof JobDeferral) {
            span.setAttribute('job.outcome', 'deferred');
            return { error };
          }
          if (error instanceof WorkerShutdownError) {
            span.setAttribute('job.outcome', 'released');
            return { error };
          }
          throw error;
        }
      },
    );
    if (outcome) throw outcome.error;
  }

  /** Tells the consumer about a failed attempt. Never throws: BullMQ still records it. */
  private async report(
    info: JobInfo,
    error: unknown,
    final: boolean,
  ): Promise<void> {
    try {
      await this.consumer.failed(info, { error, final });
      if (final) this.reportedFinal.add(info.id);
    } catch (e) {
      this.logger.error(
        `Recording the failure of job ${info.id} failed: ${describe(e)}`,
      );
    }
  }

  /**
   * Final failures `process` didn't report (BullMQ failed the job without running it, or
   * the report itself failed): report them now, after BullMQ recorded them.
   */
  private async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (!job?.id || !job.finishedOn) return; // undefined, or an attempt that will be retried
    if (this.reportedFinal.delete(job.id)) return;
    const reason =
      error.message === STALLED_LIMIT
        ? new JobInterruptedError(job.stalledCounter)
        : error;
    await this.report(
      this.info(job, Math.max(1, job.attemptsMade)),
      reason,
      true,
    );
    this.reportedFinal.delete(job.id);
  }

  /** Connection errors repeat while Redis is down: log each distinct one once. */
  private onError(error: Error): void {
    if (error.message === this.lastError) return;
    this.lastError = error.message;
    this.logger.warn(`Queue worker error: ${error.message}`);
  }

  private info(job: Job, attempt: number): JobInfo {
    return {
      id: job.id!,
      queue: this.queue,
      type: job.name,
      payload: payloadOf(job),
      attempt,
      maxAttempts: job.opts.attempts ?? 1,
    };
  }
}

/** The job's data without the adapter's own keys. */
function payloadOf(job: Job): JobPayload {
  const {
    [TIMEOUT_KEY]: _timeout,
    [TRACE_KEY]: _trace,
    [CORRELATION_KEY]: _correlationId,
    ...payload
  } = (job.data ?? {}) as Record<string, unknown>;
  return payload;
}

function ownTimeout(job: Job): number | undefined {
  const value = (job.data as Record<string, unknown> | undefined)?.[
    TIMEOUT_KEY
  ];
  return typeof value === 'number' && value > 0 ? value : undefined;
}

function describe(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
