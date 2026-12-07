/**
 * References, deletion and garbage collection (ADR 024) on the real worker and api runtimes,
 * against PostgreSQL, MinIO, BullMQ and FFmpeg. GC and the delete job are run directly, as
 * the maintenance consumer would; the video cancellation test runs the consumers.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { EdgeDenyList } from '../src/common/edge/edge-deny-list.port.js';
import {
  EventPublisher,
  type OutgoingEvent,
  type PublishResult,
} from '../src/common/events/event-publisher.port.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { JobDeferral } from '../src/common/jobs/job-errors.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { AssetLifecycleSettings } from '../src/module/asset/application/lifecycle/asset-lifecycle-settings.js';
import { CollectUnattachedAssets } from '../src/module/asset/application/lifecycle/collect-unattached-assets.js';
import { DeleteAsset } from '../src/module/asset/application/lifecycle/delete-asset.js';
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
import { DeliverOutboxBatch } from '../src/module/outbox/application/deliver-outbox-batch.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';
import { deleteOriginals } from './support/originals.js';
import { clearTestQueues } from './support/setup-redis.js';

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const LONG = 240_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class RecordingDenyList extends EdgeDenyList {
  readonly name = 'recording';
  readonly enabled = true;
  readonly blocked: string[] = [];
  block(input: { assetId: string }): Promise<void> {
    this.blocked.push(input.assetId);
    return Promise.resolve();
  }
}

class RecordingPublisher extends EventPublisher {
  readonly name = 'recording';
  readonly enabled = true;
  readonly sent: OutgoingEvent[] = [];
  publish(event: OutgoingEvent): Promise<PublishResult> {
    this.sent.push(event);
    return Promise.resolve({ outcome: 'delivered', statusCode: 204 });
  }
}

/** The settings, writable: tests change them between runs. */
interface Lifecycle {
  gc: { minAgeMs: number; dryRun: boolean; maxPerRun: number };
  deletion: { waitForJobsMs: number; recheckMs: number; denyListTtlMs: number };
  tombstoneRetentionMs: number;
}

function defaultLifecycle(): Lifecycle {
  return {
    gc: { minAgeMs: 1_500, dryRun: false, maxPerRun: 500 },
    deletion: {
      waitForJobsMs: 60_000,
      recheckMs: 100,
      denyListTtlMs: 86_400_000,
    },
    tombstoneRetentionMs: 90 * 86_400_000,
  };
}

describe('References, deletion and garbage collection', () => {
  const denyList = new RecordingDenyList();
  const publisher = new RecordingPublisher();
  const lifecycle = defaultLifecycle();
  let moduleRef: TestingModule;
  let api: INestApplication<App>;
  let prisma: PrismaService;
  let storage: StoragePort;
  let ids: IdGenerator;
  let gc: CollectUnattachedAssets;
  let deleteAsset: DeleteAsset;
  let dir: string;
  const logs: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lifecycle-test-'));
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(PipelineSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) => {
          const settings = pipelineSettingsFromEnv(config);
          return Object.assign(settings, {
            enabled: { ...settings.enabled, video: true },
            cancelCheckIntervalMs: 200,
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
      .overrideProvider(AssetLifecycleSettings)
      .useValue(lifecycle)
      .overrideProvider(EdgeDenyList)
      .useValue(denyList)
      .overrideProvider(EventPublisher)
      .useValue(publisher)
      .compile();
    await moduleRef.init();
    api = await createApiApp();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    ids = moduleRef.get(IdGenerator);
    gc = moduleRef.get(CollectUnattachedAssets);
    deleteAsset = moduleRef.get(DeleteAsset);
  }, LONG);

  beforeEach(async () => {
    await resetDatabase(prisma);
    await clearTestQueues(process.env.REDIS_URL);
    Object.assign(lifecycle, defaultLifecycle());
    denyList.blocked.length = 0;
    publisher.sent.length = 0;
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
    await moduleRef.get(ProcessingJobConsumer).stop();
    await moduleRef.get(MaintenanceJobConsumer).stop();
    vi.restoreAllMocks();
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await deleteOriginals(storage, id);
      await storage.deleteObject({
        bucket: 'originals',
        key: `originals/${id}/source`,
      });
      await storage.deletePrefix(ObjectKeys.outputsPrefix(id));
    }
  });

  afterAll(async () => {
    await api.close();
    await moduleRef.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // ── helpers ───────────────────────────────────────────────────────────────

  const internal = () => bearer(serviceToken());
  const admin = () =>
    bearer(serviceToken({ scope: 'streaming:internal streaming:admin' }));
  const call = (
    method: 'post' | 'delete' | 'get',
    path: string,
    auth = internal(),
  ) =>
    request(api.getHttpServer())
      [method](`/internal/v1/${path}`)
      .set('Authorization', auth);
  const attach = (assetId: string, refId: string | number = 812) =>
    call('post', `assets/${assetId}/attach`).send({
      refType: 'section_video',
      refId,
    });
  const detach = (assetId: string, refId: string | number = 812) =>
    call('post', `assets/${assetId}/detach`).send({
      refType: 'section_video',
      refId,
    });
  const status = async (assetId: string) =>
    (await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })).status;

  /**
   * An asset with rows and stored objects as processing leaves them: an upload session, a
   * succeeded job, an output, its original (optionally at the pre-Task-13 key) and outputs.
   */
  async function seeded(input: {
    type?: AssetType;
    status?: 'ready' | 'failed' | 'expired' | 'processing';
    settledMsAgo?: number;
    legacyOriginal?: boolean;
  }): Promise<string> {
    const type = input.type ?? 'video';
    const assetId = ids.generate('ast');
    const now = Date.now();
    const at = new Date(now - (input.settledMsAgo ?? 10_000));
    await prisma.asset.create({
      data: {
        id: assetId,
        type,
        status: input.status ?? 'ready',
        version: 6,
        ...(input.status === 'failed' ? { errorCode: 'CORRUPT_FILE' } : {}),
        statusChangedAt: at,
        createdAt: at,
        updatedAt: at,
      },
    });
    const originalKey = input.legacyOriginal
      ? `originals/${assetId}/source`
      : ObjectKeys.original(type, assetId).key;
    await prisma.uploadSession.create({
      data: {
        id: ids.generate('upl'),
        assetId,
        mode: 'single',
        state: input.status === 'expired' ? 'expired' : 'completed',
        objectKey: originalKey,
        expectedSizeBytes: 5n,
        expectedContentType: 'video/mp4',
        fileName: 'lecture.mp4',
        createdBy: 'main-app',
        idempotencyKey: randomUUID(),
        expiresAt: at,
        createdAt: at,
        updatedAt: at,
      },
    });
    if (input.status !== 'expired') {
      await storage.putObject({
        bucket: 'originals',
        key: originalKey,
        body: Buffer.from('bytes'),
        contentType: 'video/mp4',
      });
      const master = ObjectKeys.hlsMaster(assetId, 1);
      for (const key of [
        master.key,
        ObjectKeys.hlsSegment(assetId, 1, '720p', 0).key,
      ]) {
        await storage.putObject({
          bucket: 'outputs',
          key,
          body: Buffer.from('x'),
          contentType: 'application/octet-stream',
        });
      }
      await prisma.assetOutput.create({
        data: {
          id: ids.generate('out'),
          assetId,
          kind: 'hls_master',
          objectKey: master.key,
          profileVersion: 1,
          createdAt: at,
        },
      });
      await prisma.processingJob.create({
        data: {
          id: ids.generate('job'),
          assetId,
          pipeline: type,
          status: 'succeeded',
          attempts: 1,
          createdAt: at,
          updatedAt: at,
        },
      });
    }
    return assetId;
  }

  async function storedKeys(
    assetId: string,
    type: AssetType = 'video',
  ): Promise<string[]> {
    const keys: string[] = [];
    for (const prefix of [
      ObjectKeys.originalsPrefix(type, assetId),
      ObjectKeys.outputsPrefix(assetId),
    ]) {
      for await (const o of storage.list(prefix)) keys.push(o.key);
    }
    if (
      await storage.headObject({
        bucket: 'originals',
        key: `originals/${assetId}/source`,
      })
    ) {
      keys.push(`originals/${assetId}/source`);
    }
    return keys;
  }

  /** Runs the delete job to the end, as the queue would through its deferrals. */
  async function deleted(assetId: string) {
    for (;;) {
      try {
        return await deleteAsset.execute(assetId);
      } catch (error) {
        if (!(error instanceof JobDeferral)) throw error;
        await sleep(100);
      }
    }
  }

  // ── GC ────────────────────────────────────────────────────────────────────

  it('collects a never-attached ready asset after the GC age, then deletes everything it had', async () => {
    const assetId = await seeded({ legacyOriginal: true });
    expect(await storedKeys(assetId)).toHaveLength(3);

    const report = await gc.execute();

    expect(report.collected).toEqual([assetId]);
    expect(await status(assetId)).toBe('deleting');
    await expect(deleted(assetId)).resolves.toMatchObject({ kind: 'deleted' });

    expect(await storedKeys(assetId)).toEqual([]);
    expect(denyList.blocked).toEqual([assetId]);
    expect(await prisma.assetOutput.count({ where: { assetId } })).toBe(0);
    expect(await prisma.processingJob.count({ where: { assetId } })).toBe(0);
    const tombstone = await call('get', `assets/${assetId}`).expect(200);
    expect(tombstone.body).toMatchObject({
      status: 'deleted',
      outputs: [],
      attached: false,
    });
  });

  it('sends asset.deleted after the child rows are gone', async () => {
    const assetId = await seeded({});
    await gc.execute();
    await deleted(assetId);

    await moduleRef
      .get(DeliverOutboxBatch)
      .execute({ owner: 'test', signal: new AbortController().signal });

    expect(publisher.sent).toEqual([
      expect.objectContaining({
        eventType: 'asset.deleted',
        envelope: expect.objectContaining({
          assetId,
          data: { status: 'deleted', assetType: 'video' },
        }),
      }),
    ]);
  });

  it('leaves young and attached assets, and collects failed and expired ones', async () => {
    const old = await seeded({});
    const young = await seeded({ settledMsAgo: 0 });
    const attached = await seeded({});
    await attach(attached).expect(200);
    const failed = await seeded({ status: 'failed' });
    const expired = await seeded({ status: 'expired', settledMsAgo: 0 });

    const report = await gc.execute();

    expect(report.collected.sort()).toEqual([old, failed, expired].sort());
    expect(await status(young)).toBe('ready');
    expect(await status(attached)).toBe('ready');
    await expect(deleted(expired)).resolves.toMatchObject({ kind: 'deleted' });
  });

  it('deletes nothing in a dry run, and collects at most the cap per run', async () => {
    const a = await seeded({ settledMsAgo: 30_000 });
    const b = await seeded({ settledMsAgo: 20_000 });
    const c = await seeded({ settledMsAgo: 10_000 });
    lifecycle.gc.dryRun = true;

    const dry = await gc.execute();

    expect(dry).toMatchObject({
      dryRun: true,
      candidates: [a, b, c],
      collected: [],
    });
    expect([await status(a), await status(b), await status(c)]).toEqual([
      'ready',
      'ready',
      'ready',
    ]);
    expect(logs).toContain(`GC dry run: would delete asset ${a}`);

    lifecycle.gc.dryRun = false;
    lifecycle.gc.maxPerRun = 2;
    expect((await gc.execute()).collected).toEqual([a, b]);
    expect(await status(c)).toBe('ready');
    expect((await gc.execute()).collected).toEqual([c]);
  });

  it('counts the GC age again from the last detach; attaching again in time keeps the asset', async () => {
    const detached = await seeded({});
    const reattached = await seeded({});
    for (const id of [detached, reattached]) await attach(id).expect(200);
    expect((await gc.execute()).collected).toEqual([]); // attached
    for (const id of [detached, reattached]) {
      const res = await detach(id).expect(200);
      expect(res.body).toEqual({
        assetId: id,
        attached: false,
        referenceCount: 0,
      });
    }
    expect((await gc.execute()).collected).toEqual([]); // just detached

    await attach(reattached, 'lesson-9').expect(200);
    await sleep(lifecycle.gc.minAgeMs + 200);

    expect((await gc.execute()).collected).toEqual([detached]);
    expect(await status(reattached)).toBe('ready');
  });

  it('lets an attach that races GC win: the asset is kept', async () => {
    const assetId = await seeded({});
    const assets = moduleRef.get(AssetRepository);
    const find = assets.findCollectableIds.bind(assets);
    vi.spyOn(assets, 'findCollectableIds').mockImplementation(async (input) => {
      const found = await find(input);
      // Main attaches it between GC's query and its transaction.
      await attach(assetId).expect(200);
      return found;
    });

    const report = await gc.execute();

    expect(report).toMatchObject({ candidates: [assetId], collected: [] });
    expect(await status(assetId)).toBe('ready');
    expect(await prisma.assetReference.count({ where: { assetId } })).toBe(1);
  });

  // ── references and the delete request ─────────────────────────────────────

  it('attach and detach are idempotent per record', async () => {
    const assetId = await seeded({});

    await attach(assetId, 812).expect(200, {
      assetId,
      attached: true,
      referenceCount: 1,
    });
    await attach(assetId, '812').expect(200, {
      assetId,
      attached: true,
      referenceCount: 1,
    });
    await attach(assetId, 813).expect(200, {
      assetId,
      attached: true,
      referenceCount: 2,
    });
    await detach(assetId, 812).expect(200, {
      assetId,
      attached: true,
      referenceCount: 1,
    });
    await detach(assetId, 812).expect(200, {
      assetId,
      attached: true,
      referenceCount: 1,
    });
    await call('post', `assets/${assetId}/attach`)
      .send({ refType: 'Bad Type', refId: 1 })
      .expect(400);
    await attach(ids.generate('ast')).expect(404);
  });

  it('refuses to delete an attached asset without force, and force without the admin scope', async () => {
    const assetId = await seeded({});
    await attach(assetId).expect(200);

    const refused = await call('delete', `assets/${assetId}`).expect(409);
    const noScope = await call('delete', `assets/${assetId}?force=true`).expect(
      403,
    );

    expect(refused.body).toMatchObject({
      errorCode: 'ASSET_ATTACHED',
      details: { referenceCount: 1 },
    });
    expect(noScope.body.errorCode).toBe('INSUFFICIENT_SCOPE');
    expect(await status(assetId)).toBe('ready');

    await call('delete', `assets/${assetId}?force=true`, admin()).expect(202, {
      assetId,
      status: 'deleting',
    });
    await attach(assetId)
      .expect(409)
      .expect((res) => expect(res.body.errorCode).toBe('ASSET_DELETED'));
    await deleted(assetId);
    expect(await prisma.assetReference.count({ where: { assetId } })).toBe(0);
  });

  it('deletes every object; a repeated DELETE answers 202 and changes nothing', async () => {
    const assetId = await seeded({ legacyOriginal: true });

    await call('delete', `assets/${assetId}`).expect(202, {
      assetId,
      status: 'deleting',
    });
    await call('delete', `assets/${assetId}`).expect(202, {
      assetId,
      status: 'deleting',
    });
    await deleted(assetId);
    const version = (
      await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })
    ).version;

    await call('delete', `assets/${assetId}`).expect(202, {
      assetId,
      status: 'deleted',
    });
    await expect(deleted(assetId)).resolves.toEqual({
      kind: 'already_deleted',
    });

    expect(await storedKeys(assetId)).toEqual([]);
    expect(
      (await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }))
        .version,
    ).toBe(version);
    expect(
      await prisma.outboxEvent.count({
        where: { assetId, eventType: 'asset.deleted' },
      }),
    ).toBe(1);
  });

  it('aborts the upload of a pending asset', async () => {
    const created = await moduleRef.get(CreateUpload).execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: 'video',
      fileName: 'big.mp4',
      contentType: 'video/mp4',
      sizeBytes: 12 * 1024 * 1024, // multipart in tests
    });

    await call('delete', `assets/${created.assetId}`).expect(202);
    await deleted(created.assetId);

    const session = await prisma.uploadSession.findUniqueOrThrow({
      where: { assetId: created.assetId },
    });
    expect(session.state).toBe('aborted');
    expect(
      await storage.abortAllMultipartUploads(
        ObjectKeys.original('video', created.assetId),
      ),
    ).toBe(0);
    await expect(
      moduleRef.get(CompleteUpload).execute(created.uploadId),
    ).rejects.toMatchObject({
      code: 'UPLOAD_NOT_OPEN',
    });
  });

  // ── cancelling running work ───────────────────────────────────────────────

  it('waits for a job still running, and removes what it uploaded late', async () => {
    const assetId = await seeded({ status: 'processing' });
    const job = await prisma.processingJob.findFirstOrThrow({
      where: { assetId },
    });
    await prisma.processingJob.update({
      where: { id: job.id },
      data: { status: 'running' },
    });
    await call('delete', `assets/${assetId}`).expect(202);

    await expect(deleteAsset.execute(assetId)).rejects.toBeInstanceOf(
      JobDeferral,
    );
    expect(denyList.blocked).toEqual([]); // nothing touched while it waits

    // The dying job uploads one more segment, then stops.
    const late = ObjectKeys.hlsSegment(assetId, 1, '720p', 7);
    await storage.putObject({
      ...late,
      body: Buffer.from('late'),
      contentType: 'video/iso.segment',
    });
    await prisma.processingJob.update({
      where: { id: job.id },
      data: { status: 'failed', errorCode: 'ASSET_DELETED' },
    });

    await expect(deleteAsset.execute(assetId)).resolves.toMatchObject({
      kind: 'deleted',
    });
    expect(await storage.headObject(late)).toBeNull();
    expect(await storedKeys(assetId)).toEqual([]);
  });

  it('gives up waiting for a job that never stops, after the configured time', async () => {
    const assetId = await seeded({ status: 'processing' });
    await prisma.processingJob.updateMany({
      where: { assetId },
      data: { status: 'running' },
    });
    await call('delete', `assets/${assetId}`).expect(202);
    lifecycle.deletion.waitForJobsMs = 300;
    await sleep(400);

    await expect(deleteAsset.execute(assetId)).resolves.toMatchObject({
      kind: 'deleted',
    });
    expect(
      logs.some((l) => /still running after .*; deleting anyway/.test(l)),
    ).toBe(true);
  });

  it(
    'cancels a video being transcoded: FFmpeg stops, and nothing is left',
    async () => {
      const file = join(dir, 'lecture.mp4');
      execFileSync(FFMPEG, [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1920x1080:rate=25:duration=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=12',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-b:v',
        '1500k',
        '-c:a',
        'aac',
        '-shortest',
        file,
      ]);
      const body = readFileSync(file);
      const created = await moduleRef.get(CreateUpload).execute({
        createdBy: 'main-app',
        idempotencyKey: randomUUID(),
        assetType: 'video',
        fileName: 'lecture.mp4',
        contentType: 'video/mp4',
        sizeBytes: body.length,
      });
      if (created.instructions.mode !== 'single')
        throw new Error('single PUT expected');
      const put = await fetch(created.instructions.put.url, {
        method: 'PUT',
        headers: { ...created.instructions.put.headers },
        body: new Uint8Array(body),
      });
      expect(put.status).toBe(200);
      await moduleRef.get(CompleteUpload).execute(created.uploadId);
      const assetId = created.assetId;
      moduleRef.get(ProcessingJobConsumer).start();
      moduleRef.get(MaintenanceJobConsumer).start();

      // Wait until a rendition is being encoded.
      await vi.waitFor(
        async () => {
          const running = await prisma.processingTask.count({
            where: { status: 'running', processingJob: { assetId } },
          });
          expect(running).toBeGreaterThan(0);
        },
        { timeout: LONG, interval: 100 },
      );
      await sleep(300);

      await call('delete', `assets/${assetId}`).expect(202, {
        assetId,
        status: 'deleting',
      });

      // The maintenance consumer runs the delete job once the work has stopped.
      await vi.waitFor(
        async () => expect(await status(assetId)).toBe('deleted'),
        {
          timeout: 60_000,
          interval: 200,
        },
      );
      expect(logs).toContain(
        `Asset ${assetId} is deleting: stopping its processing`,
      );
      expect(await storedKeys(assetId)).toEqual([]);
      expect(await prisma.processingJob.count({ where: { assetId } })).toBe(0);
      // Not one rendition finished: the encoding was cut short, not waited for.
      expect(logs.some((l) => /^Task .* done$/.test(l))).toBe(false);
    },
    LONG,
  );
});
