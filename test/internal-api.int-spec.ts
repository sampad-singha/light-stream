import { readFile } from 'node:fs/promises';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { Clock } from '../src/common/clock/clock.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { AssetOutputRepository } from '../src/module/asset/application/ports/asset-output.repository.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { Asset } from '../src/module/asset/domain/asset.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';

describe('internal API (/internal/v1)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createApiApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(() => resetDatabase(prisma));
  afterAll(() => app.close());

  const get = (path: string) =>
    request(app.getHttpServer()).get(path).set('Authorization', bearer());
  const post = (path: string, body: object = {}) =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', bearer())
      .send(body);

  /** A video that has been uploaded and processed into a poster. */
  async function seedAsset(): Promise<string> {
    const ids = app.get(IdGenerator);
    const at = app.get(Clock).now();
    const asset = Asset.create({ id: ids.generate('ast'), type: 'video', at });
    await app.get(AssetRepository).create(asset);
    asset.transitionTo('uploaded', { at });
    await app.get(AssetRepository).save(asset);
    await app.get(AssetOutputRepository).addMany([
      {
        id: ids.generate('out'),
        assetId: asset.id,
        kind: 'poster',
        objectKey: ObjectKeys.poster(asset.id, 1).key,
        profileVersion: 1,
        metadata: {},
        createdAt: at,
      },
    ]);
    return asset.id;
  }

  describe('GET /assets/{assetId}', () => {
    it('returns the technical view, and never a storage key or URL', async () => {
      const assetId = await seedAsset();

      const res = await get(`/internal/v1/assets/${assetId}`).expect(200);

      expect(res.body).toEqual({
        assetId,
        type: 'video',
        status: 'uploaded',
        version: 2,
        attached: false,
        referenceCount: 0,
        errorCode: null,
        detectedContentType: null,
        profileVersion: null,
        metadata: {},
        outputs: [{ kind: 'poster', profileVersion: 1 }],
        createdAt: expect.stringMatching(/Z$/),
        updatedAt: expect.stringMatching(/Z$/),
      });
      expect(JSON.stringify(res.body)).not.toMatch(
        /outputs\/|originals\/|poster\.jpg|https?:/,
      );
    });

    it('answers 404 ASSET_NOT_FOUND for an unknown asset', async () => {
      const res = await get(
        '/internal/v1/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
      ).expect(404);

      expect(res.body.errorCode).toBe('ASSET_NOT_FOUND');
    });

    it('answers 400 VALIDATION_FAILED for a malformed id', async () => {
      const res = await get('/internal/v1/assets/not-an-asset').expect(400);

      expect(res.body).toMatchObject({
        errorCode: 'VALIDATION_FAILED',
        details: { issues: [{ message: 'must be an asset id (ast_…)' }] },
      });
    });
  });

  describe('POST /assets/batch-get', () => {
    it('returns found assets in request order, once each, and lists unknown ids', async () => {
      const first = await seedAsset();
      const second = await seedAsset();
      const unknown = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

      const res = await post('/internal/v1/assets/batch-get', {
        assetIds: [second, unknown, first, second],
      }).expect(200);

      expect(
        res.body.assets.map((a: { assetId: string }) => a.assetId),
      ).toEqual([second, first]);
      expect(res.body.notFound).toEqual([unknown]);
    });

    it.each([
      ['an empty list', { assetIds: [] }],
      [
        'more than 100 ids',
        {
          assetIds: Array.from(
            { length: 101 },
            () => 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
          ),
        },
      ],
      ['a malformed id', { assetIds: ['upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW'] }],
      ['no body', {}],
    ])('answers 400 for %s', async (_case, body) => {
      const res = await post('/internal/v1/assets/batch-get', body).expect(400);

      expect(res.body.errorCode).toBe('VALIDATION_FAILED');
      expect(res.body.details.issues[0].path).toMatch(/^assetIds/);
    });
  });

  describe('admin retry', () => {
    it('authenticates and validates first, then looks the asset up', async () => {
      const assetId = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

      const admin = bearer(serviceToken({ scope: 'streaming:admin' }));
      const retry = (id: string) =>
        request(app.getHttpServer())
          .post(`/internal/v1/assets/${id}/retry`)
          .set('Authorization', admin);

      await retry('not-an-id').expect(400);
      const res = await retry(assetId).expect(404);
      expect(res.body.errorCode).toBe('ASSET_NOT_FOUND');
    });
  });

  describe('correlation id and error shape', () => {
    it('echoes a valid X-Correlation-Id in the header and the error body', async () => {
      const res = await get(
        '/internal/v1/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
      )
        .set('X-Correlation-Id', 'main-trace-42')
        .expect(404);

      expect(res.headers['x-correlation-id']).toBe('main-trace-42');
      expect(res.body.correlationId).toBe('main-trace-42');
    });

    it('replaces an unsafe X-Correlation-Id with a generated one', async () => {
      const res = await get('/internal/v1/nothing-here')
        .set('X-Correlation-Id', 'bad id with spaces')
        .expect(404);

      expect(res.headers['x-correlation-id']).toMatch(/^req_[0-9A-Z]{26}$/);
      expect(res.body).toEqual({
        errorCode: 'NOT_FOUND',
        message: 'Cannot GET /internal/v1/nothing-here',
        correlationId: res.headers['x-correlation-id'],
      });
    });
  });

  describe('OpenAPI contract', () => {
    it('serves exactly the committed docs/openapi.json', async () => {
      const committed = JSON.parse(await readFile('docs/openapi.json', 'utf8'));

      const res = await get('/internal/v1/openapi.json').expect(200);

      expect(res.body).toEqual(committed);
    });
  });
});

describe('worker runtime', () => {
  it('serves no internal API routes, only health', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    const worker = moduleRef.createNestApplication<INestApplication<App>>({
      logger: false,
    });
    await worker.init();
    try {
      await request(worker.getHttpServer()).get('/health/live').expect(200);
      for (const path of [
        '/internal/v1/openapi.json',
        '/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
        '/uploads',
      ]) {
        await request(worker.getHttpServer())
          .get(path)
          .set('Authorization', bearer())
          .expect(404);
      }
    } finally {
      await worker.close();
    }
  });
});
