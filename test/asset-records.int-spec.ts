import type { TestingModule } from '@nestjs/testing';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { AssetOutputRepository } from '../src/module/asset/application/ports/asset-output.repository.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { ProcessingJobRepository } from '../src/module/asset/application/ports/processing-job.repository.js';
import { UploadSessionRepository } from '../src/module/asset/application/ports/upload-session.repository.js';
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
    const open = () =>
      UploadSession.open({
        id: 'upl_A',
        assetId: 'ast_A',
        mode: 'multipart',
        objectKey: 'originals/ast_A/source',
        expectedSizeBytes: FIVE_GB,
        expectedContentType: 'video/mp4',
        expiresAt: T2,
        at: T0,
      });

    it('round-trips and is found by id, asset and object key', async () => {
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
      const second = UploadSession.open({
        ...open().toProps(),
        id: 'upl_B',
        objectKey: 'x',
        at: T0,
      });

      await expect(sessions.create(second)).rejects.toThrow();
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
