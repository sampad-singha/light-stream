/**
 * Scheduled maintenance and reconciliation (ADR 025) on the real worker runtime, against
 * PostgreSQL, MinIO, BullMQ (on the dedicated test Redis database) and FFmpeg. Jobs are run
 * through the scheduler's `runOnce`, as their timers would, lease included.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { NoopMetrics } from '../src/common/telemetry/metrics.port.js';
import { NoopTracing } from '../src/common/telemetry/tracing.port.js';
import { LockPort } from '../src/common/locks/lock.port.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { AssetMaintenanceSettings } from '../src/module/asset/application/maintenance/maintenance-settings.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { PipelineSettings } from '../src/module/asset/application/processing/pipeline-settings.js';
import { VideoSettings } from '../src/module/asset/application/processing/video/video-settings.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import type { AssetType } from '../src/module/asset/domain/asset-status.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { pipelineSettingsFromEnv } from '../src/module/asset/infrastructure/pipeline-settings.from-env.js';
import { videoSettingsFromEnv } from '../src/module/asset/infrastructure/video-settings.from-env.js';
import { MaintenanceJobConsumer } from '../src/module/maintenance/interfaces/maintenance-job.consumer.js';
import { ProcessingJobConsumer } from '../src/module/asset/interfaces/jobs/processing-job.consumer.js';
import {
  MaintenanceSchedulerSettings,
  type MaintenanceTask,
  type MaintenanceTasks,
} from '../src/module/maintenance/application/maintenance-task.js';
import { MaintenanceScheduler } from '../src/module/maintenance/interfaces/maintenance-scheduler.js';
import { OutboxMaintenanceSettings } from '../src/module/outbox/application/outbox-maintenance.js';
import { OutboxStore } from '../src/module/outbox/application/outbox-store.port.js';
import { PurgeExpiredIdempotencyRecords } from '../src/module/reliability/application/purge-expired-idempotency-records.js';
import { PurgeExpiredInboxMessages } from '../src/module/reliability/application/purge-expired-inbox-messages.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';
import { deleteOriginals } from './support/originals.js';
import { clearTestQueues, flushTestRedis } from './support/setup-redis.js';

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const LONG = 240_000;
const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
);

interface Maintenance {
  lostWork: {
    queuedAfterMs: number;
    processingAfterMs: number;
    videoProcessingAfterMs: number;
    deletingAfterMs: number;
    maxRecoveries: number;
    maxPerRun: number;
  };
  missedUploads: { minAgeMs: number; maxPerRun: number };
  orphans: { graceMs: number; dryRun: boolean; maxPerRun: number };
  purgeBatchSize: number;
}

function defaults(): Maintenance {
  return {
    lostWork: {
      queuedAfterMs: 0,
      processingAfterMs: 0,
      videoProcessingAfterMs: 0,
      deletingAfterMs: 0,
      maxRecoveries: 3,
      maxPerRun: 200,
    },
    missedUploads: { minAgeMs: 10 * 60_000, maxPerRun: 200 },
    orphans: { graceMs: 1_000, dryRun: false, maxPerRun: 500 },
    purgeBatchSize: 2,
  };
}

describe('Maintenance and reconciliation', () => {
  const maintenance = defaults();
  let moduleRef: TestingModule;
  let api: INestApplication<App>;
  let prisma: PrismaService;
  let storage: StoragePort;
  let ids: IdGenerator;
  let scheduler: MaintenanceScheduler;
  let consumer: ProcessingJobConsumer;
  let dir: string;
  const logs: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'maintenance-test-'));
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(AssetMaintenanceSettings)
      .useValue(maintenance)
      .overrideProvider(OutboxMaintenanceSettings)
      .useValue({ stalledAfterMs: 5 * 60_000, purgeBatchSize: 2 })
      .overrideProvider(PipelineSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) => {
          const settings = pipelineSettingsFromEnv(config);
          return Object.assign(settings, {
            enabled: { ...settings.enabled, video: true },
          });
        },
      })
      .overrideProvider(JobQueueSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          Object.assign(jobQueueSettingsFromEnv(config), {
            backoff: { baseMs: 100, maxMs: 400, jitter: 0 },
          }),
      })
      .overrideProvider(VideoSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          Object.assign(videoSettingsFromEnv(config), {
            disk: {
              sourceFactor: 2,
              headroomBytes: 0,
              retryDelayMs: 200,
              maxWaitMs: 3_600_000,
              jitter: 0,
            },
          }),
      })
      .compile();
    await moduleRef.init();
    api = await createApiApp();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    ids = moduleRef.get(IdGenerator);
    scheduler = moduleRef.get(MaintenanceScheduler);
    consumer = moduleRef.get(ProcessingJobConsumer);
  }, LONG);

  beforeEach(async () => {
    await resetDatabase(prisma);
    await prisma.maintenanceLease.deleteMany();
    await clearTestQueues(process.env.REDIS_URL);
    Object.assign(maintenance, defaults());
    logs.length = 0;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(
        (message: unknown) => {
          logs.push(String(message));
        },
      );
    }
  });

  afterEach(async () => {
    await consumer.stop();
    await moduleRef.get(MaintenanceJobConsumer).stop();
    vi.restoreAllMocks();
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await deleteOriginals(storage, id);
      await storage.deletePrefix(ObjectKeys.outputsPrefix(id));
    }
  });

  afterAll(async () => {
    await api.close();
    await moduleRef.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // ── helpers ───────────────────────────────────────────────────────────────

  async function upload(
    body: Buffer,
    type: AssetType = 'document',
    contentType = 'application/pdf',
    complete = true,
  ) {
    const created = await moduleRef.get(CreateUpload).execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: type,
      fileName: type === 'video' ? 'lecture.mp4' : 'notes.pdf',
      contentType,
      sizeBytes: body.length,
    });
    if (created.instructions.mode === 'single') {
      const res = await fetch(created.instructions.put.url, {
        method: 'PUT',
        headers: { ...created.instructions.put.headers },
        body: new Uint8Array(body),
      });
      expect(res.status).toBe(200);
    }
    if (complete) await moduleRef.get(CompleteUpload).execute(created.uploadId);
    return created;
  }

  const status = async (assetId: string) =>
    (await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })).status;
  const jobsOf = (assetId: string) =>
    prisma.processingJob.findMany({
      where: { assetId },
      orderBy: { createdAt: 'asc' },
    });

  /** A run as at its next interval: the lease's min gap is what keeps runs apart in real life. */
  async function runNow(name: string) {
    await prisma.maintenanceLease.deleteMany({ where: { name } });
    return scheduler.runOnce(name);
  }

  const ran = (summary: RegExp) =>
    expect.objectContaining({
      kind: 'ran',
      summary: expect.stringMatching(summary),
    });

  // ── the lease and the timers ──────────────────────────────────────────────

  function counting(name: string, intervalMs: number) {
    const calls: number[] = [];
    const task: MaintenanceTask = {
      name,
      intervalMs,
      scope: 'cluster',
      run: () => {
        calls.push(Date.now());
        return Promise.resolve(`run ${calls.length}`);
      },
    };
    const instance = () =>
      new MaintenanceScheduler(
        { list: [task] } as MaintenanceTasks,
        moduleRef.get(LockPort),
        {
          enabled: true,
          jitter: 0,
          leaseMs: 30_000,
        } satisfies MaintenanceSchedulerSettings,
        new SchedulerRegistry(),
        new NoopMetrics(),
        new NoopTracing(),
      );
    return { calls, instance };
  }

  it('runs each job on one instance only; a crashed holder’s lease expires and another takes over', async () => {
    const { calls, instance } = counting('lease-test', 5_000);
    const [a, b] = [instance(), instance()];

    const outcomes = await Promise.all([
      a.runOnce('lease-test'),
      b.runOnce('lease-test'),
    ]);

    expect(outcomes.map((o) => o.kind).sort()).toEqual(['ran', 'skipped']);
    expect(calls).toHaveLength(1);
    const lease = await prisma.maintenanceLease.findUniqueOrThrow({
      where: { name: 'lease-test' },
    });
    expect(lease).toMatchObject({ leasedUntil: null, lastResult: 'run 1' });

    // A worker takes the lease and dies.
    const crash = counting('crash-test', 500);
    await moduleRef.get(LockPort).acquire({
      name: 'crash-test',
      owner: 'crashed-worker',
      leaseMs: 800,
      minGapMs: 0,
    });
    const survivor = crash.instance();
    await expect(survivor.runOnce('crash-test')).resolves.toEqual({
      kind: 'skipped',
    });
    await sleep(900);
    await expect(survivor.runOnce('crash-test')).resolves.toMatchObject({
      kind: 'ran',
    });
    expect(crash.calls).toHaveLength(1);
  });

  it('keeps firing its timers after a Redis flush (the schedule is not in Redis)', async () => {
    const { calls, instance } = counting('timer-test', 200);
    const timers = instance();
    timers.start();
    try {
      await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2), {
        timeout: 5_000,
        interval: 50,
      });
      await flushTestRedis();
      const before = calls.length;
      await vi.waitFor(
        () => expect(calls.length).toBeGreaterThanOrEqual(before + 2),
        {
          timeout: 5_000,
          interval: 50,
        },
      );
    } finally {
      await timers.stop();
    }
  });

  // ── lost work ─────────────────────────────────────────────────────────────

  it(
    'after a Redis flush mid-processing, every asset still reaches a final state',
    { timeout: LONG },
    async () => {
      const queued = [await upload(PDF), await upload(PDF)];
      const mid = await upload(PDF);
      // The third was mid-way: processing, its first step done, its job running, then lost.
      const [job] = await jobsOf(mid.assetId);
      const validatedAt = new Date(Date.now() - 3_600_000);
      await prisma.asset.update({
        where: { id: mid.assetId },
        // What the validation step commits with its checkpoint.
        data: { status: 'processing', detectedContentType: 'application/pdf' },
      });
      await prisma.processingJob.update({
        where: { id: job!.id },
        data: {
          status: 'running',
          checkpoints: [
            { step: 'validation', completedAt: validatedAt.toISOString() },
          ],
          updatedAt: validatedAt,
        },
      });
      // And a deletion whose job vanished with the rest.
      const deleting = await upload(PDF, 'document', 'application/pdf', false);
      await prisma.asset.update({
        where: { id: deleting.assetId },
        data: { status: 'deleting' },
      });

      await flushTestRedis();
      const outcome = await scheduler.runOnce('recover-lost-work');

      expect(outcome).toEqual(
        ran(
          /^3 job\(s\) recovered, 0 asset\(s\) failed, 1 deletion\(s\) re-driven$/,
        ),
      );
      consumer.start();
      moduleRef.get(MaintenanceJobConsumer).start();
      for (const { assetId } of [...queued, mid]) {
        await vi.waitFor(
          async () =>
            expect(
              await prisma.asset.findUniqueOrThrow({
                where: { id: assetId },
                select: { id: true, status: true, errorCode: true },
              }),
            ).toEqual({ id: assetId, status: 'ready', errorCode: null }),
          { timeout: 60_000, interval: 100 },
        );
      }
      await vi.waitFor(
        async () => expect(await status(deleting.assetId)).toBe('deleted'),
        {
          timeout: 60_000,
          interval: 100,
        },
      );
      // The interrupted one resumed: a new job, which kept the step done before.
      const [lost, next] = await jobsOf(mid.assetId);
      expect(lost).toMatchObject({ status: 'failed', errorCode: 'JOB_LOST' });
      expect(next).toMatchObject({ status: 'succeeded', recoveryCount: 1 });
      expect(
        (next!.checkpoints as { step: string; completedAt: string }[])[0],
      ).toEqual({
        step: 'validation',
        completedAt: validatedAt.toISOString(),
      });
    },
  );

  it('fails an asset with PROCESSING_LOST after 3 recoveries; an admin retry starts it again', async () => {
    const { assetId } = await upload(PDF);

    for (const expected of [1, 2, 3]) {
      await flushTestRedis();
      await runNow('recover-lost-work');
      expect((await jobsOf(assetId)).at(-1)).toMatchObject({
        status: 'queued',
        recoveryCount: expected,
      });
    }
    await flushTestRedis();
    await expect(runNow('recover-lost-work')).resolves.toEqual(
      ran(/0 job\(s\) recovered, 1 asset\(s\) failed/),
    );

    expect(
      await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }),
    ).toMatchObject({
      status: 'failed',
      errorCode: 'PROCESSING_LOST',
    });
    const failed = await prisma.outboxEvent.findFirstOrThrow({
      where: { assetId, eventType: 'asset.processing.failed' },
    });
    expect(failed.payload).toMatchObject({
      errorCode: 'PROCESSING_LOST',
      errorMessage: expect.any(String),
    });
    expect(logs.some((l) => /^ALERT asset .* PROCESSING_LOST$/.test(l))).toBe(
      true,
    );

    await request(api.getHttpServer())
      .post(`/internal/v1/assets/${assetId}/retry`)
      .set('Authorization', bearer(serviceToken({ scope: 'streaming:admin' })))
      .expect(202, { assetId, status: 'queued' });
    expect((await jobsOf(assetId)).at(-1)).toMatchObject({
      status: 'queued',
      recoveryCount: 0,
    });
  });

  it(
    'resumes a re-enqueued video from its finished renditions',
    async () => {
      const file = join(dir, 'lecture.mp4');
      execFileSync(FFMPEG, [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=25:duration=6',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=6',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-b:v',
        '1M',
        '-c:a',
        'aac',
        '-shortest',
        file,
      ]);
      const { assetId } = await upload(
        readFileSync(file),
        'video',
        'video/mp4',
      );
      consumer.start();
      // Let some renditions finish, then lose everything.
      await vi.waitFor(
        async () => {
          const done = await prisma.processingTask.count({
            where: { status: 'succeeded', processingJob: { assetId } },
          });
          expect(done).toBeGreaterThanOrEqual(1);
        },
        { timeout: LONG, interval: 50 },
      );
      await consumer.stop();
      await flushTestRedis();
      const [lost] = await jobsOf(assetId);
      const before = await prisma.processingTask.findMany({
        where: { processingJobId: lost!.id },
      });
      const finished = before.filter((t) => t.status === 'succeeded');
      const unfinished = before.filter((t) => t.status !== 'succeeded');
      expect(unfinished.length).toBeGreaterThan(0);

      await expect(scheduler.runOnce('recover-lost-work')).resolves.toEqual(
        ran(/^1 job\(s\) recovered/),
      );
      consumer.start();
      await vi.waitFor(
        async () => expect(await status(assetId)).toBe('ready'),
        { timeout: LONG, interval: 200 },
      );

      const [, next] = await jobsOf(assetId);
      const after = await prisma.processingTask.findMany({
        where: { processingJobId: next!.id },
      });
      for (const done of finished) {
        // Carried over as it was: same timings, not encoded again.
        expect(after.find((t) => t.name === done.name)).toMatchObject({
          status: 'succeeded',
          startedAt: done.startedAt,
          finishedAt: done.finishedAt,
        });
        expect(logs).not.toContain(`Task ${next!.id}-${done.name} done`);
      }
      for (const todo of unfinished) {
        expect(logs).toContain(`Task ${next!.id}-${todo.name} done`);
      }
      expect(
        logs.some((l) => l.includes(`${finished.length} already done`)),
      ).toBe(true);
    },
    LONG,
  );

  // ── uploads ───────────────────────────────────────────────────────────────

  it('confirms a missed single-PUT upload; a multipart one is never completed, it expires', async () => {
    const single = await upload(PDF, 'document', 'application/pdf', false);
    const multipart = await upload(
      Buffer.alloc(12 * 1024 * 1024),
      'video',
      'video/mp4',
      false,
    );
    const tooYoung = await upload(PDF, 'document', 'application/pdf', false);
    const old = new Date(Date.now() - 11 * 60_000);
    await prisma.uploadSession.updateMany({
      where: { assetId: { in: [single.assetId, multipart.assetId] } },
      data: { createdAt: old },
    });

    await expect(scheduler.runOnce('confirm-missed-uploads')).resolves.toEqual(
      ran(/^1 of 1 single-PUT session\(s\) confirmed$/),
    );
    expect(await status(single.assetId)).toBe('queued');
    expect(await status(tooYoung.assetId)).toBe('pending_upload');
    expect(await status(multipart.assetId)).toBe('pending_upload');

    await prisma.uploadSession.update({
      where: { assetId: multipart.assetId },
      data: { expiresAt: new Date(Date.now() - DAY) },
    });
    await expect(scheduler.runOnce('expire-upload-sessions')).resolves.toEqual(
      ran(/^1 session\(s\) expired$/),
    );
    expect(await status(multipart.assetId)).toBe('expired');
  });

  // ── orphans ───────────────────────────────────────────────────────────────

  it('sweeps orphan folders after the grace period; a dry run deletes nothing', async () => {
    const put = (bucket: 'originals' | 'outputs', key: string) =>
      storage.putObject({
        bucket,
        key,
        body: Buffer.from('x'),
        contentType: 'application/octet-stream',
      });
    const noRow = ids.generate('ast');
    await put('originals', ObjectKeys.original('video', noRow).key);
    await put('outputs', ObjectKeys.hlsMaster(noRow, 1).key);
    const legacy = ids.generate('ast');
    await put('originals', `originals/${legacy}/source`);
    const now = new Date();
    const asset = async (id: string, assetStatus: 'deleted' | 'ready') =>
      prisma.asset.create({
        data: {
          id,
          type: 'document',
          status: assetStatus,
          version: 7,
          statusChangedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
    const deleted = ids.generate('ast');
    await asset(deleted, 'deleted');
    await put('outputs', ObjectKeys.deliveredFile(deleted).key);
    const live = ids.generate('ast');
    await asset(live, 'ready');
    await put('outputs', ObjectKeys.deliveredFile(live).key);

    // Too recent: kept.
    await expect(scheduler.runOnce('sweep-orphan-objects')).resolves.toEqual(
      ran(/^0 orphan folder\(s\), 0 object\(s\) deleted$/),
    );
    await sleep(1_200);
    await prisma.maintenanceLease.deleteMany(); // the next run is a day later in real life
    maintenance.orphans.dryRun = true;
    await expect(scheduler.runOnce('sweep-orphan-objects')).resolves.toEqual(
      ran(/^dry run: 4 orphan folder\(s\)$/),
    );
    expect(
      await storage.headObject(ObjectKeys.original('video', noRow)),
    ).not.toBeNull();

    await prisma.maintenanceLease.deleteMany();
    maintenance.orphans.dryRun = false;
    await expect(scheduler.runOnce('sweep-orphan-objects')).resolves.toEqual(
      ran(/^4 orphan folder\(s\), 4 object\(s\) deleted$/),
    );
    expect(
      await storage.headObject(ObjectKeys.original('video', noRow)),
    ).toBeNull();
    expect(await storage.headObject(ObjectKeys.hlsMaster(noRow, 1))).toBeNull();
    expect(
      await storage.headObject({
        bucket: 'originals',
        key: `originals/${legacy}/source`,
      }),
    ).toBeNull();
    expect(
      await storage.headObject(ObjectKeys.deliveredFile(deleted)),
    ).toBeNull();
    expect(
      await storage.headObject(ObjectKeys.deliveredFile(live)),
    ).not.toBeNull();
  });

  // ── purges ────────────────────────────────────────────────────────────────

  it('purges only rows past their retention, in batches', async () => {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const event = (status: 'sent' | 'dead' | 'pending', at: Date) => ({
      id: ids.generate('evt'),
      eventType: 'asset.uploaded',
      schemaVersion: 1,
      assetId: ids.generate('ast'),
      assetVersion: 2,
      payload: {},
      occurredAt: at,
      status,
      nextAttemptAt: at,
      deliveryStartedAt: at,
      createdAt: at,
      ...(status === 'sent'
        ? { sentAt: at }
        : status === 'dead'
          ? { deadAt: at }
          : {}),
    });
    await prisma.outboxEvent.createMany({
      data: [
        ...Array.from({ length: 5 }, () => event('sent', ago(31 * DAY))),
        event('sent', ago(29 * DAY)),
        ...Array.from({ length: 3 }, () => event('dead', ago(91 * DAY))),
        event('dead', ago(60 * DAY)),
        event('pending', ago(365 * DAY)),
      ],
    });
    const tombstone = (
      at: Date,
      assetStatus: 'deleted' | 'ready' = 'deleted',
    ) => ({
      id: ids.generate('ast'),
      type: 'document' as const,
      status: assetStatus,
      version: 7,
      statusChangedAt: at,
      createdAt: at,
      updatedAt: at,
    });
    await prisma.asset.createMany({
      data: [
        ...Array.from({ length: 5 }, () => tombstone(ago(91 * DAY))),
        tombstone(ago(10 * DAY)),
        tombstone(ago(400 * DAY), 'ready'),
      ],
    });
    await prisma.inboxMessage.createMany({
      data: [
        ...Array.from({ length: 3 }, (_, i) => ({
          source: 'test',
          messageId: `old-${i}`,
          receivedAt: ago(8 * DAY),
        })),
        { source: 'test', messageId: 'new', receivedAt: ago(DAY) },
      ],
    });
    const store = moduleRef.get(OutboxStore);
    const assets = moduleRef.get(AssetRepository);
    const outboxBatches = vi.spyOn(store, 'purge');
    const tombstoneBatches = vi.spyOn(assets, 'purgeTombstones');

    await expect(scheduler.runOnce('purge-outbox-events')).resolves.toEqual(
      ran(/^5 sent and 3 dead event\(s\) purged$/),
    );
    await expect(scheduler.runOnce('purge-tombstones')).resolves.toEqual(
      ran(/^5 tombstone\(s\) purged$/),
    );
    await expect(
      moduleRef.get(PurgeExpiredInboxMessages).execute(2),
    ).resolves.toBe(3);
    await prisma.idempotencyRecord.createMany({
      data: [
        ...Array.from({ length: 3 }, (_, i) => ({
          keyHash: `expired-${i}`,
          fingerprint: 'f',
          response: '{}',
          expiresAt: ago(60_000),
          createdAt: ago(DAY),
        })),
        {
          keyHash: 'live',
          fingerprint: 'f',
          response: '{}',
          expiresAt: new Date(Date.now() + DAY),
          createdAt: new Date(),
        },
      ],
    });
    await expect(
      moduleRef.get(PurgeExpiredIdempotencyRecords).execute(2),
    ).resolves.toBe(3);
    expect(await prisma.idempotencyRecord.count()).toBe(1);

    // Batches of 2: 5 → 2+2+1, 3 → 2+1 (each run ends with the first short batch).
    expect(outboxBatches.mock.calls.map(([c]) => c.status)).toEqual([
      'sent',
      'sent',
      'sent',
      'dead',
      'dead',
    ]);
    expect(tombstoneBatches).toHaveBeenCalledTimes(3);
    expect(
      await prisma.outboxEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'sent', _count: { _all: 1 } }),
        expect.objectContaining({ status: 'dead', _count: { _all: 1 } }),
        expect.objectContaining({ status: 'pending', _count: { _all: 1 } }),
      ]),
    );
    expect(await prisma.asset.count()).toBe(2);
    expect(await prisma.inboxMessage.count()).toBe(1);
  });
});
