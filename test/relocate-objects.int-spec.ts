/**
 * The one-off moves to the current key layout, against PostgreSQL and the MinIO test buckets:
 * pre-Task-12 delivered files to `outputs/{assetId}/file` (ADR 023 §2), pre-Task-13 originals
 * to `originals/{assetType}/{assetId}/source` (ADR 024).
 */
import { randomUUID } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { CoreModule } from '../src/common/core.module.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { AppConfigModule } from '../src/config/config.module.js';
import { PrismaModule } from '../src/lib/database/prisma.module.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { StorageModule } from '../src/lib/storage/storage.module.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import {
  relocateDeliveredFiles,
  relocateOriginals,
} from '../src/runtime/maintenance/relocate-objects.js';
import { resetDatabase } from './support/database.js';

describe('relocating stored objects', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let storage: StoragePort;
  let ids: IdGenerator;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, CoreModule, PrismaModule, StorageModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    ids = moduleRef.get(IdGenerator);
  });
  beforeEach(() => resetDatabase(prisma));
  afterAll(() => moduleRef.close());

  async function published(
    kind: 'document' | 'image_original',
    oldKey: (id: string) => string,
    contentType: string,
  ) {
    const assetId = ids.generate('ast');
    const now = new Date();
    await prisma.asset.create({
      data: {
        id: assetId,
        type: kind === 'document' ? 'document' : 'image',
        status: 'ready',
        version: 6,
        statusChangedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    });
    const key = oldKey(assetId);
    const body = Buffer.from(`bytes of ${randomUUID()}`);
    await storage.putObject({ bucket: 'outputs', key, body, contentType });
    await prisma.assetOutput.create({
      data: {
        id: ids.generate('out'),
        assetId,
        kind,
        objectKey: key,
        metadata: { contentType },
        createdAt: now,
      },
    });
    return { assetId, key, body };
  }

  it('lists on a dry run, then moves each file to its fixed key, once', async () => {
    const doc = await published(
      'document',
      (id) => `outputs/${id}/file/Week_1_notes.pdf`,
      'application/pdf',
    );
    const image = await published(
      'image_original',
      (id) => `outputs/${id}/images/original.png`,
      'image/png',
    );

    const dry = await relocateDeliveredFiles({ prisma, storage, apply: false });
    expect(dry.pending.map((p) => p.from)).toEqual([doc.key, image.key]);
    expect(
      await storage.headObject({ bucket: 'outputs', key: doc.key }),
    ).not.toBeNull();

    const run = await relocateDeliveredFiles({ prisma, storage, apply: true });
    expect(run.moved).toBe(2);

    for (const { assetId, key, body } of [doc, image]) {
      const target = ObjectKeys.deliveredFile(assetId);
      expect(await storage.headObject({ bucket: 'outputs', key })).toBeNull();
      const head = await storage.headObject(target);
      expect(head).toMatchObject({ sizeBytes: body.length });
      const row = await prisma.assetOutput.findFirstOrThrow({
        where: { assetId },
      });
      expect(row.objectKey).toBe(target.key);
      await storage.deleteObject(target);
    }
    // Nothing left: a second run moves nothing.
    expect(
      await relocateDeliveredFiles({ prisma, storage, apply: true }),
    ).toEqual({ moved: 0, pending: [] });
  });

  it('moves settled originals under their type, and leaves busy ones for later', async () => {
    const now = new Date();
    async function legacyUpload(
      type: 'video' | 'document',
      status: 'ready' | 'processing' | 'expired',
      stored: boolean,
    ) {
      const assetId = ids.generate('ast');
      await prisma.asset.create({
        data: {
          id: assetId,
          type,
          status,
          version: 4,
          statusChangedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
      const key = `originals/${assetId}/source`;
      if (stored) {
        await storage.putObject({
          bucket: 'originals',
          key,
          body: Buffer.from(assetId),
          contentType: 'video/mp4',
        });
      }
      await prisma.uploadSession.create({
        data: {
          id: ids.generate('upl'),
          assetId,
          mode: 'single',
          state: status === 'expired' ? 'expired' : 'completed',
          objectKey: key,
          expectedSizeBytes: BigInt(assetId.length),
          expectedContentType: 'video/mp4',
          fileName: 'lecture.mp4',
          createdBy: 'main-app',
          idempotencyKey: ids.generate('req'),
          expiresAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
      return { assetId, key };
    }
    const ready = await legacyUpload('video', 'ready', true);
    const expired = await legacyUpload('document', 'expired', false);
    const busy = await legacyUpload('video', 'processing', true);

    const dry = await relocateOriginals({ prisma, storage, apply: false });
    expect(dry.pending.map((p) => p.assetId)).toEqual([
      ready.assetId,
      expired.assetId,
    ]);

    expect(
      (await relocateOriginals({ prisma, storage, apply: true })).moved,
    ).toBe(2);

    const target = ObjectKeys.original('video', ready.assetId);
    expect(await storage.headObject(target)).toMatchObject({
      sizeBytes: ready.assetId.length,
    });
    expect(
      await storage.headObject({ bucket: 'originals', key: ready.key }),
    ).toBeNull();
    const sessionKey = async (assetId: string) =>
      (await prisma.uploadSession.findUniqueOrThrow({ where: { assetId } }))
        .objectKey;
    expect(await sessionKey(ready.assetId)).toBe(target.key);
    expect(await sessionKey(expired.assetId)).toBe(
      ObjectKeys.original('document', expired.assetId).key,
    );
    // Still processing: left at the old key, for the next run.
    expect(await sessionKey(busy.assetId)).toBe(busy.key);
    expect(
      await storage.headObject({ bucket: 'originals', key: busy.key }),
    ).not.toBeNull();

    await storage.deleteObject(target);
    await storage.deleteObject({ bucket: 'originals', key: busy.key });
  });
});
