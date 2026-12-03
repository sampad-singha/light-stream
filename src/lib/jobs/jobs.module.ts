import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobQueue, JobWorkers } from '../../common/jobs/job-queue.port.js';
import type { Env } from '../../config/env.schema.js';
import { BullMqJobQueue } from './bullmq-job-queue.js';
import { BullMqJobWorkers } from './bullmq-job-workers.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from './job-queue-settings.js';
import { RedisMemoryPolicyCheck } from './redis-memory-policy.check.js';

/**
 * The job queue on BullMQ + Redis (ADR 018). Imported by both runtimes: the api enqueues,
 * the worker enqueues and consumes. Nothing consumes until a worker-only module calls
 * `JobWorkers.consume`.
 */
@Global()
@Module({
  providers: [
    {
      provide: JobQueueSettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        jobQueueSettingsFromEnv(config),
    },
    { provide: JobQueue, useClass: BullMqJobQueue },
    { provide: JobWorkers, useClass: BullMqJobWorkers },
    RedisMemoryPolicyCheck,
  ],
  exports: [JobQueueSettings, JobQueue, JobWorkers],
})
export class JobsModule {}
