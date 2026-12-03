/**
 * The object-event backup trigger (ADR 017) on the real worker module, against PostgreSQL
 * and MinIO, with an in-memory source standing in for the queue.
 */
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { ObjectEventSource } from '../src/common/object-events/object-event-source.port.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { ConfirmUpload } from '../src/module/asset/application/uploads/confirm-upload.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import {
  CreateUpload,
  type CreatedUpload,
} from '../src/module/asset/application/uploads/create-upload.js';
import { UploadUrls } from '../src/module/asset/application/uploads/upload-urls.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import {
  ObjectEventConsumer,
  ObjectEventConsumerSettings,
} from '../src/module/asset/interfaces/events/object-event.consumer.js';
import { ApiModule } from '../src/runtime/api.module.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { resetDatabase } from './support/database.js';
import { FakeObjectEventSource } from './support/fake-object-event-source.js';

const MiB = 1024 ** 2;
const PART = 5 * MiB;
const PDF = Buffer.from('%PDF-1.7\n% object event test\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function put(
  url: string,
  body: Buffer,
  headers: Record<string, string> = {},
) {
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(body),
  });
  await res.arrayBuffer();
  expect(res.status).toBe(200);
}

describe('Object events (worker, fake source, MinIO)', () => {
  const settings: {
    enabled: boolean;
    batchSize: number;
    pollIntervalMs: number;
  } = { enabled: false, batchSize: 10, pollIntervalMs: 5000 };
  const source = new FakeObjectEventSource();
  let moduleRef: TestingModule;
  let consumer: ObjectEventConsumer;
  let prisma: PrismaService;
  let storage: StoragePort;
  let createUpload: CreateUpload;
  const logs: Record<'log' | 'warn' | 'error' | 'debug', string[]> = {
    log: [],
    warn: [],
    error: [],
    debug: [],
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(ObjectEventSource)
      .useValue(source)
      .overrideProvider(ObjectEventConsumerSettings)
      .useValue(settings)
      .compile();
    await moduleRef.init();
    consumer = moduleRef.get(ObjectEventConsumer);
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    createUpload = moduleRef.get(CreateUpload);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    source.reset();
    Object.assign(settings, {
      enabled: false,
      batchSize: 10,
      pollIntervalMs: 5000,
    });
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
      await storage.abortAllMultipartUploads(ObjectKeys.original(id));
      await storage.deletePrefix(ObjectKeys.originalsPrefix(id));
    }
  });

  afterAll(() => moduleRef.close());

  const newPdfUpload = () =>
    createUpload.execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: 'document',
      fileName: 'Week 1.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    });

  /** A single PUT whose bytes are in storage, without any complete call. */
  async function uploadedPdf(): Promise<CreatedUpload & { key: string }> {
    const created = await newPdfUpload();
    if (created.instructions.mode !== 'single')
      throw new Error('expected single');
    const { url, headers } = created.instructions.put;
    await put(url, PDF, { ...headers });
    return { ...created, key: ObjectKeys.original(created.assetId).key };
  }

  const state = async (assetId: string) => ({
    status: (await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }))
      .status,
    jobs: await prisma.processingJob.count({ where: { assetId } }),
    events: (
      await prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { assetVersion: 'asc' },
      })
    ).map((e) => e.eventType),
  });
  const inboxRow = (messageId: string) =>
    prisma.inboxMessage.findUnique({
      where: { source_messageId: { source: 'fake', messageId } },
    });

  it('confirms a single PUT from its object event, with no complete call', async () => {
    const upload = await uploadedPdf();
    const messageId = source.publish({
      key: upload.key,
      sizeBytes: PDF.length,
    });

    expect(await consumer.pollOnce()).toBe(1);

    expect(await state(upload.assetId)).toEqual({
      status: 'queued',
      jobs: 1,
      events: ['asset.uploaded', 'asset.queued'],
    });
    expect(source.pending).toBe(0);
    expect((await inboxRow(messageId))?.processedAt).toEqual(expect.any(Date));
    expect(logs.log.join('\n')).toContain(
      `confirmed upload ${upload.uploadId}`,
    );
  });

  it('acknowledges only after the database commit', async () => {
    const upload = await uploadedPdf();
    source.publish({ key: upload.key });
    const statusAtAck: string[] = [];
    const acknowledge = source.acknowledge.bind(source);
    vi.spyOn(source, 'acknowledge').mockImplementation(async (receipts) => {
      statusAtAck.push((await state(upload.assetId)).status);
      return acknowledge(receipts);
    });

    await consumer.pollOnce();

    expect(statusAtAck).toEqual(['queued']);
  });

  it('drops a redelivered message as a duplicate, and confirms only once', async () => {
    const upload = await uploadedPdf();
    const messageId = source.publish({ key: upload.key });
    await consumer.pollOnce();

    // The same message again (e.g. the ack was lost), and a second notification for the key.
    source.publish({ key: upload.key }, messageId);
    source.publish({ key: upload.key });
    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect(await state(upload.assetId)).toMatchObject({ jobs: 1 });
    expect(logs.debug.join('\n')).toContain('was already processed');
    expect(logs.debug.join('\n')).toContain('was already confirmed');
  });

  it('acknowledges an event for a session the complete call already confirmed', async () => {
    const upload = await uploadedPdf();
    await moduleRef.get(CompleteUpload).execute(upload.uploadId);
    source.publish({ key: upload.key });

    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect(await state(upload.assetId)).toEqual({
      status: 'queued',
      jobs: 1,
      events: ['asset.uploaded', 'asset.queued'],
    });
  });

  it('acknowledges an event for a key no upload owns, with a warning', async () => {
    source.publish({ key: 'originals/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW/source' });
    source.publish({ key: 'somewhere/else.bin' });

    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect(logs.warn).toHaveLength(2);
    expect(logs.warn[0]).toContain('no upload session owns key');
  });

  it('acknowledges a malformed message, logging an error', async () => {
    source.publishMalformed('body is not JSON');

    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect(logs.error.join('\n')).toContain(
      'malformed and was dropped: body is not JSON',
    );
  });

  it('acknowledges and ignores an event that is not object-created', async () => {
    const upload = await uploadedPdf();
    source.publish({
      key: upload.key,
      type: 'other',
      providerAction: 'DeleteObject',
    });

    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect((await state(upload.assetId)).status).toBe('pending_upload');
    expect(logs.warn.join('\n')).toContain('DeleteObject');
  });

  it('acknowledges an event the use case refuses for good (size mismatch)', async () => {
    const created = await newPdfUpload();
    const key = ObjectKeys.original(created.assetId);
    await storage.putObject({
      ...key,
      body: Buffer.concat([PDF, Buffer.from('more')]),
      contentType: 'application/pdf',
    });
    source.publish({ key: key.key });

    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect((await state(created.assetId)).status).toBe('pending_upload');
    expect(logs.warn.join('\n')).toContain('UPLOAD_SIZE_MISMATCH');
  });

  it('leaves a message unacknowledged on a transient failure, and confirms it on redelivery', async () => {
    const upload = await uploadedPdf();
    const messageId = source.publish({ key: upload.key });
    vi.spyOn(storage, 'headObject').mockRejectedValueOnce(
      new Error('storage unavailable'),
    );

    await consumer.pollOnce();

    expect(source.acknowledged).toEqual([]);
    expect((await state(upload.assetId)).status).toBe('pending_upload');
    const row = await inboxRow(messageId);
    expect(row).toMatchObject({ processedAt: null });
    expect(logs.warn.join('\n')).toContain('it will be delivered again');

    source.expireLeases();
    await consumer.pollOnce();

    expect(source.pending).toBe(0);
    expect(await state(upload.assetId)).toMatchObject({
      status: 'queued',
      jobs: 1,
    });
  });

  it('sends a message that keeps failing to the dead-letter queue after the retry limit', async () => {
    const upload = await uploadedPdf();
    source.publish({ key: upload.key });
    vi.spyOn(moduleRef.get(ConfirmUpload), 'execute').mockRejectedValue(
      new Error('database unavailable'),
    );

    for (let attempt = 1; attempt <= 5; attempt++) {
      await consumer.pollOnce();
      source.expireLeases();
    }

    expect(source.pending).toBe(0);
    expect(source.deadLetters).toHaveLength(1);
    expect(source.deadLetters[0]!.attempts).toBe(5);
  });

  it('confirms a multipart upload whose storage completion committed but whose DB commit did not', async () => {
    const data = Buffer.alloc(PART + MiB, 7);
    const created = await createUpload.execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: 'video',
      fileName: 'Lecture.mp4',
      contentType: 'video/mp4',
      sizeBytes: data.length,
    });
    const parts = await moduleRef
      .get(UploadUrls)
      .signParts(created.uploadId, [1, 2]);
    for (const part of parts) {
      await put(
        part.url,
        data.subarray((part.partNumber - 1) * PART, part.partNumber * PART),
      );
    }
    // The complete call's storage step succeeded, then the process died before ConfirmUpload.
    const location = ObjectKeys.original(created.assetId);
    const session = await prisma.uploadSession.findUniqueOrThrow({
      where: { id: created.uploadId },
    });
    const stored = await storage.listUploadedParts({
      ...location,
      uploadId: session.storageUploadId!,
    });
    await storage.completeMultipartUpload({
      ...location,
      uploadId: session.storageUploadId!,
      parts: stored,
    });
    source.publish({
      key: location.key,
      providerAction: 'CompleteMultipartUpload',
    });

    await consumer.pollOnce();

    expect(await state(created.assetId)).toEqual({
      status: 'queued',
      jobs: 1,
      events: ['asset.uploaded', 'asset.queued'],
    });
  });

  describe('polling loop', () => {
    it('re-polls at once after a full batch, waits after a partial one, and stops promptly', async () => {
      Object.assign(settings, {
        enabled: true,
        batchSize: 2,
        pollIntervalMs: 10_000,
      });
      const uploads = await Promise.all([1, 2, 3].map(() => uploadedPdf()));
      for (const u of uploads) source.publish({ key: u.key });

      consumer.start();
      for (let i = 0; i < 100 && source.pending > 0; i++) await sleep(50);

      expect(source.pending).toBe(0);
      // Full batch (2), then at once the rest (1); then it waits 10 s, so no third poll yet.
      expect(source.receiveCalls).toEqual([2, 2]);
      const started = Date.now();
      await consumer.stop();
      expect(Date.now() - started).toBeLessThan(1000);
      for (const u of uploads) {
        expect((await state(u.assetId)).status).toBe('queued');
      }
    });

    it('keeps polling after the source fails', async () => {
      Object.assign(settings, {
        enabled: true,
        batchSize: 10,
        pollIntervalMs: 20,
      });
      const receive = source.receive.bind(source);
      vi.spyOn(source, 'receive')
        .mockRejectedValueOnce(new Error('queue unreachable'))
        .mockImplementation(receive);
      const upload = await uploadedPdf();
      source.publish({ key: upload.key });

      consumer.start();
      for (let i = 0; i < 100 && source.pending > 0; i++) await sleep(20);
      await consumer.stop();

      expect(logs.error.join('\n')).toContain(
        'Polling object events failed: queue unreachable',
      );
      expect((await state(upload.assetId)).status).toBe('queued');
    });
  });

  it('does not start with the default source (none)', async () => {
    const worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await worker.init();
    try {
      expect(worker.get(ObjectEventSource).name).toBe('none');
      expect(logs.log.join('\n')).toContain(
        'Object event consumer is off (source: none)',
      );
    } finally {
      await worker.close();
    }
  });

  it('is not part of the api runtime', async () => {
    const api = await Test.createTestingModule({
      imports: [ApiModule],
    }).compile();
    try {
      expect(() => api.get(ObjectEventConsumer)).toThrow();
      expect(() => api.get(ObjectEventSource)).toThrow();
    } finally {
      await api.close();
    }
  });
});
