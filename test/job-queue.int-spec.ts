/**
 * The job queue (ADR 018) on the real worker module, BullMQ and Redis (a test database and
 * prefix), PostgreSQL and MinIO, with test-only pipeline handlers: production registers none.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { DomainError } from '../src/common/errors/domain-error.js';
import { JobQueue } from '../src/common/jobs/job-queue.port.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { TransactionRunner } from '../src/common/transaction/transaction-runner.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { BullMqJobQueue } from '../src/lib/jobs/bullmq-job-queue.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { ProcessingJobRepository } from '../src/module/asset/application/ports/processing-job.repository.js';
import { EnqueueProcessing } from '../src/module/asset/application/processing/enqueue-processing.js';
import {
  PipelineHandlerRegistry,
  PipelineHandlers,
  type PipelineRun,
} from '../src/module/asset/application/processing/pipeline-handlers.js';
import { RecordProcessingFailure } from '../src/module/asset/application/processing/record-processing-outcome.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import { Asset } from '../src/module/asset/domain/asset.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { ProcessingJob } from '../src/module/asset/domain/processing-job.js';
import {
  ProcessingJobConsumer,
  ProcessingJobConsumerSettings,
} from '../src/module/asset/interfaces/jobs/processing-job.consumer.js';
import { ApiModule } from '../src/runtime/api.module.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { resetDatabase } from './support/database.js';
import { clearTestQueues } from './support/setup-redis.js';
import { TEST_JOB_QUEUE_PREFIX } from './support/test-env.js';
import {
  compileWorkerProcess,
  spawnWorkerProcess,
  type WorkerProcess,
} from './support/worker-process.js';

const PDF = Buffer.from('%PDF-1.7\n% job queue test\n');
const PIPELINES = ['video', 'document', 'image', 'file'] as const;

/** What a pipeline throws: a domain error, so its code becomes the errorCode. */
class TestFailure extends DomainError {
  constructor(readonly code: string) {
    super(`test failure ${code}`);
  }
}

/** The job settings for these tests: quick retries, short locks, test prefix. */
function testSettings(base: JobQueueSettings): JobQueueSettings {
  return {
    redisUrl: base.redisUrl,
    prefix: TEST_JOB_QUEUE_PREFIX,
    enqueueTimeoutMs: base.enqueueTimeoutMs,
    keepCompletedMs: base.keepCompletedMs,
    keepFailedMs: base.keepFailedMs,
    queues: {
      video: { attempts: 3, timeoutMs: 10_000, concurrency: 1 },
      document: { attempts: 3, timeoutMs: 10_000, concurrency: 2 },
      image: { attempts: 3, timeoutMs: 10_000, concurrency: 2 },
      maintenance: { attempts: 3, timeoutMs: 10_000, concurrency: 1 },
    },
    backoff: { baseMs: 200, maxMs: 800, jitter: 0.2 },
    lockDurationMs: 1000,
    stalledCheckIntervalMs: 500,
    maxStalledCount: 1,
    abortGraceMs: 2000,
    shutdownGraceMs: 300,
  };
}

describe('Job queue (worker, BullMQ, test handlers)', () => {
  let moduleRef: TestingModule;
  let settings: JobQueueSettings;
  let consumer: ProcessingJobConsumer;
  let prisma: PrismaService;
  let storage: StoragePort;
  let enqueue: EnqueueProcessing;
  let documents: Queue;
  let redis: Redis;
  const calls: { run: PipelineRun; at: number }[] = [];
  let behaviour: (run: PipelineRun) => Promise<void>;
  const logs: Record<'log' | 'warn' | 'error' | 'debug', string[]> = {
    log: [],
    warn: [],
    error: [],
    debug: [],
  };

  const registry = new PipelineHandlerRegistry();
  for (const pipeline of PIPELINES) {
    registry.register(pipeline, (run) => {
      calls.push({ run, at: Date.now() });
      return behaviour(run);
    });
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(PipelineHandlers)
      .useValue(registry)
      .overrideProvider(ProcessingJobConsumerSettings)
      .useValue({ enabled: false })
      .overrideProvider(JobQueueSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          (settings = testSettings(jobQueueSettingsFromEnv(config))),
      })
      .compile();
    await moduleRef.init();
    consumer = moduleRef.get(ProcessingJobConsumer);
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    enqueue = moduleRef.get(EnqueueProcessing);
    documents = new Queue('document', {
      prefix: TEST_JOB_QUEUE_PREFIX,
      connection: { url: process.env.REDIS_URL! },
    });
    redis = new Redis(process.env.REDIS_URL!);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    // REDIS_URL here is already the test database (vitest.config.int.ts checked it).
    await clearTestQueues(process.env.REDIS_URL);
    Object.assign(settings, testSettings(settings));
    calls.length = 0;
    behaviour = async () => undefined;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      logs[level] = [];
      vi.spyOn(Logger.prototype, level).mockImplementation(
        (message: unknown) => {
          logs[level].push(String(message));
        },
      );
    }
  });

  afterEach(async () => {
    await consumer.stop();
    vi.restoreAllMocks();
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await storage.deletePrefix(ObjectKeys.originalsPrefix(id));
    }
  });

  afterAll(async () => {
    await documents.close();
    redis.disconnect();
    await moduleRef.close();
  });

  /** An asset `queued` with its processing job, as `ConfirmUpload` leaves it, enqueued. */
  async function queuedAsset(
    type: 'document' | 'file' = 'document',
  ): Promise<{ assetId: string; jobId: string }> {
    const ids = moduleRef.get(IdGenerator);
    const assets = moduleRef.get(AssetRepository);
    const jobs = moduleRef.get(ProcessingJobRepository);
    const now = new Date();
    const asset = Asset.create({ id: ids.generate('ast'), type, at: now });
    await assets.create(asset);
    asset.transitionTo('uploaded', { at: now });
    asset.transitionTo('queued', { at: now });
    const job = ProcessingJob.create({
      id: ids.generate('job'),
      assetId: asset.id,
      pipeline: type,
      at: now,
    });
    await moduleRef.get(TransactionRunner).run(async () => {
      await assets.save(asset);
      await jobs.create(job);
    });
    expect(await enqueue.execute(asset.id)).toBe(true);
    return { assetId: asset.id, jobId: job.id };
  }

  const db = async (assetId: string, jobId: string) => ({
    asset: await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }),
    job: await prisma.processingJob.findUniqueOrThrow({ where: { id: jobId } }),
    events: (
      await prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { assetVersion: 'asc' },
      })
    ).map((e) => e.eventType),
  });

  const untilJob = (jobId: string, status: string, timeout = 15_000) =>
    vi.waitFor(
      async () => {
        const job = await prisma.processingJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        expect(job.status).toBe(status);
      },
      { timeout, interval: 50 },
    );

  /** Work that stops only when aborted, like a pipeline step honouring its signal. */
  const untilAborted = (run: PipelineRun) =>
    new Promise<void>((_, reject) =>
      run.signal.addEventListener('abort', () => reject(run.signal.reason), {
        once: true,
      }),
    );

  describe('enqueueing', () => {
    async function completedUpload() {
      const created = await moduleRef.get(CreateUpload).execute({
        createdBy: 'main-app',
        idempotencyKey: randomUUID(),
        assetType: 'document',
        fileName: 'Week 1.pdf',
        contentType: 'application/pdf',
        sizeBytes: PDF.length,
      });
      if (created.instructions.mode !== 'single') throw new Error('single');
      const res = await fetch(created.instructions.put.url, {
        method: 'PUT',
        headers: { ...created.instructions.put.headers },
        body: new Uint8Array(PDF),
      });
      expect(res.status).toBe(200);
      return created;
    }

    it('puts the job on its queue once the upload is confirmed, under the ProcessingJob id', async () => {
      const upload = await completedUpload();

      await moduleRef.get(CompleteUpload).execute(upload.uploadId);

      const [row] = await prisma.processingJob.findMany({
        where: { assetId: upload.assetId },
      });
      const job = await documents.getJob(row!.id);
      expect(job).toMatchObject({
        name: 'document',
        data: { assetId: upload.assetId },
        opts: expect.objectContaining({ attempts: 3 }),
      });
      expect(await documents.getJobState(row!.id)).toBe('waiting');
    });

    it('enqueues nothing twice: a repeated complete call is a no-op', async () => {
      const upload = await completedUpload();
      const complete = moduleRef.get(CompleteUpload);

      await complete.execute(upload.uploadId);
      await complete.execute(upload.uploadId);
      await complete.execute(upload.uploadId);

      expect(await documents.getJobCounts('waiting')).toEqual({ waiting: 1 });
    });

    it('fails the complete call when the enqueue fails, and its retry enqueues', async () => {
      const upload = await completedUpload();
      const complete = moduleRef.get(CompleteUpload);
      vi.spyOn(moduleRef.get(JobQueue), 'enqueue').mockRejectedValueOnce(
        new Error('Redis is down'),
      );

      await expect(complete.execute(upload.uploadId)).rejects.toThrow(
        'Redis is down',
      );
      // Committed anyway: the database is the source of truth.
      expect(
        (
          await prisma.asset.findUniqueOrThrow({
            where: { id: upload.assetId },
          })
        ).status,
      ).toBe('queued');
      expect(await documents.count()).toBe(0);

      await expect(complete.execute(upload.uploadId)).resolves.toMatchObject({
        status: 'queued',
      });
      expect(await documents.count()).toBe(1);
    });

    it('fails an enqueue promptly when Redis is unreachable', async () => {
      const unreachable = new BullMqJobQueue(
        Object.assign(testSettings(settings), {
          redisUrl: 'redis://127.0.0.1:1',
          enqueueTimeoutMs: 500,
        }),
      );
      const started = Date.now();

      await expect(
        unreachable.enqueue({
          queue: 'document',
          id: 'job_unreachable',
          type: 'document',
          payload: {},
        }),
      ).rejects.toThrow('Could not reach Redis to enqueue job job_unreachable');
      expect(Date.now() - started).toBeLessThan(2000);
      void unreachable.onModuleDestroy().catch(() => undefined);
    });

    it('ignores a duplicate enqueue: the job runs once', async () => {
      const { assetId, jobId } = await queuedAsset();
      await enqueue.execute(assetId);
      await moduleRef.get(JobQueue).enqueue({
        queue: 'document',
        id: jobId,
        type: 'document',
        payload: { assetId },
      });
      expect(await documents.getJobCounts('waiting')).toEqual({ waiting: 1 });

      consumer.start();
      await untilJob(jobId, 'succeeded');
      // The database decides: a finished job is never enqueued again.
      expect(await enqueue.execute(assetId)).toBe(false);
      await moduleRef.get(JobQueue).enqueue({
        queue: 'document',
        id: jobId,
        type: 'document',
        payload: { assetId },
      });
      await new Promise((r) => setTimeout(r, 300));

      expect(calls).toHaveLength(1);
    });
  });

  describe('running', () => {
    it('runs a job: the asset moves to processing and the job succeeds', async () => {
      const { assetId, jobId } = await queuedAsset();

      expect(consumer.start()).toEqual(['video', 'document', 'image']);
      await untilJob(jobId, 'succeeded');

      expect(calls).toHaveLength(1);
      expect(calls[0]!.run).toMatchObject({
        jobId,
        assetId,
        pipeline: 'document',
        attempt: 1,
        maxAttempts: 3,
      });
      const state = await db(assetId, jobId);
      // `ready` is the pipeline's to set (Task 8), with its outputs.
      expect(state.asset.status).toBe('processing');
      expect(state.job).toMatchObject({ attempts: 1, errorCode: null });
      expect(state.events).toEqual([
        'asset.uploaded',
        'asset.queued',
        'asset.processing.started',
      ]);
      await vi.waitFor(async () =>
        expect(await documents.getJobState(jobId)).toBe('completed'),
      );
    });

    it('runs generic files on the document queue', async () => {
      const { jobId } = await queuedAsset('file');
      expect(await documents.getJob(jobId)).toMatchObject({ name: 'file' });

      consumer.start();
      await untilJob(jobId, 'succeeded');

      expect(calls[0]!.run.pipeline).toBe('file');
    });

    it('retries a failing job with backoff, then succeeds', async () => {
      const { assetId, jobId } = await queuedAsset();
      behaviour = async () => {
        if (calls.length <= 2) throw new TestFailure('TEST_FLAKY');
      };

      consumer.start();
      await untilJob(jobId, 'succeeded');

      expect(calls.map((c) => c.run.attempt)).toEqual([1, 2, 3]);
      // Backoff 200 ms, then 400 ms, each ±20 %.
      const gap1 = calls[1]!.at - calls[0]!.at;
      const gap2 = calls[2]!.at - calls[1]!.at;
      expect(gap1).toBeGreaterThanOrEqual(160);
      expect(gap1).toBeLessThan(1000);
      expect(gap2).toBeGreaterThanOrEqual(320);
      expect(gap2).toBeLessThan(1200);
      const state = await db(assetId, jobId);
      expect(state.job).toMatchObject({ attempts: 3, errorCode: null });
      expect(state.asset.status).toBe('processing');
      expect(logs.warn.filter((l) => l.includes('will be retried'))).toEqual([
        expect.stringContaining('attempt 1/3 failed with TEST_FLAKY'),
        expect.stringContaining('attempt 2/3 failed with TEST_FLAKY'),
      ]);
    });

    it('after the last attempt, fails the asset with the errorCode and an outbox event, database first', async () => {
      const { assetId, jobId } = await queuedAsset();
      behaviour = () => Promise.reject(new TestFailure('TEST_BROKEN'));
      const record = moduleRef.get(RecordProcessingFailure);
      const original = record.execute.bind(record);
      const queueStateAtFinal: string[] = [];
      vi.spyOn(record, 'execute').mockImplementation(async (info, failure) => {
        const outcome = await original(info, failure);
        if (failure.final) {
          queueStateAtFinal.push(await documents.getJobState(info.id));
        }
        return outcome;
      });

      consumer.start();
      await untilJob(jobId, 'failed');

      const state = await db(assetId, jobId);
      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'TEST_BROKEN',
      });
      expect(state.job).toMatchObject({
        attempts: 3,
        errorCode: 'TEST_BROKEN',
        finishedAt: expect.any(Date),
      });
      expect(state.events).toEqual([
        'asset.uploaded',
        'asset.queued',
        'asset.processing.started',
        'asset.processing.failed',
      ]);
      // The database recorded the failure while BullMQ still had the job active.
      expect(queueStateAtFinal).toEqual(['active']);
      await vi.waitFor(async () =>
        expect(await documents.getJobState(jobId)).toBe('failed'),
      );
      // Kept for inspection.
      expect(await documents.getJob(jobId)).toMatchObject({
        attemptsMade: 3,
        failedReason: 'test failure TEST_BROKEN',
      });
      expect(logs.error).toEqual([
        expect.stringContaining(
          `failed for good with TEST_BROKEN: test failure TEST_BROKEN; asset ${assetId} is failed`,
        ),
      ]);
    });

    it('records PROCESSING_FAILED for an error without a code', async () => {
      settings.queues.document.attempts = 1;
      const { assetId, jobId } = await queuedAsset();
      behaviour = () => Promise.reject(new Error('unexpected'));

      consumer.start();
      await untilJob(jobId, 'failed');

      expect((await db(assetId, jobId)).asset.errorCode).toBe(
        'PROCESSING_FAILED',
      );
    });

    it('times out an attempt and kills its child process, then fails with PROCESSING_TIMEOUT', async () => {
      settings.queues.document.timeoutMs = 300;
      settings.queues.document.attempts = 2;
      const { assetId, jobId } = await queuedAsset();
      const children: ChildProcess[] = [];
      const exits: Promise<unknown>[] = [];
      behaviour = (run) => {
        const child = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000)'],
          { signal: run.signal, stdio: 'ignore' },
        );
        child.on('error', () => undefined);
        children.push(child);
        const exit = new Promise((resolve) => child.on('exit', resolve));
        exits.push(exit);
        return exit.then(() => {
          throw new Error('child stopped');
        });
      };

      consumer.start();
      await untilJob(jobId, 'failed');

      expect(children).toHaveLength(2);
      await Promise.all(exits);
      expect(children.every((c) => c.killed)).toBe(true);
      const state = await db(assetId, jobId);
      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'PROCESSING_TIMEOUT',
      });
      expect(state.job.attempts).toBe(2);
    });

    it('gives up on a job interrupted more often than allowed (PROCESSING_INTERRUPTED)', async () => {
      const { assetId, jobId } = await queuedAsset();
      // As if two dead workers had each been running it (JOB_MAX_STALLED_COUNT is 1).
      await redis.hset(`${TEST_JOB_QUEUE_PREFIX}:document:${jobId}`, 'stc', 2);

      consumer.start();
      await untilJob(jobId, 'failed');

      expect(calls).toHaveLength(0);
      const state = await db(assetId, jobId);
      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'PROCESSING_INTERRUPTED',
      });
      expect(state.events).toEqual([
        'asset.uploaded',
        'asset.queued',
        'asset.processing.started',
        'asset.processing.failed',
      ]);
      await vi.waitFor(async () =>
        expect(await documents.getJobState(jobId)).toBe('failed'),
      );
    });

    it('does not process an asset that changed while its job waited', async () => {
      const { assetId, jobId } = await queuedAsset();
      // E.g. deleted by Main meanwhile (deletion comes in Task 13).
      await prisma.asset.update({
        where: { id: assetId },
        data: { status: 'deleting' },
      });

      consumer.start();
      await untilJob(jobId, 'failed');

      expect(calls).toHaveLength(0);
      const state = await db(assetId, jobId);
      expect(state.job.errorCode).toBe('ASSET_NOT_PROCESSABLE');
      expect(state.asset.status).toBe('deleting');
      await vi.waitFor(async () =>
        expect(await documents.getJobState(jobId)).toBe('completed'),
      );
    });

    it('on shutdown, stops a running job and hands it back without using an attempt', async () => {
      const { assetId, jobId } = await queuedAsset();
      behaviour = untilAborted;
      consumer.start();
      await vi.waitFor(() => expect(calls).toHaveLength(1));

      const started = Date.now();
      await consumer.stop();

      expect(Date.now() - started).toBeLessThan(3000);
      expect(await documents.getJobState(jobId)).toBe('waiting');
      expect(await documents.getJob(jobId)).toMatchObject({ attemptsMade: 0 });
      expect((await db(assetId, jobId)).job).toMatchObject({
        status: 'queued',
        attempts: 1,
        errorCode: null,
      });

      behaviour = async () => undefined;
      consumer.start();
      await untilJob(jobId, 'succeeded');
      expect(calls[1]!.run.attempt).toBe(1);
      expect((await db(assetId, jobId)).job.attempts).toBe(2);
    });
  });

  describe('a worker killed mid-job', () => {
    let worker: WorkerProcess | undefined;

    beforeAll(() => compileWorkerProcess(), 120_000);

    afterEach(async () => {
      await worker?.kill();
      worker = undefined;
    });

    it('has its job taken over by another worker once its lock expires', async () => {
      const { assetId, jobId } = await queuedAsset();
      worker = spawnWorkerProcess('hang');
      await vi.waitFor(
        () => expect(worker!.output()).toContain(`RUNNING ${jobId}`),
        { timeout: 30_000, interval: 100 },
      );
      expect((await db(assetId, jobId)).job).toMatchObject({
        status: 'running',
        attempts: 1,
      });

      await worker.kill();
      consumer.start();
      await untilJob(jobId, 'succeeded', 20_000);

      expect(calls).toHaveLength(1);
      // A take-over repeats the attempt; it doesn't use another.
      expect(calls[0]!.run.attempt).toBe(1);
      const state = await db(assetId, jobId);
      expect(state.job.attempts).toBe(2);
      expect(state.events).toEqual([
        'asset.uploaded',
        'asset.queued',
        'asset.processing.started',
      ]);
      expect(await documents.getJob(jobId)).toMatchObject({
        stalledCounter: 1,
      });
    }, 60_000);
  });
});

describe('Job queue wiring', () => {
  it('production consumes the document and image queues; video waits for Task 9; the api has no consumer', async () => {
    const worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    const logs: string[] = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((message) => {
      logs.push(String(message));
    });
    await worker.init();
    const api = await Test.createTestingModule({ imports: [ApiModule] })
      .compile()
      .then((m) => m.init());

    try {
      const consumer = worker.get(ProcessingJobConsumer);
      expect(consumer.start()).toEqual(['document', 'image']);
      await consumer.stop();
      expect(logs).toContain(
        'Not consuming the video queue: no handler for video yet, so its jobs wait',
      );
      expect(() => api.get(ProcessingJobConsumer, { strict: false })).toThrow();
      expect(api.get(JobQueue, { strict: false })).toBeInstanceOf(
        BullMqJobQueue,
      );
    } finally {
      vi.restoreAllMocks();
      await api.close();
      await worker.close();
    }
  });
});
