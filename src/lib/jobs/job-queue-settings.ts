import type { ConfigService } from '@nestjs/config';
import type { JobQueueName } from '../../common/jobs/job-queue.port.js';
import type { RetryBackoff } from '../../common/jobs/retry-backoff.js';
import type { Env } from '../../config/env.schema.js';

export interface QueuePolicy {
  /** Attempts per job, the first one included. */
  attempts: number;
  /** Hard limit per attempt. */
  timeoutMs: number;
  /** Jobs one worker process runs at once. */
  concurrency: number;
}

/** Job queue configuration (ADR 018), from the `JOB_*` variables. */
export abstract class JobQueueSettings {
  redisUrl: string;
  /** Redis key prefix of every queue. */
  prefix: string;
  /** Longest an enqueue waits for Redis. */
  enqueueTimeoutMs: number;
  queues: Readonly<Record<JobQueueName, QueuePolicy>>;
  backoff: RetryBackoff;
  keepCompletedMs: number;
  keepFailedMs: number;
  lockDurationMs: number;
  stalledCheckIntervalMs: number;
  /** Take-overs from dead workers allowed; one more fails the job. */
  maxStalledCount: number;
  abortGraceMs: number;
  shutdownGraceMs: number;
}

export function jobQueueSettingsFromEnv(
  config: ConfigService<Env, true>,
): JobQueueSettings {
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  return {
    redisUrl: get('REDIS_URL'),
    prefix: get('JOB_QUEUE_PREFIX'),
    enqueueTimeoutMs: get('JOB_ENQUEUE_TIMEOUT'),
    queues: {
      video: {
        attempts: get('JOB_VIDEO_ATTEMPTS'),
        timeoutMs: get('JOB_VIDEO_TIMEOUT'),
        concurrency: get('JOB_VIDEO_CONCURRENCY'),
      },
      document: {
        attempts: get('JOB_DOCUMENT_ATTEMPTS'),
        timeoutMs: get('JOB_DOCUMENT_TIMEOUT'),
        concurrency: get('JOB_DOCUMENT_CONCURRENCY'),
      },
      image: {
        attempts: get('JOB_IMAGE_ATTEMPTS'),
        timeoutMs: get('JOB_IMAGE_TIMEOUT'),
        concurrency: get('JOB_IMAGE_CONCURRENCY'),
      },
      maintenance: {
        attempts: get('JOB_MAINTENANCE_ATTEMPTS'),
        timeoutMs: get('JOB_MAINTENANCE_TIMEOUT'),
        concurrency: get('JOB_MAINTENANCE_CONCURRENCY'),
      },
    },
    backoff: {
      baseMs: get('JOB_BACKOFF_BASE'),
      maxMs: get('JOB_BACKOFF_MAX'),
      jitter: get('JOB_BACKOFF_JITTER'),
    },
    keepCompletedMs: get('JOB_KEEP_COMPLETED'),
    keepFailedMs: get('JOB_KEEP_FAILED'),
    lockDurationMs: get('JOB_LOCK_DURATION'),
    stalledCheckIntervalMs: get('JOB_STALLED_CHECK_INTERVAL'),
    maxStalledCount: get('JOB_MAX_STALLED_COUNT'),
    abortGraceMs: get('JOB_ABORT_GRACE'),
    shutdownGraceMs: get('JOB_SHUTDOWN_GRACE'),
  };
}
