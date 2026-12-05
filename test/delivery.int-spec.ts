/**
 * Delivery sessions and the admin block (ADR 023) through the real api runtime, against
 * PostgreSQL. Tokens are checked with the reference verifier, the same spec the edge Worker
 * implements (docs/delivery-token-vectors.json ties the two).
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { EdgeDenyList } from '../src/common/edge/edge-deny-list.port.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { verifyDeliveryToken } from '../src/lib/delivery/delivery-token.js';
import { DeliverySigningKey } from '../src/lib/delivery/hmac-delivery-token-signer.js';
import { DeliverySettings } from '../src/module/delivery/application/delivery-settings.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';

const KEY = {
  keyId: 'dk-int-1',
  secret: 'integration-test-delivery-secret-0123456789',
};
const MEDIA = 'https://media.example.test';
const H = 3_600_000;
const settings = {
  baseUrl: MEDIA,
  lifetimes: {
    play: { extraMs: H, minMs: H, maxMs: 6 * H },
    viewMs: 24 * H,
    downloadMs: H,
  },
  denyListTtlMs: 24 * H,
} satisfies DeliverySettings;

class RecordingDenyList extends EdgeDenyList {
  readonly name = 'recording';
  readonly enabled = true;
  readonly blocks: Parameters<EdgeDenyList['block']>[0][] = [];
  block(input: Parameters<EdgeDenyList['block']>[0]): Promise<void> {
    this.blocks.push(input);
    return Promise.resolve();
  }
}

describe('Delivery sessions and the admin block (api)', () => {
  const denyList = new RecordingDenyList();
  let app: INestApplication<App>;
  let bare: INestApplication<App>;
  let prisma: PrismaService;
  let ids: IdGenerator;

  beforeAll(async () => {
    app = await createApiApp({
      override: (b) =>
        b
          .overrideProvider(DeliverySigningKey)
          .useValue(KEY)
          .overrideProvider(DeliverySettings)
          .useValue(settings)
          .overrideProvider(EdgeDenyList)
          .useValue(denyList),
    });
    // Nothing configured: what a fresh environment answers.
    bare = await createApiApp({
      override: (b) =>
        b
          .overrideProvider(DeliverySigningKey)
          .useValue({ keyId: undefined, secret: undefined })
          .overrideProvider(DeliverySettings)
          .useValue({ ...settings, baseUrl: undefined }),
    });
    prisma = app.get(PrismaService);
    ids = app.get(IdGenerator);
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    denyList.blocks.length = 0;
  });
  afterAll(async () => {
    await app.close();
    await bare.close();
  });

  const post = (
    path: string,
    body: object,
    target = app,
    token = serviceToken(),
  ) =>
    request(target.getHttpServer())
      .post(`/internal/v1/${path}`)
      .set('Authorization', bearer(token))
      .send(body);

  async function asset(input: {
    type: 'video' | 'document' | 'image' | 'file';
    status?: 'ready' | 'processing';
    metadata?: object;
    detectedContentType?: string;
    profileVersion?: number | null;
    outputs?: { kind: string; key: string; metadata?: object }[];
    fileName?: string;
  }): Promise<string> {
    const id = ids.generate('ast');
    const now = new Date();
    await prisma.asset.create({
      data: {
        id,
        type: input.type,
        status: input.status ?? 'ready',
        version: 6,
        metadata: input.metadata ?? {},
        detectedContentType: input.detectedContentType ?? null,
        profileVersion: input.profileVersion ?? null,
        statusChangedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    });
    for (const output of input.outputs ?? []) {
      await prisma.assetOutput.create({
        data: {
          id: ids.generate('out'),
          assetId: id,
          kind: output.kind as never,
          objectKey: output.key.replace('{id}', id),
          metadata: output.metadata ?? {},
          createdAt: now,
        },
      });
    }
    if (input.fileName) {
      await prisma.uploadSession.create({
        data: {
          id: ids.generate('upl'),
          assetId: id,
          mode: 'single',
          state: 'completed',
          objectKey: `originals/${id}/source`,
          expectedSizeBytes: 10n,
          expectedContentType: 'application/pdf',
          fileName: input.fileName,
          createdBy: 'main-app',
          idempotencyKey: ids.generate('req'),
          expiresAt: now,
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    return id;
  }

  const video = (extra: Parameters<typeof asset>[0] | object = {}) =>
    asset({
      type: 'video',
      metadata: { durationSeconds: 7200 },
      profileVersion: 1,
      outputs: [
        { kind: 'hls_master', key: 'outputs/{id}/v1/master.m3u8' },
        { kind: 'poster', key: 'outputs/{id}/v1/poster.jpg' },
      ],
      ...extra,
    });

  /** The token in a delivery URL, checked as the edge would. */
  function verify(
    url: string,
    scope: 'play' | 'view' | 'download',
    assetId: string,
    pv?: number,
  ) {
    const path = new URL(url).pathname.split('/');
    const token = scope === 'play' ? path[4]! : path[3]!;
    return verifyDeliveryToken(
      token,
      { scope, assetId, ...(pv === undefined ? {} : { profileVersion: pv }) },
      {
        keys: { [KEY.keyId]: KEY.secret },
        nowSeconds: Math.floor(Date.now() / 1000),
      },
    );
  }

  const near = (date: string, msFromNow: number) =>
    expect(Math.abs(Date.parse(date) - (Date.now() + msFromNow))).toBeLessThan(
      5_000,
    );

  describe('playback-sessions', () => {
    it('signs a play URL for a ready video: duration + 1 h, the profile version in the path', async () => {
      const id = await video();

      const res = await post('playback-sessions', {
        assetId: id,
        sessionId: 'sess_42',
      }).expect(200);

      expect(res.body.url).toMatch(
        new RegExp(`^${MEDIA}/play/${id}/v1/v1\\.[^/]+/master\\.m3u8$`),
      );
      expect(res.body.baseUrl).toBe(res.body.url.replace(/master\.m3u8$/, ''));
      expect(res.body.profileVersion).toBe(1);
      near(res.body.expiresAt, 3 * H);
      const verdict = verify(res.body.url, 'play', id, 1);
      expect(verdict).toMatchObject({
        ok: true,
        claims: { aid: id, scp: 'play', pv: 1, kid: KEY.keyId, sid: 'sess_42' },
      });
      expect(verdict.ok && verdict.claims.exp * 1000).toBe(
        Date.parse(res.body.expiresAt),
      );
    });

    it('caps a long video’s token at 6 h', async () => {
      const id = await video({ metadata: { durationSeconds: 8 * 3600 } });

      const res = await post('playback-sessions', { assetId: id }).expect(200);

      near(res.body.expiresAt, 6 * H);
    });
  });

  describe('view-sessions', () => {
    it('signs view URLs for an image and its variants', async () => {
      const id = await asset({
        type: 'image',
        detectedContentType: 'image/png',
        outputs: [
          {
            kind: 'image_original',
            key: 'outputs/{id}/file',
            metadata: { width: 2000, height: 1000 },
          },
          {
            kind: 'image_variant',
            key: 'outputs/{id}/images/w1280.webp',
            metadata: { name: 'w1280', width: 1280, height: 640 },
          },
          {
            kind: 'image_variant',
            key: 'outputs/{id}/images/w320.webp',
            metadata: { name: 'w320', width: 320, height: 160 },
          },
        ],
      });

      const res = await post('view-sessions', { assetId: id }).expect(200);

      expect(res.body.url).toBe(`${res.body.baseUrl}file`);
      expect(res.body.variants).toEqual([
        {
          name: 'w320',
          width: 320,
          height: 160,
          url: `${res.body.baseUrl}images/w320.webp`,
        },
        {
          name: 'w1280',
          width: 1280,
          height: 640,
          url: `${res.body.baseUrl}images/w1280.webp`,
        },
      ]);
      near(res.body.expiresAt, 24 * H);
      expect(verify(res.body.url, 'view', id)).toMatchObject({ ok: true });
    });

    it('signs a video’s poster', async () => {
      const id = await video();

      const res = await post('view-sessions', { assetId: id }).expect(200);

      expect(res.body.url).toBe(`${res.body.baseUrl}v1/poster.jpg`);
      expect(res.body.variants).toEqual([]);
    });
  });

  describe('download-sessions', () => {
    it('names the file as uploaded, with the extension of its real type', async () => {
      const id = await asset({
        type: 'document',
        detectedContentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        outputs: [{ kind: 'document', key: 'outputs/{id}/file' }],
        fileName: 'Week 1 notes.pdf',
      });

      const res = await post('download-sessions', { assetId: id }).expect(200);

      expect(res.body.fileName).toBe('Week 1 notes.docx');
      expect(res.body.url).toMatch(/\/Week%201%20notes\.docx$/);
      near(res.body.expiresAt, H);
      expect(verify(res.body.url, 'download', id)).toMatchObject({ ok: true });
    });

    it('uses the name Main gives, encoded in the last path segment', async () => {
      const id = await asset({
        type: 'file',
        detectedContentType: 'application/zip',
        outputs: [{ kind: 'file', key: 'outputs/{id}/file' }],
        fileName: 'x.zip',
      });

      const res = await post('download-sessions', {
        assetId: id,
        fileName: '講義 資料.zip',
      }).expect(200);

      expect(res.body.fileName).toBe('講義 資料.zip');
      expect(decodeURIComponent(res.body.url.split('/').pop())).toBe(
        '講義 資料.zip',
      );
    });
  });

  describe('errors', () => {
    it('answers 404 for an unknown asset and 409 for one that isn’t ready', async () => {
      const notReady = await video({ status: 'processing' });

      const missing = await post('playback-sessions', {
        assetId: ids.generate('ast'),
      }).expect(404);
      const early = await post('playback-sessions', {
        assetId: notReady,
      }).expect(409);

      expect(missing.body.errorCode).toBe('ASSET_NOT_FOUND');
      expect(early.body).toMatchObject({
        errorCode: 'ASSET_NOT_READY',
        details: { status: 'processing' },
      });
    });

    it('answers 422 NOT_DELIVERABLE when the scope doesn’t fit the asset', async () => {
      const doc = await asset({
        type: 'document',
        outputs: [{ kind: 'document', key: 'outputs/{id}/file' }],
      });
      const clip = await video({ outputs: [] });

      const play = await post('playback-sessions', { assetId: doc }).expect(
        422,
      );
      await post('view-sessions', { assetId: doc }).expect(422);
      await post('view-sessions', { assetId: clip }).expect(422); // no poster
      await post('download-sessions', { assetId: clip }).expect(422);

      expect(play.body).toMatchObject({
        errorCode: 'NOT_DELIVERABLE',
        details: { assetType: 'document', scope: 'play' },
      });
    });

    it('refuses an unknown field and a bad session id (400)', async () => {
      const id = await video();

      await post('playback-sessions', { assetId: id, userId: 'u-1' }).expect(
        400,
      );
      await post('playback-sessions', {
        assetId: id,
        sessionId: 'has spaces',
      }).expect(400);
    });

    it('answers 503 DELIVERY_NOT_CONFIGURED without a base URL and key', async () => {
      const id = await video();

      const res = await post('playback-sessions', { assetId: id }, bare).expect(
        503,
      );

      expect(res.body.errorCode).toBe('DELIVERY_NOT_CONFIGURED');
    });
  });

  describe('admin block', () => {
    const admin = () => serviceToken({ scope: 'streaming:admin' });

    it('writes the asset to the edge deny list for 24 h', async () => {
      const id = await video();

      const res = await post(
        `admin/assets/${id}/block`,
        { reason: 'takedown request' },
        app,
        admin(),
      ).expect(200);

      expect(res.body.assetId).toBe(id);
      near(res.body.blockedUntil, 24 * H);
      expect(denyList.blocks).toEqual([
        expect.objectContaining({
          assetId: id,
          ttlMs: 24 * H,
          reason: 'takedown request',
          blockedBy: 'main-app',
        }),
      ]);
    });

    it('needs streaming:admin, an existing asset, and a configured deny list', async () => {
      const id = await video();

      await post(`admin/assets/${id}/block`, {}, app).expect(403);
      await post(
        `admin/assets/${ids.generate('ast')}/block`,
        {},
        app,
        admin(),
      ).expect(404);
      const off = await post(
        `admin/assets/${id}/block`,
        {},
        bare,
        admin(),
      ).expect(503);

      expect(off.body.errorCode).toBe('EDGE_DENY_LIST_NOT_CONFIGURED');
      expect(denyList.blocks).toEqual([]);
    });
  });
});
