/**
 * Upload sessions end to end over HTTP, against MinIO (ADR 016). `fetch()` PUTs to the
 * presigned URLs play the browser. Multipart uses 5 MiB parts and a 5 MiB threshold here
 * (vitest.config.int.ts); the production defaults are 64 MiB.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { Clock } from '../src/common/clock/clock.js';
import { MultipartUploadNotFoundError } from '../src/common/storage/storage.errors.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { TransactionalPrisma } from '../src/lib/database/transactional-prisma.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import { ExpireUploadSessions } from '../src/module/asset/application/uploads/expire-upload-sessions.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';
import { FakeClock } from './support/fake-clock.js';

const MiB = 1024 ** 2;
const PART = 5 * MiB;
const PDF = Buffer.from('%PDF-1.7\n% upload session integration test\n');
const sha256 = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pdfUpload = {
  assetType: 'document',
  fileName: 'Week 1.pdf',
  contentType: 'application/pdf',
  sizeBytes: PDF.length,
};
const videoUpload = (sizeBytes: number) => ({
  assetType: 'video',
  fileName: 'Lecture 1.mp4',
  contentType: 'video/mp4',
  sizeBytes,
});

function internalApi(
  app: INestApplication<App>,
  token: () => string = () => serviceToken(),
) {
  const server = app.getHttpServer();
  const post = (path: string) =>
    request(server)
      .post(`/internal/v1/uploads${path}`)
      .set('Authorization', bearer(token()));
  return {
    create: (body: object, key: string = randomUUID()) =>
      post('').set('Idempotency-Key', key).send(body),
    signParts: (uploadId: string, partNumbers: number[]) =>
      post(`/${uploadId}/parts`).send({ partNumbers }),
    renewUrl: (uploadId: string) => post(`/${uploadId}/url`),
    complete: (uploadId: string, body: object = {}) =>
      post(`/${uploadId}/complete`).send(body),
  };
}
type InternalApi = ReturnType<typeof internalApi>;

/** The browser's PUT. Returns storage's HTTP status. */
async function put(
  url: string,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<number> {
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(body),
  });
  await res.arrayBuffer();
  return res.status;
}

/** Signs and uploads the given parts of `data` (5 MiB each). */
async function uploadParts(
  api: InternalApi,
  uploadId: string,
  data: Buffer,
  partNumbers: number[],
): Promise<void> {
  const res = await api.signParts(uploadId, partNumbers).expect(200);
  for (const { partNumber, url } of res.body.parts as {
    partNumber: number;
    url: string;
  }[]) {
    const chunk = data.subarray((partNumber - 1) * PART, partNumber * PART);
    expect(await put(url, chunk)).toBe(200);
  }
}

describe('Upload sessions (HTTP, MinIO)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let storage: StoragePort;
  let api: InternalApi;

  const rows = async (assetId: string) => ({
    asset: await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }),
    session: await prisma.uploadSession.findUniqueOrThrow({
      where: { assetId },
    }),
    jobs: await prisma.processingJob.findMany({ where: { assetId } }),
    events: (
      await prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { assetVersion: 'asc' },
      })
    ).map((e) => [e.eventType, e.assetVersion]),
  });

  beforeAll(async () => {
    app = await createApiApp();
    prisma = app.get(PrismaService);
    storage = app.get(StoragePort);
    api = internalApi(app);
  });
  beforeEach(() => resetDatabase(prisma));
  afterEach(async () => {
    vi.restoreAllMocks();
    // Storage isn't reset with the database: remove what this test uploaded.
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await storage.abortAllMultipartUploads(ObjectKeys.original(id));
      await storage.deletePrefix(ObjectKeys.originalsPrefix(id));
    }
  });
  afterAll(() => app.close());

  describe('single PUT', () => {
    it('uploads a small file with one PUT and reaches queued after complete', async () => {
      const created = await api.create(pdfUpload).expect(201);
      const { assetId, uploadId, upload } = created.body;

      expect(upload).toEqual({
        mode: 'single',
        method: 'PUT',
        url: expect.stringMatching(/^http/),
        headers: { 'Content-Type': 'application/pdf' },
        expiresAt: expect.any(String),
      });
      // URLs live an hour; the session a day.
      const now = Date.now();
      expect(Date.parse(upload.expiresAt) - now).toBeGreaterThan(3590_000);
      expect(Date.parse(upload.expiresAt) - now).toBeLessThanOrEqual(3600_000);
      expect(Date.parse(created.body.expiresAt) - now).toBeGreaterThan(
        86_390_000,
      );
      expect((await rows(assetId)).asset.status).toBe('pending_upload');

      expect(await put(upload.url, PDF, upload.headers)).toBe(200);
      const completed = await api.complete(uploadId).expect(200);

      expect(completed.body).toEqual({
        assetId,
        uploadId,
        status: 'queued',
        sizeBytes: PDF.length,
        completedAt: expect.any(String),
      });
      const after = await rows(assetId);
      expect(after.asset).toMatchObject({ status: 'queued', version: 3 });
      expect(after.session).toMatchObject({
        state: 'completed',
        fileName: 'Week 1.pdf',
        createdBy: 'main-app',
        storageUploadId: null,
      });
      expect(after.jobs).toEqual([
        expect.objectContaining({ pipeline: 'document', status: 'queued' }),
      ]);
      expect(after.events).toEqual([
        ['asset.uploaded', 2],
        ['asset.queued', 3],
      ]);
    });

    it('refuses to complete before the file is in storage, changing nothing', async () => {
      const { assetId, uploadId } = (await api.create(pdfUpload).expect(201))
        .body;

      const res = await api.complete(uploadId).expect(409);

      expect(res.body.errorCode).toBe('INCOMPLETE_UPLOAD');
      const after = await rows(assetId);
      expect(after.asset).toMatchObject({
        status: 'pending_upload',
        version: 1,
      });
      expect(after.session.state).toBe('open');
      expect(after.jobs).toEqual([]);
      expect(after.events).toEqual([]);
    });

    it('checks the size storage holds, not what anyone reports', async () => {
      const { assetId, uploadId } = (await api.create(pdfUpload).expect(201))
        .body;
      await storage.putObject({
        ...ObjectKeys.original(assetId),
        body: Buffer.concat([PDF, Buffer.from('extra')]),
        contentType: 'application/pdf',
      });

      const res = await api.complete(uploadId).expect(422);

      expect(res.body).toMatchObject({
        errorCode: 'UPLOAD_SIZE_MISMATCH',
        details: { expectedBytes: PDF.length, actualBytes: PDF.length + 5 },
      });
      expect((await rows(assetId)).asset.status).toBe('pending_upload');
    });

    it('signs a fresh PUT on demand, and refuses part URLs', async () => {
      const { uploadId } = (await api.create(pdfUpload).expect(201)).body;

      const renewed = await api.renewUrl(uploadId).expect(200);
      expect(renewed.body).toMatchObject({
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
      });
      expect(await put(renewed.body.url, PDF, renewed.body.headers)).toBe(200);
      await api.complete(uploadId).expect(200);

      const parts = await api.signParts(uploadId, [1]).expect(409);
      expect(parts.body.errorCode).toBe('UPLOAD_NOT_OPEN');
    });
  });

  describe('multipart', () => {
    const SIZE = 2 * PART + MiB; // 3 parts: 5 + 5 + 1 MiB
    const data = randomBytes(SIZE);

    it('uploads a large file in parts and completes from the parts storage lists, ignoring the client’s', async () => {
      const created = await api.create(videoUpload(SIZE)).expect(201);
      const { assetId, uploadId, upload } = created.body;
      expect(upload).toEqual({
        mode: 'multipart',
        partSizeBytes: PART,
        partCount: 3,
      });

      await uploadParts(api, uploadId, data, [1, 2]);
      await uploadParts(api, uploadId, data, [3]);
      const bogus = {
        parts: [1, 2, 3].map((partNumber) => ({
          partNumber,
          etag: '"00000000000000000000000000000000"',
          sizeBytes: 1,
        })),
      };
      const completed = await api.complete(uploadId, bogus).expect(200);

      expect(completed.body).toMatchObject({
        assetId,
        status: 'queued',
        sizeBytes: SIZE,
      });
      const original = ObjectKeys.original(assetId);
      expect(await storage.headObject(original)).toMatchObject({
        sizeBytes: SIZE,
        contentType: 'video/mp4',
      });
      const chunks: Buffer[] = [];
      for await (const chunk of await storage.getObjectStream(original)) {
        chunks.push(Buffer.from(chunk));
      }
      expect(sha256(Buffer.concat(chunks))).toBe(sha256(data));
      const after = await rows(assetId);
      expect(after.asset).toMatchObject({ status: 'queued', version: 3 });
      expect(after.jobs).toEqual([
        expect.objectContaining({ pipeline: 'video', status: 'queued' }),
      ]);
      expect(after.events).toEqual([
        ['asset.uploaded', 2],
        ['asset.queued', 3],
      ]);
    });

    it('answers INCOMPLETE_UPLOAD while a part is missing, changes nothing, and completes once it arrives', async () => {
      const { assetId, uploadId } = (
        await api.create(videoUpload(SIZE)).expect(201)
      ).body;
      await uploadParts(api, uploadId, data, [1, 3]);

      const early = await api.complete(uploadId).expect(409);

      expect(early.body).toMatchObject({
        errorCode: 'INCOMPLETE_UPLOAD',
        details: { missingPartNumbers: [2], missingPartCount: 1, partCount: 3 },
      });
      const before = await rows(assetId);
      expect(before.asset).toMatchObject({
        status: 'pending_upload',
        version: 1,
      });
      expect(before.session.state).toBe('open');
      expect(before.jobs).toEqual([]);
      expect(before.events).toEqual([]);
      // The multipart upload is untouched: storage still holds parts 1 and 3.
      const stored = await storage.listUploadedParts({
        ...ObjectKeys.original(assetId),
        uploadId: before.session.storageUploadId!,
      });
      expect(stored.map((p) => p.partNumber)).toEqual([1, 3]);

      await uploadParts(api, uploadId, data, [2]);
      await api.complete(uploadId).expect(200);
      expect((await rows(assetId)).asset.status).toBe('queued');
    });

    it('answers UPLOAD_SIZE_MISMATCH for a part of the wrong size, which can be uploaded again', async () => {
      const { assetId, uploadId } = (
        await api.create(videoUpload(SIZE)).expect(201)
      ).body;
      await uploadParts(api, uploadId, data, [1, 3]);
      const [part2] = (await api.signParts(uploadId, [2]).expect(200)).body
        .parts;
      expect(await put(part2.url, data.subarray(PART, 2 * PART - 1))).toBe(200);

      const res = await api.complete(uploadId).expect(422);

      expect(res.body).toMatchObject({
        errorCode: 'UPLOAD_SIZE_MISMATCH',
        details: { partNumber: 2, expectedBytes: PART, actualBytes: PART - 1 },
      });
      expect((await rows(assetId)).asset.status).toBe('pending_upload');

      await uploadParts(api, uploadId, data, [2]);
      await api.complete(uploadId).expect(200);
    });

    it('signs part URLs in batches within 1…partCount only', async () => {
      const { uploadId } = (await api.create(videoUpload(SIZE)).expect(201))
        .body;

      const ok = await api.signParts(uploadId, [3, 1, 1]).expect(200);
      expect(
        ok.body.parts.map((p: { partNumber: number }) => p.partNumber),
      ).toEqual([1, 3]);
      expect(
        Date.parse(ok.body.parts[0].expiresAt) - Date.now(),
      ).toBeLessThanOrEqual(3600_000);

      const outside = await api.signParts(uploadId, [2, 4]).expect(400);
      expect(outside.body).toMatchObject({
        errorCode: 'INVALID_PART_NUMBER',
        details: { invalidPartNumbers: [4], partCount: 3 },
      });

      const tooMany = await api
        .signParts(
          uploadId,
          Array.from({ length: 21 }, (_, i) => i + 1),
        )
        .expect(400);
      expect(tooMany.body.errorCode).toBe('VALIDATION_FAILED');

      const single = await api.renewUrl(uploadId).expect(409);
      expect(single.body.errorCode).toBe('UPLOAD_MODE_MISMATCH');
    });

    it('answers 404 for an unknown upload', async () => {
      const unknown = 'upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

      for (const res of [
        await api.complete(unknown),
        await api.signParts(unknown, [1]),
        await api.renewUrl(unknown),
      ]) {
        expect(res.status).toBe(404);
        expect(res.body.errorCode).toBe('UPLOAD_NOT_FOUND');
      }
    });
  });

  describe('completing twice', () => {
    it('returns the same result for a repeated complete call', async () => {
      const { assetId, uploadId, upload } = (
        await api.create(pdfUpload).expect(201)
      ).body;
      await put(upload.url, PDF, upload.headers);

      const first = await api.complete(uploadId).expect(200);
      const again = await api.complete(uploadId).expect(200);

      expect(again.body).toEqual(first.body);
      const after = await rows(assetId);
      expect(after.jobs).toHaveLength(1);
      expect(after.events).toHaveLength(2);
    });

    // Several rounds: losing the race can surface as a version conflict or, when the
    // loser reads the session before the winner's commit and the asset after it, as an
    // invalid transition. Both must end in the winner's result.
    it('lets exactly one of several concurrent completions commit, every caller getting its result', async () => {
      const size = PART + MiB;
      const data = randomBytes(size);
      for (let round = 0; round < 5; round++) {
        const { assetId, uploadId } = (
          await api.create(videoUpload(size)).expect(201)
        ).body;
        await uploadParts(api, uploadId, data, [1, 2]);

        const results = await Promise.all(
          [1, 2, 3].map(() => api.complete(uploadId)),
        );

        expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(results[1]!.body).toEqual(results[0]!.body);
        expect(results[2]!.body).toEqual(results[0]!.body);
        const after = await rows(assetId);
        expect(after.jobs).toHaveLength(1);
        expect(after.events).toEqual([
          ['asset.uploaded', 2],
          ['asset.queued', 3],
        ]);
      }
    });
    it('gives the loser the winner’s result when it reads the session before the winner commits and the asset after', async () => {
      const { assetId, uploadId, upload } = (
        await api.create(pdfUpload).expect(201)
      ).body;
      await put(upload.url, PDF, upload.headers);
      // Force the interleaving: the second asset read inside a transaction waits until the
      // first confirmation has committed.
      const assets = app.get(AssetRepository);
      const transactions = app.get(TransactionalPrisma);
      const findById = assets.findById.bind(assets);
      let readsInTransaction = 0;
      vi.spyOn(assets, 'findById').mockImplementation(async (id) => {
        if (transactions.inTransaction && ++readsInTransaction === 2) {
          await sleep(500);
        }
        return findById(id);
      });

      const results = await Promise.all([
        api.complete(uploadId),
        api.complete(uploadId),
      ]);

      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(results[1]!.body).toEqual(results[0]!.body);
      expect((await rows(assetId)).jobs).toHaveLength(1);
    });
  });

  describe('create-upload retries', () => {
    it('replays the same asset and session for the same key, with no second row', async () => {
      const key = randomUUID();
      const first = await api.create(pdfUpload, key).expect(201);
      const retry = await api.create(pdfUpload, key).expect(201);

      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.body).toEqual(first.body);
      expect(await prisma.asset.count()).toBe(1);
      expect(await prisma.uploadSession.count()).toBe(1);
    });

    it('finds the session by its key once the idempotency record is gone', async () => {
      const key = randomUUID();
      const first = await api.create(videoUpload(PART + 1), key).expect(201);
      await prisma.idempotencyRecord.deleteMany();

      const retry = await api.create(videoUpload(PART + 1), key).expect(201);

      expect(retry.headers['idempotent-replayed']).toBeUndefined();
      expect(retry.body).toEqual(first.body);
      expect(await prisma.asset.count()).toBe(1);

      await prisma.idempotencyRecord.deleteMany();
      const other = await api.create(videoUpload(PART + 2), key).expect(422);
      expect(other.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await prisma.asset.count()).toBe(1);
    });

    it('creates the multipart upload on retry after a crash between the database and storage', async () => {
      const key = randomUUID();
      vi.spyOn(storage, 'createMultipartUpload').mockRejectedValueOnce(
        new Error('storage unavailable'),
      );

      const crashed = await api
        .create(videoUpload(PART + MiB), key)
        .expect(500);
      expect(crashed.body.errorCode).toBe('INTERNAL_ERROR');
      const [orphan] = await prisma.uploadSession.findMany();
      expect(orphan).toMatchObject({ state: 'open', storageUploadId: null });

      const retry = await api.create(videoUpload(PART + MiB), key).expect(201);

      expect(retry.body).toMatchObject({
        assetId: orphan!.assetId,
        uploadId: orphan!.id,
        upload: { mode: 'multipart', partCount: 2 },
      });
      expect(await prisma.asset.count()).toBe(1);
      const session = await prisma.uploadSession.findUniqueOrThrow({
        where: { id: orphan!.id },
      });
      expect(session.storageUploadId).toEqual(expect.any(String));
      await expect(
        storage.listUploadedParts({
          ...ObjectKeys.original(orphan!.assetId),
          uploadId: session.storageUploadId!,
        }),
      ).resolves.toEqual([]);
    });

    it('answers 409 to a concurrent create with the same key, and makes one asset', async () => {
      const key = randomUUID();
      const createMultipart = storage.createMultipartUpload.bind(storage);
      vi.spyOn(storage, 'createMultipartUpload').mockImplementation(
        async (input) => {
          await sleep(500);
          return createMultipart(input);
        },
      );

      const [first, second] = await Promise.all([
        api.create(videoUpload(PART + 1), key),
        sleep(100).then(() => api.create(videoUpload(PART + 1), key)),
      ]);

      expect(first.status).toBe(201);
      expect(second.status).toBe(409);
      expect(second.body.errorCode).toBe('IDEMPOTENCY_KEY_IN_USE');
      expect(second.headers['retry-after']).toBe('1');
      expect(await prisma.asset.count()).toBe(1);
    });

    it('makes one asset when the same key races past the idempotency layer (the database decides)', async () => {
      const createUpload = app.get(CreateUpload);
      const command = {
        ...videoUpload(PART + 1),
        assetType: 'video' as const,
        createdBy: 'main-app',
        idempotencyKey: randomUUID(),
      };

      const results = await Promise.all(
        [1, 2, 3].map(() => createUpload.execute(command)),
      );

      expect(new Set(results.map((r) => r.assetId)).size).toBe(1);
      expect(new Set(results.map((r) => r.uploadId)).size).toBe(1);
      expect(await prisma.asset.count()).toBe(1);
      expect(await prisma.uploadSession.count()).toBe(1);
      // Only the recorded multipart upload is left: racing losers aborted their own.
      expect(
        await storage.abortAllMultipartUploads(
          ObjectKeys.original(results[0]!.assetId),
        ),
      ).toBe(1);
    });
  });

  describe('upload policy', () => {
    it('refuses a file over its type’s size limit', async () => {
      const res = await api
        .create({
          assetType: 'image',
          fileName: 'huge.png',
          contentType: 'image/png',
          sizeBytes: 50 * MiB + 1,
        })
        .expect(422);

      expect(res.body).toMatchObject({
        errorCode: 'UPLOAD_TOO_LARGE',
        details: { assetType: 'image', maxSizeBytes: 50 * MiB },
      });
      expect(await prisma.asset.count()).toBe(0);
    });

    it('refuses a type the asset type does not allow, and replays the refusal', async () => {
      const key = randomUUID();
      const disguised = {
        assetType: 'document',
        fileName: 'setup.pdf.exe',
        contentType: 'application/x-msdownload',
        sizeBytes: 1000,
      };

      const res = await api.create(disguised, key).expect(422);
      const retry = await api.create(disguised, key).expect(422);

      expect(res.body).toMatchObject({
        errorCode: 'CONTENT_TYPE_NOT_ALLOWED',
        details: { contentType: 'application/x-msdownload' },
      });
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(await prisma.asset.count()).toBe(0);
    });

    it('accepts any video/* type for video, and only allowlisted types for file', async () => {
      await api
        .create({ ...videoUpload(1000), contentType: 'video/quicktime' })
        .expect(201);
      await api
        .create({
          assetType: 'file',
          fileName: 'data.zip',
          contentType: 'application/zip',
          sizeBytes: 1000,
        })
        .expect(201);
      const refused = await api
        .create({
          assetType: 'file',
          fileName: 'setup.exe',
          contentType: 'application/x-msdownload',
          sizeBytes: 1000,
        })
        .expect(422);
      expect(refused.body.errorCode).toBe('CONTENT_TYPE_NOT_ALLOWED');
    });
  });
});

describe('Upload session expiry (HTTP, MinIO, controlled clock)', () => {
  const clock = new FakeClock(new Date());
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let storage: StoragePort;
  let api: InternalApi;
  let expiry: ExpireUploadSessions;
  const HOUR = 3600_000;

  beforeAll(async () => {
    app = await createApiApp({
      override: (builder) => builder.overrideProvider(Clock).useValue(clock),
    });
    prisma = app.get(PrismaService);
    storage = app.get(StoragePort);
    expiry = app.get(ExpireUploadSessions);
    api = internalApi(app, () => serviceToken({ now: clock.now() }));
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    clock.set(new Date());
  });
  afterEach(async () => {
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await storage.abortAllMultipartUploads(ObjectKeys.original(id));
      await storage.deletePrefix(ObjectKeys.originalsPrefix(id));
    }
  });
  afterAll(() => app.close());

  it('expires abandoned sessions after TTL + grace: aborts multipart, deletes objects, sets expired', async () => {
    const data = randomBytes(PART + MiB);
    // An abandoned multipart upload with one part, plus an orphan upload storage started
    // for the same key whose id was never recorded (a crash right after creating it).
    const multipart = (await api.create(videoUpload(data.length)).expect(201))
      .body;
    await uploadParts(api, multipart.uploadId, data, [1]);
    const orphan = await storage.createMultipartUpload({
      ...ObjectKeys.original(multipart.assetId),
      contentType: 'video/mp4',
    });
    // A single PUT that was uploaded but never completed.
    const single = (await api.create(pdfUpload).expect(201)).body;
    expect(await put(single.upload.url, PDF, single.upload.headers)).toBe(200);
    // A session completed in time is left alone.
    const done = (await api.create(pdfUpload).expect(201)).body;
    await put(done.upload.url, PDF, done.upload.headers);
    await api.complete(done.uploadId).expect(200);

    clock.advance(24 * HOUR);
    // Past its TTL a session takes no completion and no URLs, before any sweep runs.
    expect(
      (await api.complete(single.uploadId).expect(409)).body.errorCode,
    ).toBe('UPLOAD_EXPIRED');
    expect(
      (await api.signParts(multipart.uploadId, [2]).expect(409)).body.errorCode,
    ).toBe('UPLOAD_EXPIRED');
    // Within the grace period the sweep waits.
    expect(await expiry.run()).toBe(0);

    clock.advance(5 * 60_000);
    expect(await expiry.run()).toBe(2);

    for (const { assetId } of [multipart, single]) {
      const asset = await prisma.asset.findUniqueOrThrow({
        where: { id: assetId },
      });
      expect(asset).toMatchObject({ status: 'expired', version: 2 });
      expect(
        (await prisma.uploadSession.findUniqueOrThrow({ where: { assetId } }))
          .state,
      ).toBe('expired');
      expect(
        (await prisma.outboxEvent.findMany({ where: { assetId } })).map(
          (e) => e.eventType,
        ),
      ).toEqual(['asset.expired']);
      expect(await storage.headObject(ObjectKeys.original(assetId))).toBeNull();
    }
    const session = await prisma.uploadSession.findUniqueOrThrow({
      where: { id: multipart.uploadId },
    });
    for (const uploadId of [session.storageUploadId!, orphan.uploadId]) {
      await expect(
        storage.listUploadedParts({
          ...ObjectKeys.original(multipart.assetId),
          uploadId,
        }),
      ).rejects.toBeInstanceOf(MultipartUploadNotFoundError);
    }
    expect(
      (await prisma.asset.findUniqueOrThrow({ where: { id: done.assetId } }))
        .status,
    ).toBe('queued');
    expect(
      await storage.headObject(ObjectKeys.original(done.assetId)),
    ).toMatchObject({ sizeBytes: PDF.length });

    // Safe to run again: nothing left to do.
    expect(await expiry.run()).toBe(0);
    expect(
      (await api.complete(single.uploadId).expect(409)).body.errorCode,
    ).toBe('UPLOAD_EXPIRED');
  });

  it('never issues a URL that outlives its session', async () => {
    const { uploadId } = (await api.create(pdfUpload).expect(201)).body;
    clock.advance(24 * HOUR - 10 * 60_000); // 10 minutes left

    const renewed = await api.renewUrl(uploadId).expect(200);

    expect(Date.parse(renewed.body.expiresAt) - clock.now().getTime()).toBe(
      10 * 60_000,
    );
  });
});
