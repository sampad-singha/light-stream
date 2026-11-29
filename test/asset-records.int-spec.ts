import type { TestingModule } from '@nestjs/testing';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { AssetOutputRepository } from '../src/module/asset/application/ports/asset-output.repository.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { ProcessingJobRepository } from '../src/module/asset/application/ports/processing-job.repository.js';
import {
  DuplicateUploadRequestError,
  UploadSessionRepository,
} from '../src/module/asset/application/ports/upload-session.repository.js';
import { Asset } from '../src/module/asset/domain/asset.js';
import { ProcessingJob } from '../src/module/asset/domain/processing-job.js';
import { UploadSession } from '../src/module/asset/domain/upload-session.js';
import { createPersistenceModule, resetDatabase } from './support/database.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const T1 = new Date('2026-01-01T00:01:00.000Z');
const T2 = new Date('2026-01-01T00:02:00.000Z');
const FIVE_GB = 5 * 1024 ** 3; // above 32-bit range: proves the BIGINT column round-trips

describe('UploadSession, ProcessingJob and AssetOutput repositories (Prisma)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let sessions: UploadSessionRepository;
  let jobs: ProcessingJobRepository;
  let outputs: AssetOutputRepository;

  beforeAll(async () => {
    moduleRef = await createPersistenceModule();
    prisma = moduleRef.get(PrismaService);
    sessions = moduleRef.get(UploadSessionRepository);
    jobs = moduleRef.get(ProcessingJobRepository);
    outputs = moduleRef.get(AssetOutputRepository);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    await moduleRef
      .get(AssetRepository)
      .create(Asset.create({ id: 'ast_A', type: 'video', at: T0 }));
  });

  afterAll(() => moduleRef.close());

  describe('UploadSessionRepository', () => {
    const open = (
      overrides: Partial<Parameters<typeof UploadSession.open>[0]> = {},
    ) =>
      UploadSession.open({
        id: 'upl_A',
        assetId: 'ast_A',
        objectKey: 'originals/ast_A/source',
        plan: {
          mode: 'multipart',
          partSizeBytes: 64 * 1024 ** 2,
          partCount: 80,
        },
        expectedSizeBytes: FIVE_GB,
        expectedContentType: 'video/mp4',
        fileName: 'Lecture 1.mp4',
        createdBy: 'main-app',
        idempotencyKey: 'key-A',
        expiresAt: T2,
        at: T0,
        ...overrides,
      });

    it('round-trips and is found by id, asset, object key and idempotency key', async () => {
      await sessions.create(open());

      const byId = await sessions.findById('upl_A');
      expect(byId?.toProps()).toEqual(open().toProps());
      expect((await sessions.findByAssetId('ast_A'))?.id).toBe('upl_A');
      expect(
        (await sessions.findByObjectKey('originals/ast_A/source'))?.id,
      ).toBe('upl_A');
      expect(
        await sessions.findByObjectKey('originals/other/source'),
      ).toBeNull();
      expect(
        (await sessions.findByIdempotencyKey('main-app', 'key-A'))?.id,
      ).toBe('upl_A');
      expect(
        await sessions.findByIdempotencyKey('another-caller', 'key-A'),
      ).toBeNull();
    });

    it('persists a state change', async () => {
      await sessions.create(open());
      const session = (await sessions.findById('upl_A'))!;

      session.complete(T1);
      await sessions.save(session);

      expect((await sessions.findById('upl_A'))?.toProps()).toMatchObject({
        state: 'completed',
        completedAt: T1,
        updatedAt: T1,
      });
    });

    it('allows only one session per asset', async () => {
      await sessions.create(open());

      await expect(
        sessions.create(
          open({ id: 'upl_B', objectKey: 'x', idempotencyKey: 'key-B' }),
        ),
      ).rejects.toThrow();
    });

    it('allows one session per Idempotency-Key and caller, and says so', async () => {
      await moduleRef
        .get(AssetRepository)
        .create(Asset.create({ id: 'ast_B', type: 'video', at: T0 }));
      await sessions.create(open());
      const sameKey = open({
        id: 'upl_B',
        assetId: 'ast_B',
        objectKey: 'originals/ast_B/source',
      });

      await expect(sessions.create(sameKey)).rejects.toBeInstanceOf(
        DuplicateUploadRequestError,
      );
      // Another caller may use the same key.
      await sessions.create(
        open({
          id: 'upl_B',
          assetId: 'ast_B',
          objectKey: 'originals/ast_B/source',
          createdBy: 'another-caller',
        }),
      );
    });

    it('records the storage upload id once (compare-and-set)', async () => {
      await sessions.create(open());

      expect(await sessions.recordStorageUploadId('upl_A', 'mpu-1', T1)).toBe(
        true,
      );
      expect(await sessions.recordStorageUploadId('upl_A', 'mpu-2', T1)).toBe(
        false,
      );
      expect((await sessions.findById('upl_A'))?.storageUploadId).toBe('mpu-1');
    });

    it('lists open sessions past a cutoff, oldest first', async () => {
      const assets = moduleRef.get(AssetRepository);
      for (const id of ['B', 'C', 'D']) {
        await assets.create(
          Asset.create({ id: `ast_${id}`, type: 'video', at: T0 }),
        );
      }
      const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
      await sessions.create(open({ expiresAt: at(3) }));
      await sessions.create(
        open({
          id: 'upl_B',
          assetId: 'ast_B',
          objectKey: 'b',
          idempotencyKey: 'b',
          expiresAt: at(1),
        }),
      );
      await sessions.create(
        open({
          id: 'upl_C',
          assetId: 'ast_C',
          objectKey: 'c',
          idempotencyKey: 'c',
          expiresAt: at(9),
        }),
      );
      const done = open({
        id: 'upl_D',
        assetId: 'ast_D',
        objectKey: 'd',
        idempotencyKey: 'd',
        expiresAt: at(1),
      });
      done.complete(T1);
      await sessions.create(done);

      const due = await sessions.listOpenExpiredBefore(at(5), 10);

      expect(due.map((s) => s.id)).toEqual(['upl_B', 'upl_A']);
      expect(
        (await sessions.listOpenExpiredBefore(at(5), 1)).map((s) => s.id),
      ).toEqual(['upl_B']);
    });

    it('refuses a part layout on a single-PUT session (CHECK constraint)', async () => {
      await sessions.create(open({ plan: { mode: 'single' } }));

      await expect(
        prisma.uploadSession.update({
          where: { id: 'upl_A' },
          data: { partCount: 3 },
        }),
      ).rejects.toThrow();
    });
  });

  describe('ProcessingJobRepository', () => {
    it('round-trips checkpoints, attempts and progress', async () => {
      const job = ProcessingJob.create({
        id: 'job_A',
        assetId: 'ast_A',
        pipeline: 'video',
        at: T0,
      });
      await jobs.create(job);

      const loaded = (await jobs.findById('job_A'))!;
      loaded.start(T1);
      loaded.completeStep('validation', T1);
      loaded.completeStep('metadata_extraction', T2);
      loaded.reportProgress(40, T2);
      await jobs.save(loaded);

      const reloaded = (await jobs.findById('job_A'))!;
      expect(reloaded.toProps()).toEqual(loaded.toProps());
      expect(reloaded.checkpoints).toEqual([
        { step: 'validation', completedAt: T1 },
        { step: 'metadata_extraction', completedAt: T2 },
      ]);
      expect(reloaded.isStepDone('metadata_extraction')).toBe(true);
    });

    it('lists an asset’s jobs oldest first', async () => {
      await jobs.create(
        ProcessingJob.create({
          id: 'job_2',
          assetId: 'ast_A',
          pipeline: 'video',
          at: T1,
        }),
      );
      await jobs.create(
        ProcessingJob.create({
          id: 'job_1',
          assetId: 'ast_A',
          pipeline: 'video',
          at: T0,
        }),
      );

      expect((await jobs.listByAsset('ast_A')).map((j) => j.id)).toEqual([
        'job_1',
        'job_2',
      ]);
    });
  });

  describe('AssetOutputRepository', () => {
    const poster = {
      id: 'out_1',
      assetId: 'ast_A',
      kind: 'poster' as const,
      objectKey: 'outputs/ast_A/v1/poster.jpg',
      profileVersion: 1,
      metadata: { width: 1280, height: 720 },
      createdAt: T0,
    };

    it('stores object keys and metadata', async () => {
      await outputs.addMany([poster]);

      expect(await outputs.listByAsset('ast_A')).toEqual([poster]);
    });

    it('is idempotent on object key, so a retried step can re-add its outputs', async () => {
      await outputs.addMany([poster]);
      await outputs.addMany([{ ...poster, id: 'out_2', createdAt: T1 }]);

      expect(await outputs.listByAsset('ast_A')).toEqual([poster]);
    });
  });

  it('deleting an asset row cascades to its records', async () => {
    await jobs.create(
      ProcessingJob.create({
        id: 'job_A',
        assetId: 'ast_A',
        pipeline: 'video',
        at: T0,
      }),
    );

    await prisma.asset.delete({ where: { id: 'ast_A' } });

    expect(await prisma.processingJob.count()).toBe(0);
  });
});
