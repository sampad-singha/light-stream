/**
 * The processing pipelines (Task 8, ADR 019) end to end: real uploads to MinIO, the real
 * worker module with production pipelines (plus video, which production registers only in
 * Task 9), BullMQ on the test Redis, and FFmpeg from PATH.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import sharp from 'sharp';
import { FileTypeDetector } from '../src/common/media/file-type-detector.port.js';
import {
  IMMUTABLE_CACHE_CONTROL,
  StoragePort,
} from '../src/common/storage/storage.port.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { PipelineHandlers } from '../src/module/asset/application/processing/pipeline-handlers.js';
import { PipelineSettings } from '../src/module/asset/application/processing/pipeline-settings.js';
import { ProcessingPipelines } from '../src/module/asset/application/processing/processing-pipelines.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import type { AssetType } from '../src/module/asset/domain/asset-status.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { pipelineSettingsFromEnv } from '../src/module/asset/infrastructure/pipeline-settings.from-env.js';
import { ProcessingJobConsumer } from '../src/module/asset/interfaces/jobs/processing-job.consumer.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { resetDatabase } from './support/database.js';
import { clearTestQueues } from './support/setup-redis.js';
import { TEST_JOB_QUEUE_PREFIX } from './support/test-env.js';
import {
  compileWorkerProcess,
  spawnWorkerProcess,
  type WorkerProcess,
} from './support/worker-process.js';
import { buildZip, officeFile, zipBomb } from './support/zip-builder.js';

const OFFICE = 'application/vnd.openxmlformats-officedocument';
const DOCX = `${OFFICE}.wordprocessingml.document`;
const PPTX = `${OFFICE}.presentationml.presentation`;
const XLSX = `${OFFICE}.spreadsheetml.sheet`;
const PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
);
/** A Windows executable's first bytes: "MZ", padding. */
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(512, 0x90)]);
const NOISE = Buffer.from([0x00, 0x13, 0x37, 0x00, 0xff, 0x10, 0x00, 0x42]);

/** A PNG header announcing width × height, with no pixel data: enough for header checks. */
function pngHeader(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('Processing pipelines (worker, MinIO, BullMQ, FFmpeg)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let storage: StoragePort;
  let consumer: ProcessingJobConsumer;
  let settings: PipelineSettings;
  let queues: Record<'document' | 'image' | 'video', Queue>;
  let fixtures: string;
  const logs: Record<'log' | 'warn' | 'error' | 'debug', string[]> = {
    log: [],
    warn: [],
    error: [],
    debug: [],
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(PipelineSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          (settings = pipelineSettingsFromEnv(config)),
      })
      // Production pipelines, plus video (production registers it in Task 9).
      .overrideProvider(PipelineHandlers)
      .useFactory({
        inject: [ProcessingPipelines],
        factory: (pipelines: ProcessingPipelines) =>
          pipelines.registry().register('video', pipelines.handler('video')),
      })
      .overrideProvider(JobQueueSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          Object.assign(jobQueueSettingsFromEnv(config), {
            backoff: { baseMs: 100, maxMs: 400, jitter: 0 },
            lockDurationMs: 1000,
            stalledCheckIntervalMs: 500,
          }),
      })
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    consumer = moduleRef.get(ProcessingJobConsumer);
    const connection = {
      prefix: TEST_JOB_QUEUE_PREFIX,
      connection: { url: process.env.REDIS_URL! },
    };
    queues = {
      document: new Queue('document', connection),
      image: new Queue('image', connection),
      video: new Queue('video', connection),
    };
    fixtures = mkdtempSync(join(tmpdir(), 'pipelines-'));
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    await clearTestQueues(process.env.REDIS_URL);
    Object.assign(settings.imageVariants, { enabled: false });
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
      await storage.deletePrefix(ObjectKeys.outputsPrefix(id));
    }
  });

  afterAll(async () => {
    await Promise.all(Object.values(queues).map((q) => q.close()));
    rmSync(fixtures, { recursive: true, force: true });
    await moduleRef.close();
  });

  /** An upload whose bytes are in storage and whose complete call succeeded: `queued`. */
  async function uploaded(
    assetType: AssetType,
    contentType: string,
    fileName: string,
    body: Buffer,
  ): Promise<{ assetId: string; jobId: string }> {
    const created = await moduleRef.get(CreateUpload).execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType,
      fileName,
      contentType,
      sizeBytes: body.length,
    });
    if (created.instructions.mode !== 'single') throw new Error('single PUT');
    const res = await fetch(created.instructions.put.url, {
      method: 'PUT',
      headers: { ...created.instructions.put.headers },
      body: new Uint8Array(body),
    });
    expect(res.status).toBe(200);
    await moduleRef.get(CompleteUpload).execute(created.uploadId);
    const job = await prisma.processingJob.findFirstOrThrow({
      where: { assetId: created.assetId },
    });
    return { assetId: created.assetId, jobId: job.id };
  }

  /** Waits until the job is finished, then returns the asset, job, outputs and events. */
  async function processed(assetId: string, jobId: string) {
    await vi.waitFor(
      async () => {
        const job = await prisma.processingJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        expect(['succeeded', 'failed']).toContain(job.status);
      },
      { timeout: 30_000, interval: 50 },
    );
    return {
      asset: await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }),
      job: await prisma.processingJob.findUniqueOrThrow({
        where: { id: jobId },
      }),
      outputs: await prisma.assetOutput.findMany({ where: { assetId } }),
      events: (
        await prisma.outboxEvent.findMany({
          where: { assetId },
          orderBy: { assetVersion: 'asc' },
        })
      ).map((e) => e.eventType),
    };
  }

  const steps = (job: { checkpoints: unknown }) =>
    (job.checkpoints as { step: string }[]).map((c) => c.step);

  /** The BullMQ job, once BullMQ has recorded the outcome too. */
  async function queueJob(
    queue: keyof typeof queues,
    jobId: string,
    state: string,
  ) {
    await vi.waitFor(async () =>
      expect(await queues[queue].getJobState(jobId)).toBe(state),
    );
    return (await queues[queue].getJob(jobId))!;
  }

  describe('documents', () => {
    it('a PDF reaches ready: validated, published as itself under its file name', async () => {
      const { assetId, jobId } = await uploaded(
        'document',
        'application/pdf',
        'Week 1 notes.pdf',
        PDF,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        detectedContentType: 'application/pdf',
        metadata: { sizeBytes: PDF.length },
        errorCode: null,
      });
      expect(state.job).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(steps(state.job)).toEqual([
        'validation',
        'metadata_extraction',
        'publishing',
        'finalizing',
      ]);
      expect(state.events).toEqual([
        'asset.uploaded',
        'asset.queued',
        'asset.processing.started',
        'asset.processing.completed',
      ]);
      expect(state.outputs).toEqual([
        expect.objectContaining({
          kind: 'document',
          objectKey: `outputs/${assetId}/file/Week_1_notes.pdf`,
          metadata: { contentType: 'application/pdf', sizeBytes: PDF.length },
        }),
      ]);
      expect(
        await storage.headObject(
          ObjectKeys.documentFile(assetId, 'Week 1 notes.pdf'),
        ),
      ).toMatchObject({
        sizeBytes: PDF.length,
        contentType: 'application/pdf',
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      });
    });

    it.each([
      ['DOCX', DOCX, 'Syllabus.docx', officeFile('docx')],
      ['PPTX', PPTX, 'Lecture 3.pptx', officeFile('pptx')],
    ])('a %s reaches ready', async (_name, type, fileName, body) => {
      const { assetId, jobId } = await uploaded(
        'document',
        type,
        fileName,
        body,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        detectedContentType: type,
      });
      expect(state.outputs).toHaveLength(1);
    });

    it('serves a document under the extension of its real type', async () => {
      // Declared as a PDF, really a DOCX: allowed for documents, so it passes as a DOCX.
      const { assetId, jobId } = await uploaded(
        'document',
        'application/pdf',
        'notes.pdf',
        officeFile('docx'),
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        detectedContentType: DOCX,
      });
      expect(state.outputs[0]?.objectKey).toBe(
        `outputs/${assetId}/file/notes.docx`,
      );
      expect(logs.log).toContainEqual(
        `Asset ${assetId} was declared application/pdf but is ${DOCX}; using ${DOCX}`,
      );
    });
  });

  describe('rejections fail on the first attempt (permanent)', () => {
    it.each([
      ['a renamed .exe disguised as a PDF', EXE, 'TYPE_NOT_ALLOWED'],
      [
        'bytes of no known type, declared as a PDF',
        NOISE,
        'UNSUPPORTED_FILE_TYPE',
      ],
      [
        'a DOCX with VBA macros',
        officeFile('docx', { macros: true }),
        'MACRO_ENABLED_DOCUMENT',
      ],
      [
        'a ZIP pretending to be a DOCX',
        buildZip([{ name: 'a.txt', data: 'a' }]),
        'TYPE_NOT_ALLOWED',
      ],
      [
        'a DOCX without a readable directory',
        officeFile('docx').subarray(0, 200),
        'CORRUPT_FILE',
      ],
    ])('%s → %s', async (_name, body, errorCode) => {
      const { assetId, jobId } = await uploaded(
        'document',
        body === EXE || body === NOISE ? 'application/pdf' : DOCX,
        'syllabus.pdf',
        body,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({ status: 'failed', errorCode });
      expect(state.job).toMatchObject({
        status: 'failed',
        attempts: 1,
        errorCode,
      });
      expect(state.events.at(-1)).toBe('asset.processing.failed');
      expect(state.outputs).toEqual([]);
      const job = await queueJob('document', jobId, 'failed');
      expect(job.attemptsMade).toBe(1);
      expect(logs.warn).toContainEqual(
        expect.stringContaining(`rejected the file with ${errorCode}`),
      );
      expect(logs.error).toEqual([]);
    });

    it('fails an image larger than the pixel limit, from its header alone', async () => {
      const { assetId, jobId } = await uploaded(
        'image',
        'image/png',
        'huge.png',
        pngHeader(10_000, 10_000),
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'IMAGE_DIMENSIONS_TOO_LARGE',
      });
      expect(state.job.attempts).toBe(1);
    });

    it('fails a file that changed size after the upload (SIZE_MISMATCH)', async () => {
      const { assetId, jobId } = await uploaded(
        'document',
        'application/pdf',
        'a.pdf',
        PDF,
      );
      // Replaced in storage after the upload was verified.
      await storage.putObject({
        ...ObjectKeys.original(assetId),
        body: Buffer.concat([PDF, PDF]),
        contentType: 'application/pdf',
      });
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'SIZE_MISMATCH',
      });
      expect(state.job.attempts).toBe(1);
    });
  });

  describe('images', () => {
    it('a PNG declared as JPEG passes, as image/png, with its dimensions', async () => {
      const png = await sharp({
        create: { width: 800, height: 600, channels: 3, background: '#28a' },
      })
        .png()
        .toBuffer();
      const { assetId, jobId } = await uploaded(
        'image',
        'image/jpeg',
        'photo.jpg',
        png,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        detectedContentType: 'image/png',
        metadata: { sizeBytes: png.length, width: 800, height: 600 },
      });
      expect(steps(state.job)).toEqual([
        'validation',
        'metadata_extraction',
        'image_variants',
        'publishing',
        'finalizing',
      ]);
      // Variants are off by default: the original is the only output.
      expect(state.outputs).toEqual([
        expect.objectContaining({
          kind: 'image_original',
          objectKey: `outputs/${assetId}/images/original.png`,
          metadata: {
            contentType: 'image/png',
            sizeBytes: png.length,
            width: 800,
            height: 600,
          },
        }),
      ]);
      expect(
        await storage.headObject(
          ObjectKeys.imageVariant(assetId, 'original', 'png'),
        ),
      ).toMatchObject({ contentType: 'image/png' });
      expect(logs.log).toContainEqual(
        `Asset ${assetId} was declared image/jpeg but is image/png; using image/png`,
      );
    });

    it('with variants on: WebP, smaller widths only, upright, without EXIF', async () => {
      settings.imageVariants.enabled = true;
      // 1000×600 stored, EXIF orientation 6: displayed 600 wide and 1000 tall.
      const jpeg = await sharp({
        create: { width: 1000, height: 600, channels: 3, background: '#a52' },
      })
        .jpeg()
        .withMetadata({ orientation: 6, exif: { IFD0: { Artist: 'someone' } } })
        .toBuffer();
      const { assetId, jobId } = await uploaded(
        'image',
        'image/jpeg',
        'p.jpg',
        jpeg,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        metadata: { width: 600, height: 1000 },
      });
      // 640 and 1280 are wider than the image: never upscaled.
      const variants = state.outputs.filter((o) => o.kind === 'image_variant');
      expect(variants).toEqual([
        expect.objectContaining({
          objectKey: `outputs/${assetId}/images/w320.webp`,
          metadata: expect.objectContaining({
            contentType: 'image/webp',
            width: 320,
            height: 533,
          }),
        }),
      ]);
      const chunks: Buffer[] = [];
      for await (const chunk of await storage.getObjectStream(
        ObjectKeys.imageVariant(assetId, 'w320', 'webp'),
      )) {
        chunks.push(Buffer.from(chunk as Uint8Array));
      }
      const stored = Buffer.concat(chunks);
      const meta = await sharp(stored).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 320, height: 533 });
      expect(meta.exif).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
    });
  });

  describe('generic files', () => {
    it.each([
      [
        'a ZIP',
        'application/zip',
        'bundle.zip',
        buildZip([{ name: 'a.txt', data: 'a' }]),
        'application/zip',
      ],
      [
        'a CSV',
        'text/csv',
        'grades.csv',
        Buffer.from('name,score\nAda,10\n'),
        'text/csv',
      ],
      [
        'a text file',
        'text/plain',
        'readme.txt',
        Buffer.from('Read me.\n'),
        'text/plain',
      ],
      ['an XLSX', XLSX, 'sheet.xlsx', officeFile('xlsx'), XLSX],
      [
        'a JSON file',
        'application/json',
        'data.json',
        Buffer.from('{"a":1}'),
        'application/json',
      ],
    ])(
      '%s reaches ready, published unchanged',
      async (_name, type, fileName, body, detected) => {
        const { assetId, jobId } = await uploaded('file', type, fileName, body);
        consumer.start();

        const state = await processed(assetId, jobId);

        expect(state.asset).toMatchObject({
          status: 'ready',
          detectedContentType: detected,
        });
        expect(steps(state.job)).toEqual([
          'validation',
          'metadata_extraction',
          'content_scan',
          'publishing',
          'finalizing',
        ]);
        expect(state.outputs).toEqual([
          expect.objectContaining({
            kind: 'file',
            objectKey: `outputs/${assetId}/file/${fileName}`,
          }),
        ]);
      },
    );

    it('rejects an executable declared as a ZIP (TYPE_NOT_ALLOWED)', async () => {
      const { assetId, jobId } = await uploaded(
        'file',
        'application/zip',
        'tools.zip',
        EXE,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'TYPE_NOT_ALLOWED',
      });
      expect(state.job.attempts).toBe(1);
    });

    it('stores a zip bomb as is, reading only its directory and never downloading it', async () => {
      const bomb = zipBomb(16, 64); // ~1 GiB inflated
      expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
      const reads: { start: number; end: number }[] = [];
      const getObjectStream = storage.getObjectStream.bind(storage);
      vi.spyOn(storage, 'getObjectStream').mockImplementation(
        async (location) => {
          expect(location.range).toBeDefined(); // never the whole object
          reads.push({
            start: location.range!.start,
            end: location.range!.end ?? Infinity,
          });
          return getObjectStream(location);
        },
      );
      const { assetId, jobId } = await uploaded(
        'file',
        'application/zip',
        'bomb.zip',
        bomb,
      );
      const heapBefore = process.memoryUsage().heapUsed;
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'ready',
        detectedContentType: 'application/zip',
      });
      const bytesRead = reads.reduce(
        (sum, r) => sum + Math.min(r.end, bomb.length - 1) - r.start + 1,
        0,
      );
      // The head, the end-record window and the directory: a small fraction of the file,
      // and nothing like the gigabyte it inflates to. Published by a copy inside storage.
      expect(bytesRead).toBeLessThan(200 * 1024);
      expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(
        100 * 1024 * 1024,
      );
      expect(
        (await storage.headObject(ObjectKeys.documentFile(assetId, 'bomb.zip')))
          ?.sizeBytes,
      ).toBe(bomb.length);
    });
  });

  describe('retries and checkpoints', () => {
    it('retries a storage error during validation (transient), then reaches ready', async () => {
      const { assetId, jobId } = await uploaded(
        'document',
        'application/pdf',
        'a.pdf',
        PDF,
      );
      vi.spyOn(storage, 'headObject').mockRejectedValueOnce(
        new Error('storage unavailable'),
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.status).toBe('ready');
      expect(state.job.attempts).toBe(2);
      expect(logs.warn).toContainEqual(
        expect.stringContaining(
          'attempt 1/5 failed with PROCESSING_FAILED: storage unavailable',
        ),
      );
      // BullMQ counts every finished attempt: the failure, then the success.
      expect(
        (await queueJob('document', jobId, 'completed')).attemptsMade,
      ).toBe(2);
    });

    it('resumes from the last checkpoint after a failure mid-pipeline', async () => {
      const { assetId, jobId } = await uploaded(
        'document',
        'application/pdf',
        'a.pdf',
        PDF,
      );
      vi.spyOn(storage, 'copyObject').mockRejectedValueOnce(
        new Error('connection reset'),
      );
      const detect = vi.spyOn(moduleRef.get(FileTypeDetector), 'detect');
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.status).toBe('ready');
      expect(state.job.attempts).toBe(2);
      // Validation ran once: the retry started at publishing.
      expect(detect).toHaveBeenCalledTimes(1);
      expect(steps(state.job)).toEqual([
        'validation',
        'metadata_extraction',
        'publishing',
        'finalizing',
      ]);
    });

    describe('a worker killed mid-pipeline', () => {
      let worker: WorkerProcess | undefined;

      beforeAll(() => compileWorkerProcess(), 120_000);

      afterEach(async () => {
        await worker?.kill();
        worker = undefined;
      });

      it('resumes on another worker from the last checkpoint', async () => {
        const { assetId, jobId } = await uploaded(
          'document',
          'application/pdf',
          'a.pdf',
          PDF,
        );
        // A real worker process runs validation and metadata, then hangs while publishing.
        worker = spawnWorkerProcess('hang-on-publish');
        await vi.waitFor(
          () =>
            expect(worker!.output()).toContain(
              `PUBLISHING outputs/${assetId}/`,
            ),
          { timeout: 30_000, interval: 100 },
        );
        const midway = await prisma.processingJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        expect(steps(midway)).toEqual(['validation', 'metadata_extraction']);

        await worker.kill();
        const detect = vi.spyOn(moduleRef.get(FileTypeDetector), 'detect');
        consumer.start();
        const state = await processed(assetId, jobId);

        expect(state.asset.status).toBe('ready');
        expect(detect).not.toHaveBeenCalled(); // validation was not repeated
        expect(state.job.attempts).toBe(2);
        expect(steps(state.job)).toEqual([
          'validation',
          'metadata_extraction',
          'publishing',
          'finalizing',
        ]);
      }, 60_000);
    });
  });

  describe('video (validation and metadata; transcoding is Task 9)', () => {
    function makeVideo(): Buffer {
      const file = join(fixtures, 'clip.mp4');
      execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=320x240:rate=25',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        file,
      ]);
      return readFileSync(file);
    }

    it('probes a video with ffprobe through a presigned GET', async () => {
      const { assetId, jobId } = await uploaded(
        'video',
        'video/mp4',
        'clip.mp4',
        makeVideo(),
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'processing', // Task 9 takes it from here
        detectedContentType: 'video/mp4',
        metadata: expect.objectContaining({
          width: 320,
          height: 240,
          videoCodec: 'h264',
          audioCodec: 'aac',
          frameRate: 25,
          rotation: 0,
        }),
      });
      const duration = (state.asset.metadata as { durationSeconds: number })
        .durationSeconds;
      expect(duration).toBeGreaterThan(1.9);
      expect(duration).toBeLessThan(2.2);
      expect(steps(state.job)).toEqual(['validation', 'metadata_extraction']);
    });

    it('fails a damaged video with CORRUPT_FILE, on the first attempt', async () => {
      // An MP4 signature (ftyp box) followed by garbage: the type checks pass, ffprobe can't read it.
      const broken = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypisom\u0000\u0000\u0002\u0000isomiso2'),
        Buffer.alloc(4096, 0x5a),
      ]);
      const { assetId, jobId } = await uploaded(
        'video',
        'video/mp4',
        'broken.mp4',
        broken,
      );
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'CORRUPT_FILE',
      });
      expect(state.job.attempts).toBe(1);
    });
  });
});
