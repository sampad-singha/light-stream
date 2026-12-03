/**
 * Video transcoding (Task 9, ADR 020) end to end, on short generated clips: real uploads to
 * MinIO, the real worker module with the video pipeline registered (production registers it
 * in Task 10), BullMQ on the test Redis, FFmpeg from PATH.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createWriteStream,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { isPermanentFailure } from '../src/common/jobs/job-errors.js';
import {
  TranscodeStalledError,
  TranscoderPort,
} from '../src/common/media/transcoder.port.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { Workspaces } from '../src/common/workspace/workspaces.port.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { FfmpegTranscoder } from '../src/lib/ffmpeg/ffmpeg-transcoder.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { PipelineHandlers } from '../src/module/asset/application/processing/pipeline-handlers.js';
import { ProcessingPipelines } from '../src/module/asset/application/processing/processing-pipelines.js';
import { VideoSettings } from '../src/module/asset/application/processing/video/video-settings.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import {
  ObjectKeys,
  type ObjectKeyRef,
} from '../src/module/asset/domain/object-keys.js';
import { videoSettingsFromEnv } from '../src/module/asset/infrastructure/video-settings.from-env.js';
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

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH ?? 'ffprobe';

describe('Video transcoding (worker, MinIO, BullMQ, FFmpeg)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let storage: StoragePort;
  let workspaces: Workspaces;
  let consumer: ProcessingJobConsumer;
  let video: VideoSettings;
  let queue: Queue;
  let dir: string;
  const clips: Record<string, Buffer> = {};
  const logs: Record<'log' | 'warn' | 'error' | 'debug', string[]> = {
    log: [],
    warn: [],
    error: [],
    debug: [],
  };

  /** A clip from FFmpeg's test sources; small enough for a single PUT. */
  function clip(name: string, args: string[]): Buffer {
    const file = join(dir, `${name}.mp4`);
    execFileSync(FFMPEG, ['-v', 'error', '-y', ...args, file]);
    return readFileSync(file);
  }

  const source = (size: string, rate: number, seconds: number) => [
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`,
  ];
  const tone = (seconds: number) => [
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
  ];
  const h264 = [
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-b:v',
    '2M',
  ];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'video-test-'));
    clips.landscape = clip('landscape', [
      ...source('1920x1080', 25, 5),
      ...tone(5),
      ...h264,
      '-c:a',
      'aac',
      '-shortest',
    ]);
    clips.hd60 = clip('hd60', [
      ...source('1280x720', 60, 3),
      ...tone(3),
      ...h264,
      '-c:a',
      'aac',
      '-shortest',
    ]);
    // The input for the portrait clip.
    clip('sideways', [...source('1280x720', 30, 2), ...h264, '-an']);
    // As a phone records it: stored landscape, with a rotation in its display matrix.
    clips.portrait = clip('portrait', [
      '-display_rotation:v:0',
      '90',
      '-i',
      join(dir, 'sideways.mp4'),
      '-c',
      'copy',
    ]);
    clips.hdr = clip('hdr', [
      ...source('640x360', 25, 2),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p10le',
      '-profile:v',
      'high10',
      '-x264-params',
      'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
    ]);
    clips.silent = clip('silent', [
      ...source('640x360', 25, 2),
      ...h264,
      '-an',
    ]);
    clips.huge = clip('huge', [...source('4096x2160', 5, 0.2), ...h264, '-an']);

    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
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
      .overrideProvider(VideoSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          (video = videoSettingsFromEnv(config)),
      })
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    workspaces = moduleRef.get(Workspaces);
    consumer = moduleRef.get(ProcessingJobConsumer);
    queue = new Queue('video', {
      prefix: TEST_JOB_QUEUE_PREFIX,
      connection: { url: process.env.REDIS_URL! },
    });
  }, 120_000);

  const defaults = () => ({
    maxDurationSeconds: 6 * 3600,
    disk: {
      sourceFactor: 2,
      headroomBytes: 0, // the test machine's disk is not what's under test here
      retryDelayMs: 200,
      maxWaitMs: 6 * 3600 * 1000,
      jitter: 0,
    },
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    await clearTestQueues(process.env.REDIS_URL);
    Object.assign(video, defaults());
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
    await queue.close();
    rmSync(dir, { recursive: true, force: true });
    await moduleRef.close();
  });

  async function uploaded(
    body: Buffer,
  ): Promise<{ assetId: string; jobId: string }> {
    const created = await moduleRef.get(CreateUpload).execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: 'video',
      fileName: 'lesson.mp4',
      contentType: 'video/mp4',
      sizeBytes: body.length,
    });
    if (created.instructions.mode !== 'single')
      throw new Error('single PUT expected');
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

  const steps = (job: { checkpoints: unknown }) =>
    (job.checkpoints as { step: string }[]).map((c) => c.step);

  /** Waits until every rendition is recorded (finalize) or the job failed. */
  async function transcoded(assetId: string, jobId: string, timeout = 120_000) {
    await vi.waitFor(
      async () => {
        const job = await prisma.processingJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        expect(
          job.status === 'failed' || steps(job).includes('renditions_recorded'),
        ).toBe(true);
      },
      { timeout, interval: 100 },
    );
    return {
      asset: await prisma.asset.findUniqueOrThrow({ where: { id: assetId } }),
      job: await prisma.processingJob.findUniqueOrThrow({
        where: { id: jobId },
      }),
      tasks: await prisma.processingTask.findMany({
        where: { processingJobId: jobId },
        orderBy: { weight: 'desc' },
      }),
    };
  }

  /** A stored output, downloaded for ffprobe. */
  async function fetchOutput(location: ObjectKeyRef): Promise<string> {
    const file = join(dir, `${randomUUID()}.mp4`);
    await pipeline(
      await storage.getObjectStream(location),
      createWriteStream(file),
    );
    return file;
  }

  function probe(file: string): {
    streams: Record<string, unknown>[];
  } {
    return JSON.parse(
      execFileSync(FFPROBE, [
        '-v',
        'error',
        '-show_streams',
        '-show_entries',
        'stream_side_data=rotation',
        '-of',
        'json',
        file,
      ]).toString(),
    ) as { streams: Record<string, unknown>[] };
  }

  function keyframeTimes(file: string): number[] {
    return execFileSync(FFPROBE, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-skip_frame',
      'nokey',
      '-show_entries',
      'frame=pts_time',
      '-of',
      'csv=p=0',
      file,
    ])
      .toString()
      .trim()
      .split(/\s+/)
      .map(Number);
  }

  const workspaceEntries = () => {
    try {
      return readdirSync(process.env.WORKER_TEMP_DIR!);
    } catch {
      return [];
    }
  };

  it('turns a 1080p landscape source into four renditions plus audio, with 2 s keyframes', async () => {
    const { assetId, jobId } = await uploaded(clips.landscape!);
    consumer.start();

    const state = await transcoded(assetId, jobId);

    expect(state.job.status).toBe('running'); // packaging and `ready` come in Task 10
    expect(state.job.progress).toBe(100);
    expect(steps(state.job)).toEqual([
      'validation',
      'metadata_extraction',
      'transcoding',
      'renditions_recorded',
    ]);
    expect(state.tasks.map((t) => [t.id, t.status, t.attempts])).toEqual([
      [`${jobId}-1080p`, 'succeeded', 1],
      [`${jobId}-720p`, 'succeeded', 1],
      [`${jobId}-480p`, 'succeeded', 1],
      [`${jobId}-360p`, 'succeeded', 1],
      [`${jobId}-audio`, 'succeeded', 1],
    ]);
    expect(state.asset).toMatchObject({
      status: 'processing',
      profileVersion: 1,
      metadata: expect.objectContaining({ audioTrack: true }),
    });
    const renditions = (
      state.asset.metadata as { renditions: Record<string, number>[] }
    ).renditions;
    expect(renditions.map((r) => [r.name, r.width, r.height])).toEqual([
      ['1080p', 1920, 1080],
      ['720p', 1280, 720],
      ['480p', 854, 480],
      ['360p', 640, 360],
    ]);
    for (const r of renditions) {
      expect(r.averageBitrate).toBeGreaterThan(0);
      expect(r.peakBitrate).toBeGreaterThanOrEqual(r.averageBitrate!);
    }

    for (const [name, width, height] of [
      ['1080p', 1920, 1080],
      ['720p', 1280, 720],
      ['480p', 854, 480],
      ['360p', 640, 360],
    ] as const) {
      const file = await fetchOutput(
        ObjectKeys.renditionVideo(assetId, 1, name),
      );
      const streams = probe(file).streams;
      expect(streams).toHaveLength(1); // video only: audio is its own track
      expect(streams[0]).toMatchObject({
        codec_name: 'h264',
        profile: 'High',
        pix_fmt: 'yuv420p',
        width,
        height,
        r_frame_rate: '25/1',
      });
      expect(keyframeTimes(file)).toEqual([0, 2, 4]);
    }
    const audio = probe(
      await fetchOutput(ObjectKeys.audioTrack(assetId, 1)),
    ).streams;
    expect(audio).toEqual([
      expect.objectContaining({
        codec_type: 'audio',
        codec_name: 'aac',
        profile: 'LC',
        channels: 2,
        sample_rate: '48000',
      }),
    ]);
    // Every child's workspace is gone.
    expect(workspaceEntries()).toEqual([]);
    expect(await queue.getJobState(`${jobId}-finalize`)).toBe('completed');
  }, 180_000);

  it('gives a 720p 60 fps source only 720p, 480p and 360p, at 30 fps', async () => {
    const { assetId, jobId } = await uploaded(clips.hd60!);
    consumer.start();

    const state = await transcoded(assetId, jobId);

    expect(state.tasks.map((t) => t.name)).toEqual([
      '720p',
      '480p',
      '360p',
      'audio',
    ]);
    const file = await fetchOutput(
      ObjectKeys.renditionVideo(assetId, 1, '720p'),
    );
    expect(probe(file).streams[0]).toMatchObject({ r_frame_rate: '30/1' });
    expect(keyframeTimes(file)).toEqual([0, 2]);
  }, 180_000);

  it('applies a phone video’s rotation: upright portrait renditions, no rotation left', async () => {
    const { assetId, jobId } = await uploaded(clips.portrait!);
    consumer.start();

    const state = await transcoded(assetId, jobId);

    expect(state.asset.metadata).toMatchObject({ width: 720, height: 1280 });
    expect(state.tasks.map((t) => t.name)).toEqual(['720p', '480p', '360p']);
    for (const [name, width, height] of [
      ['720p', 720, 1280],
      ['480p', 480, 854],
      ['360p', 360, 640],
    ] as const) {
      const stream = probe(
        await fetchOutput(ObjectKeys.renditionVideo(assetId, 1, name)),
      ).streams[0]!;
      expect(stream).toMatchObject({ width, height });
      expect(stream.side_data_list).toBeUndefined();
    }
  }, 180_000);

  it('tone-maps an HDR 10-bit source to 8-bit SDR BT.709', async () => {
    const { assetId, jobId } = await uploaded(clips.hdr!);
    consumer.start();

    const state = await transcoded(assetId, jobId);

    expect(state.asset.metadata).toMatchObject({
      hdr: true,
      bitDepth: 10,
      colorTransfer: 'smpte2084',
    });
    const stream = probe(
      await fetchOutput(ObjectKeys.renditionVideo(assetId, 1, '360p')),
    ).streams[0]!;
    expect(stream).toMatchObject({
      pix_fmt: 'yuv420p',
      profile: 'High',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    });
  }, 180_000);

  it('makes no audio track for a source without audio, and still succeeds', async () => {
    const { assetId, jobId } = await uploaded(clips.silent!);
    consumer.start();

    const state = await transcoded(assetId, jobId);

    expect(state.tasks.map((t) => [t.name, t.status])).toEqual([
      ['360p', 'succeeded'],
    ]);
    expect(state.asset.metadata).toMatchObject({ audioTrack: false });
    expect(
      await storage.headObject(ObjectKeys.audioTrack(assetId, 1)),
    ).toBeNull();
  }, 120_000);

  it.each([
    ['over the duration limit', 'landscape', 'DURATION_TOO_LONG'],
    ['above 4K', 'huge', 'RESOLUTION_TOO_HIGH'],
  ])(
    'fails a video %s on the first attempt (%s)',
    async (_name, which, errorCode) => {
      if (which === 'landscape') video.maxDurationSeconds = 1;
      const { assetId, jobId } = await uploaded(clips[which]!);
      consumer.start();

      const state = await transcoded(assetId, jobId);

      expect(state.asset).toMatchObject({ status: 'failed', errorCode });
      expect(state.job).toMatchObject({ status: 'failed', attempts: 1 });
      expect(state.tasks).toEqual([]); // nothing was planned
    },
    120_000,
  );

  describe('disk admission', () => {
    it('puts a job back without using an attempt while the disk is short, then runs it', async () => {
      let free = 0;
      const freeBytes = vi
        .spyOn(workspaces, 'freeBytes')
        .mockImplementation(async () => free);
      const { assetId, jobId } = await uploaded(clips.silent!);
      consumer.start();

      const childId = `${jobId}-360p`;
      await vi.waitFor(
        async () => {
          const task = await prisma.processingTask.findUnique({
            where: { id: childId },
          });
          expect(task?.waitingForDiskSince).toEqual(expect.any(Date));
        },
        { timeout: 30_000, interval: 50 },
      );
      const waiting = await prisma.processingTask.findUniqueOrThrow({
        where: { id: childId },
      });
      expect(waiting).toMatchObject({ status: 'queued', attempts: 0 });
      expect((await queue.getJob(childId))?.attemptsMade).toBe(0);
      expect(logs.warn).toContainEqual(
        expect.stringContaining(`Task ${childId} needs`),
      );

      free = Number.MAX_SAFE_INTEGER;
      const state = await transcoded(assetId, jobId);

      expect(state.tasks[0]).toMatchObject({
        status: 'succeeded',
        attempts: 1,
      });
      expect((await queue.getJob(childId))?.attemptsMade).toBe(1); // the one success
      expect(freeBytes.mock.calls.length).toBeGreaterThan(1);
    }, 120_000);

    it('fails with INSUFFICIENT_WORKER_DISK after waiting too long, with an alert', async () => {
      video.disk.maxWaitMs = 300;
      vi.spyOn(workspaces, 'freeBytes').mockResolvedValue(0);
      const { assetId, jobId } = await uploaded(clips.silent!);
      consumer.start();

      const state = await transcoded(assetId, jobId);

      expect(state.asset).toMatchObject({
        status: 'failed',
        errorCode: 'INSUFFICIENT_WORKER_DISK',
      });
      expect(state.tasks[0]).toMatchObject({
        status: 'failed',
        attempts: 0,
        errorCode: 'INSUFFICIENT_WORKER_DISK',
      });
      expect(logs.error).toContainEqual(
        expect.stringContaining('ALERT insufficient worker disk'),
      );
    }, 120_000);
  });

  describe('a rendition job killed mid-encode', () => {
    let worker: WorkerProcess | undefined;

    beforeAll(() => compileWorkerProcess(), 120_000);

    afterEach(async () => {
      await worker?.kill();
      worker = undefined;
    });

    it('is retried alone; the others keep their result, and finalize waits for all', async () => {
      const { assetId, jobId } = await uploaded(clips.landscape!);
      worker = spawnWorkerProcess('hang-on-rendition', {
        WORKER_HANG_RENDITION: '480p',
        VIDEO_DISK_HEADROOM: '1MiB',
      });
      await vi.waitFor(() => expect(worker!.output()).toContain('HANG 480p'), {
        timeout: 90_000,
        interval: 200,
      });
      const before = await prisma.processingTask.findMany({
        where: { processingJobId: jobId },
      });
      const doneBefore = before
        .filter((t) => t.status === 'succeeded')
        .map((t) => t.name);
      expect(before.find((t) => t.name === '480p')).toMatchObject({
        status: 'running',
        attempts: 1,
      });

      await worker.kill();
      // The killed process left its workspace; a restart's sweep removes it.
      expect(workspaceEntries().some((e) => e.endsWith('-480p'))).toBe(true);
      expect(await workspaces.sweep()).toBeGreaterThanOrEqual(1);

      consumer.start();
      const state = await transcoded(assetId, jobId);

      const byName = Object.fromEntries(state.tasks.map((t) => [t.name, t]));
      expect(byName['480p']).toMatchObject({
        status: 'succeeded',
        attempts: 2,
      });
      for (const name of doneBefore) {
        expect(byName[name]).toMatchObject({
          status: 'succeeded',
          attempts: 1,
        });
      }
      expect(state.tasks.every((t) => t.status === 'succeeded')).toBe(true);
      // Finalize ran after the last child finished.
      const recorded = (
        state.job.checkpoints as { step: string; completedAt: string }[]
      ).find((c) => c.step === 'renditions_recorded')!;
      const lastChild = Math.max(
        ...state.tasks.map((t) => t.finishedAt!.getTime()),
      );
      expect(new Date(recorded.completedAt).getTime()).toBeGreaterThanOrEqual(
        lastChild,
      );
      expect((await queue.getJob(`${jobId}-480p`))?.stalledCounter).toBe(1);
      expect(workspaceEntries()).toEqual([]);
    }, 240_000);
  });
});

describe('the stall watchdog (FfmpegTranscoder)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    // Answers with headers, then never sends a byte: an input FFmpeg waits on forever.
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stuck.mp4`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('kills an encode that shows no progress, as a transient failure', async () => {
    const transcoder: TranscoderPort = new FfmpegTranscoder({
      get: (key: string) =>
        ({
          FFMPEG_PATH: FFMPEG,
          FFPROBE_PATH: FFPROBE,
          FFMPEG_STALL_TIMEOUT: 500,
        })[key],
    } as unknown as ConfigService<Env, true>);
    const output = join(tmpdir(), `${randomUUID()}.mp4`);
    const started = Date.now();

    const error = await transcoder
      .encodeVideo({
        source: url,
        output,
        durationSeconds: 10,
        signal: AbortSignal.timeout(30_000),
        encoding: {
          width: 640,
          height: 360,
          frameRate: '25',
          profile: 'high',
          pixelFormat: 'yuv420p',
          preset: 'veryfast',
          crf: 23,
          maxrateKbps: 800,
          bufsizeKbps: 1600,
          keyframeIntervalSeconds: 2,
          toneMapFrom: null,
        },
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TranscodeStalledError);
    expect(isPermanentFailure(error)).toBe(false);
    expect((error as TranscodeStalledError).code).toBe('TRANSCODE_STALLED');
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
