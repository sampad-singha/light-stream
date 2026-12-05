/**
 * Video transcoding and HLS packaging (Tasks 9–10, ADRs 020–021) end to end, on short
 * generated clips: real uploads to MinIO, the real worker module with the video pipeline
 * switched on (it is off by default), BullMQ on the test Redis, FFmpeg from PATH, and hls.js
 * in a real browser.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { chromium, type Browser, type Page } from 'playwright-core';
import sharp from 'sharp';
import { isPermanentFailure } from '../src/common/jobs/job-errors.js';
import { parseMediaPlaylist } from '../src/common/media/hls-playlist.js';
import {
  TranscodeStalledError,
  TranscoderPort,
} from '../src/common/media/transcoder.port.js';
import {
  StoragePort,
  type ObjectLocation,
} from '../src/common/storage/storage.port.js';
import { Workspaces } from '../src/common/workspace/workspaces.port.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { FfmpegTranscoder } from '../src/lib/ffmpeg/ffmpeg-transcoder.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { PipelineSettings } from '../src/module/asset/application/processing/pipeline-settings.js';
import { VideoSettings } from '../src/module/asset/application/processing/video/video-settings.js';
import { CompleteUpload } from '../src/module/asset/application/uploads/complete-upload.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import { isRelativeUri, playlistUris } from '../src/module/asset/domain/hls.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { pipelineSettingsFromEnv } from '../src/module/asset/infrastructure/pipeline-settings.from-env.js';
import { videoSettingsFromEnv } from '../src/module/asset/infrastructure/video-settings.from-env.js';
import { ProcessingJobConsumer } from '../src/module/asset/interfaces/jobs/processing-job.consumer.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { deleteOriginals } from './support/originals.js';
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
const LONG = 240_000;
const VIDEO_RENDITIONS = [
  ['1080p', 1920, 1080],
  ['720p', 1280, 720],
  ['480p', 854, 480],
  ['360p', 640, 360],
] as const;

describe('Video transcoding and HLS (worker, MinIO, BullMQ, FFmpeg)', () => {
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
  const h264 = (bitrate = '2M') => [
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-b:v',
    bitrate,
  ];
  const aac = ['-c:a', 'aac', '-shortest'];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'video-test-'));
    clips.landscape = clip('landscape', [
      ...source('1920x1080', 25, 5),
      ...tone(5),
      ...h264(),
      ...aac,
    ]);
    clips.hd60 = clip('hd60', [
      ...source('1280x720', 60, 3),
      ...tone(3),
      ...h264(),
      ...aac,
    ]);
    // The input for the portrait clip.
    clip('sideways', [...source('1280x720', 30, 2), ...h264(), '-an']);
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
      ...h264(),
      '-an',
    ]);
    clips.huge = clip('huge', [
      ...source('4096x2160', 5, 0.2),
      ...h264(),
      '-an',
    ]);
    // 20 s of 720p whose first 3 s are black: the 10 % poster candidate (2 s) is blank.
    clips.blackStart = clip('black-start', [
      ...source('1280x720', 25, 20),
      ...tone(20),
      '-vf',
      "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='lt(t,3)'",
      ...h264('1M'),
      ...aac,
    ]);
    // 125 s of small video: 13 thumbnails, so a sheet with a second, partial row.
    clips.long = clip('long', [
      ...source('640x360', 5, 125),
      ...h264('150k'),
      '-an',
    ]);

    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(PipelineSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) => {
          const settings = pipelineSettingsFromEnv(config);
          // Switched on, as in a test environment (ADR 021); production keeps it off for now.
          return Object.assign(settings, {
            enabled: { ...settings.enabled, video: true },
          });
        },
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
  }, LONG);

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
      await deleteOriginals(storage, id);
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

  /** Waits until the processing job succeeded or failed, then reads what it left. */
  async function processed(assetId: string, jobId: string, timeout = LONG) {
    await vi.waitFor(
      async () => {
        const job = await prisma.processingJob.findUniqueOrThrow({
          where: { id: jobId },
        });
        expect(['succeeded', 'failed']).toContain(job.status);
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
      outputs: await prisma.assetOutput.findMany({ where: { assetId } }),
      events: await prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { assetVersion: 'asc' },
      }),
    };
  }

  async function bytes(location: ObjectLocation): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of await storage.getObjectStream(location)) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }

  const text = async (location: ObjectLocation) =>
    (await bytes(location)).toString('utf8');

  /** A stored rendition's init segment and media segments, back to back: one file ffprobe reads. */
  async function renditionFile(assetId: string, name: string): Promise<string> {
    const playlist = parseMediaPlaylist(
      await text(ObjectKeys.hlsRenditionPlaylist(assetId, 1, name)),
    );
    const parts = [
      await bytes(ObjectKeys.hlsInitSegment(assetId, 1, name)),
      ...(await Promise.all(
        playlist.segments.map((_, i) =>
          bytes(ObjectKeys.hlsSegment(assetId, 1, name, i)),
        ),
      )),
    ];
    const file = join(dir, `${randomUUID()}.mp4`);
    writeFileSync(file, Buffer.concat(parts));
    return file;
  }

  async function storedKeys(assetId: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const object of storage.list(
      ObjectKeys.outputsPrefix(assetId),
    )) {
      keys.push(object.key);
    }
    return keys.sort();
  }

  function probe(file: string): { streams: Record<string, unknown>[] } {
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
      .map((t) => Math.round(Number(t) * 100) / 100);
  }

  const workspaceEntries = () => {
    try {
      return readdirSync(process.env.WORKER_TEMP_DIR!);
    } catch {
      return [];
    }
  };

  const kinds = (outputs: { kind: string }[]) =>
    outputs.reduce<Record<string, number>>((count, { kind }) => {
      count[kind] = (count[kind] ?? 0) + 1;
      return count;
    }, {});

  const readyEvents = <T extends { eventType: string }>(events: T[]) =>
    events.filter((e) => e.eventType === 'asset.processing.completed');

  it(
    'packages a 1080p source as HLS: renditions, audio, master, poster, thumbnails; ready once',
    async () => {
      const { assetId, jobId } = await uploaded(clips.landscape!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.job).toMatchObject({ status: 'succeeded', progress: 100 });
      expect(steps(state.job)).toEqual([
        'validation',
        'metadata_extraction',
        'transcoding',
        'renditions_recorded',
        'master_playlist',
        'poster',
        'thumbnails',
        'finalizing',
      ]);
      expect(state.asset).toMatchObject({ status: 'ready', profileVersion: 1 });
      expect(state.tasks.map((t) => [t.name, t.status, t.attempts])).toEqual([
        ['1080p', 'succeeded', 1],
        ['720p', 'succeeded', 1],
        ['480p', 'succeeded', 1],
        ['360p', 'succeeded', 1],
        ['audio', 'succeeded', 1],
      ]);
      expect(kinds(state.outputs)).toEqual({
        hls_master: 1,
        hls_rendition: 4,
        audio: 1,
        poster: 1,
        thumbnail_sheet: 1,
        thumbnail_vtt: 1,
      });

      // The master, written by our code from the measured segment bitrates.
      const master = await text(ObjectKeys.hlsMaster(assetId, 1));
      expect(master).toContain(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio/index.m3u8"',
      );
      const variants = [
        ...master.matchAll(/#EXT-X-STREAM-INF:(.+)\n(.+)/g),
      ].map((m) => ({ attributes: m[1]!, uri: m[2]! }));
      expect(variants.map((v) => v.uri)).toEqual([
        '360p/index.m3u8',
        '480p/index.m3u8',
        '720p/index.m3u8',
        '1080p/index.m3u8',
      ]);
      for (const v of variants) {
        expect(v.attributes).toMatch(
          /^BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+,CODECS="avc1\.64[0-9a-f]{4},mp4a\.40\.2",RESOLUTION=\d+x\d+,FRAME-RATE=25\.000,AUDIO="audio"$/,
        );
        const peak = Number(/^BANDWIDTH=(\d+)/.exec(v.attributes)![1]);
        const average = Number(
          /AVERAGE-BANDWIDTH=(\d+)/.exec(v.attributes)![1],
        );
        expect(peak).toBeGreaterThanOrEqual(average);
      }

      // Every URI in the master, the media playlists and the WebVTT is relative.
      const mediaPlaylists = await Promise.all(
        [...VIDEO_RENDITIONS.map(([name]) => name), 'audio'].map((name) =>
          text(ObjectKeys.hlsRenditionPlaylist(assetId, 1, name)),
        ),
      );
      const vtt = await text(
        ObjectKeys.thumbnail(assetId, 1, 'thumbnails.vtt'),
      );
      const uris = [master, ...mediaPlaylists].flatMap(playlistUris);
      const vttImages = vtt
        .split('\n')
        .filter((line) => line.includes('#xywh='));
      expect(uris).toEqual(
        expect.arrayContaining(['720p/index.m3u8', 'init.mp4', 'seg_0.m4s']),
      );
      expect(vttImages).toEqual(['sheet_000.jpg#xywh=0,0,160,90']);
      expect([...uris, ...vttImages].filter((u) => !isRelativeUri(u))).toEqual(
        [],
      );
      for (const playlist of mediaPlaylists) {
        expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
        expect(playlist).toContain('#EXT-X-MAP:URI="init.mp4"');
        expect(playlist).toContain('#EXT-X-ENDLIST');
      }

      // The renditions: H.264 High, 8-bit, at size, 25 fps, a keyframe every 2 s.
      for (const [name, width, height] of VIDEO_RENDITIONS) {
        const file = await renditionFile(assetId, name);
        expect(probe(file).streams).toEqual([
          expect.objectContaining({
            codec_name: 'h264',
            profile: 'High',
            pix_fmt: 'yuv420p',
            width,
            height,
            r_frame_rate: '25/1',
          }),
        ]);
        expect(keyframeTimes(file)).toEqual([0, 2, 4]);
      }
      expect(probe(await renditionFile(assetId, 'audio')).streams).toEqual([
        expect.objectContaining({
          codec_type: 'audio',
          codec_name: 'aac',
          profile: 'LC',
          channels: 2,
          sample_rate: '48000',
        }),
      ]);

      // Nothing intermediate is kept: in storage only HLS, the poster and the thumbnails;
      // on the worker's disk, nothing.
      const keys = await storedKeys(assetId);
      const expected =
        /\/v1\/(master\.m3u8|poster\.jpg|thumbs\/(sheet_\d{3}\.jpg|thumbnails\.vtt)|(1080p|720p|480p|360p|audio)\/(index\.m3u8|init\.mp4|seg_\d+\.m4s))$/;
      expect(keys.filter((k) => !expected.test(k))).toEqual([]);
      expect(
        keys.filter((k) => /\.(mp4|m4a)$/.test(k) && !k.endsWith('/init.mp4')),
      ).toEqual([]);
      expect(workspaceEntries()).toEqual([]);

      // The ready event: once, with the facts Main needs, and no key or URL.
      const ready = readyEvents(state.events);
      expect(ready).toHaveLength(1);
      expect(ready[0]!.payload).toEqual({
        status: 'ready',
        assetType: 'video',
        durationSeconds: expect.closeTo(5, 0),
        width: 1920,
        height: 1080,
        profileVersion: 1,
        renditions: VIDEO_RENDITIONS.map(([name, width, height]) => ({
          name,
          width,
          height,
          averageBitrate: expect.any(Number),
          peakBitrate: expect.any(Number),
        })),
        hasAudio: true,
        hasPoster: true,
        hasThumbnailStrip: true,
      });
      expect(JSON.stringify(ready[0]!.payload)).not.toMatch(
        /https?:|outputs\/|originals\/|\.m3u8|\.m4s|\.mp4|\.jpg|\.vtt/,
      );
    },
    LONG,
  );

  it(
    'gives a 720p 60 fps source only 720p, 480p and 360p, at 30 fps',
    async () => {
      const { assetId, jobId } = await uploaded(clips.hd60!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.tasks.map((t) => t.name)).toEqual([
        '720p',
        '480p',
        '360p',
        'audio',
      ]);
      const master = await text(ObjectKeys.hlsMaster(assetId, 1));
      expect(master.match(/FRAME-RATE=30\.000/g)).toHaveLength(3);
      const file = await renditionFile(assetId, '720p');
      expect(probe(file).streams[0]).toMatchObject({ r_frame_rate: '30/1' });
      expect(keyframeTimes(file)).toEqual([0, 2]);
    },
    LONG,
  );

  it(
    'applies a phone video’s rotation: upright portrait renditions, no rotation left',
    async () => {
      const { assetId, jobId } = await uploaded(clips.portrait!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.metadata).toMatchObject({ width: 720, height: 1280 });
      const master = await text(ObjectKeys.hlsMaster(assetId, 1));
      expect(
        [...master.matchAll(/RESOLUTION=(\d+x\d+)/g)].map((m) => m[1]),
      ).toEqual(['360x640', '480x854', '720x1280']);
      for (const [name, width, height] of [
        ['720p', 720, 1280],
        ['360p', 360, 640],
      ] as const) {
        const stream = probe(await renditionFile(assetId, name)).streams[0]!;
        expect(stream).toMatchObject({ width, height });
        expect(stream.side_data_list).toBeUndefined();
      }
    },
    LONG,
  );

  it(
    'tone-maps an HDR 10-bit source to 8-bit SDR BT.709',
    async () => {
      const { assetId, jobId } = await uploaded(clips.hdr!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.metadata).toMatchObject({
        hdr: true,
        bitDepth: 10,
        colorTransfer: 'smpte2084',
      });
      expect(
        probe(await renditionFile(assetId, '360p')).streams[0],
      ).toMatchObject({
        pix_fmt: 'yuv420p',
        profile: 'High',
        color_transfer: 'bt709',
        color_primaries: 'bt709',
      });
    },
    LONG,
  );

  it(
    'makes a valid master without an audio group for a source without audio',
    async () => {
      const { assetId, jobId } = await uploaded(clips.silent!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.status).toBe('ready');
      expect(state.tasks.map((t) => [t.name, t.status])).toEqual([
        ['360p', 'succeeded'],
      ]);
      expect(
        (await text(ObjectKeys.hlsMaster(assetId, 1))).split('\n'),
      ).toEqual([
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        expect.stringMatching(
          /^#EXT-X-STREAM-INF:BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+,CODECS="avc1\.64[0-9a-f]{4}",RESOLUTION=640x360,FRAME-RATE=25\.000$/,
        ),
        '360p/index.m3u8',
        '',
      ]);
      expect(kinds(state.outputs).audio).toBeUndefined();
      expect(
        await storage.headObject(
          ObjectKeys.hlsRenditionPlaylist(assetId, 1, 'audio'),
        ),
      ).toBeNull();
      expect(readyEvents(state.events)[0]!.payload).toMatchObject({
        hasAudio: false,
      });
    },
    LONG,
  );

  it(
    'cuts ~6 s segments that line up across renditions, and picks a non-black poster',
    async () => {
      const { assetId, jobId } = await uploaded(clips.blackStart!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset.status).toBe('ready');
      const durations = await Promise.all(
        ['720p', '480p', '360p', 'audio'].map(async (name) =>
          parseMediaPlaylist(
            await text(ObjectKeys.hlsRenditionPlaylist(assetId, 1, name)),
          ).segments.map((s) => s.durationSeconds),
        ),
      );
      for (const list of durations) {
        expect(list).toHaveLength(4);
        for (const d of list.slice(0, 3)) expect(d).toBeCloseTo(6, 1);
        expect(list[3]).toBeCloseTo(2, 1);
      }
      // The same boundaries in every video rendition: a switch lands on a segment edge.
      expect(durations[1]).toEqual(durations[0]);
      expect(durations[2]).toEqual(durations[0]);

      // 10 % (2 s) is black, so the poster is the 20 % candidate (4 s).
      const poster = state.outputs.find((o) => o.kind === 'poster')!;
      expect(poster.metadata).toMatchObject({
        atSeconds: 4,
        width: 1280,
        height: 720,
        contentType: 'image/jpeg',
      });
      const image = await bytes(ObjectKeys.poster(assetId, 1));
      expect(await sharp(image).metadata()).toMatchObject({
        format: 'jpeg',
        width: 1280,
        height: 720,
      });
      const stats = await sharp(image).greyscale().stats();
      expect(stats.channels[0]!.mean).toBeGreaterThan(40);
      expect(stats.channels[0]!.stdev).toBeGreaterThan(20);
    },
    LONG,
  );

  it(
    'covers the whole duration with thumbnails, the WebVTT pointing at real tiles',
    async () => {
      const { assetId, jobId } = await uploaded(clips.long!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(kinds(state.outputs)).toMatchObject({
        thumbnail_sheet: 1,
        thumbnail_vtt: 1,
      });
      // 13 tiles of 160 × 90, 10 to a row: a sheet of 10 columns and 2 rows.
      const sheet = await sharp(
        await bytes(ObjectKeys.thumbnail(assetId, 1, 'sheet_000.jpg')),
      ).metadata();
      expect(sheet).toMatchObject({ format: 'jpeg', width: 1600, height: 180 });

      const vtt = await text(
        ObjectKeys.thumbnail(assetId, 1, 'thumbnails.vtt'),
      );
      expect(vtt.startsWith('WEBVTT\n')).toBe(true);
      const seconds = (stamp: string) => {
        const [h, m, s] = stamp.split(':').map(Number);
        return h! * 3600 + m! * 60 + s!;
      };
      const cues = [
        ...vtt.matchAll(
          /([\d:.]+) --> ([\d:.]+)\n(sheet_\d{3}\.jpg)#xywh=(\d+),(\d+),(\d+),(\d+)/g,
        ),
      ].map((m) => ({
        start: seconds(m[1]!),
        end: seconds(m[2]!),
        image: m[3]!,
        x: Number(m[4]),
        y: Number(m[5]),
        w: Number(m[6]),
        h: Number(m[7]),
      }));
      expect(cues).toHaveLength(13);
      expect(cues[0]!.start).toBe(0);
      for (let i = 1; i < cues.length; i++) {
        expect(cues[i]!.start).toBe(cues[i - 1]!.end);
      }
      expect(cues.at(-1)!.end).toBeCloseTo(125, 0);
      cues.forEach((cue, i) => {
        expect(cue).toMatchObject({
          image: 'sheet_000.jpg',
          x: (i % 10) * 160,
          y: Math.floor(i / 10) * 90,
          w: 160,
          h: 90,
        });
        expect(cue.x + cue.w).toBeLessThanOrEqual(sheet.width!);
        expect(cue.y + cue.h).toBeLessThanOrEqual(sheet.height!);
      });
    },
    LONG,
  );

  it.each([
    ['over the duration limit', 'landscape', 'DURATION_TOO_LONG'],
    ['above 4K', 'huge', 'RESOLUTION_TOO_HIGH'],
  ])(
    'fails a video %s on the first attempt (%s)',
    async (_name, which, errorCode) => {
      if (which === 'landscape') video.maxDurationSeconds = 1;
      const { assetId, jobId } = await uploaded(clips[which]!);
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(state.asset).toMatchObject({ status: 'failed', errorCode });
      expect(state.job).toMatchObject({ status: 'failed', attempts: 1 });
      expect(state.tasks).toEqual([]); // nothing was planned
      expect(state.outputs).toEqual([]);
    },
    LONG,
  );

  it(
    'retries a finalize that crashed midway without duplicating outputs; ready is sent once',
    async () => {
      const { assetId, jobId } = await uploaded(clips.silent!);
      // The master and the poster are done; writing the thumbnail index fails, once.
      const putObject = storage.putObject.bind(storage);
      let failures = 0;
      vi.spyOn(storage, 'putObject').mockImplementation(async (input) => {
        if (failures === 0 && input.key.endsWith('/thumbnails.vtt')) {
          failures++;
          throw new Error('connection reset');
        }
        return putObject(input);
      });
      consumer.start();

      const state = await processed(assetId, jobId);

      expect(failures).toBe(1);
      expect(state.asset.status).toBe('ready');
      expect((await queue.getJob(`${jobId}-finalize`))?.attemptsMade).toBe(2);
      expect(kinds(state.outputs)).toEqual({
        hls_master: 1,
        hls_rendition: 1,
        poster: 1,
        thumbnail_sheet: 1,
        thumbnail_vtt: 1,
      });
      expect(new Set(state.outputs.map((o) => o.objectKey)).size).toBe(5);
      expect(readyEvents(state.events)).toHaveLength(1);
    },
    LONG,
  );

  describe('disk admission', () => {
    it(
      'puts a job back without using an attempt while the disk is short, then runs it',
      async () => {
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
        const state = await processed(assetId, jobId);

        expect(state.tasks[0]).toMatchObject({
          status: 'succeeded',
          attempts: 1,
        });
        expect(state.asset.status).toBe('ready');
        expect((await queue.getJob(childId))?.attemptsMade).toBe(1); // the one success
        expect(freeBytes.mock.calls.length).toBeGreaterThan(1);
      },
      LONG,
    );

    it(
      'fails with INSUFFICIENT_WORKER_DISK after waiting too long, with an alert',
      async () => {
        video.disk.maxWaitMs = 300;
        vi.spyOn(workspaces, 'freeBytes').mockResolvedValue(0);
        const { assetId, jobId } = await uploaded(clips.silent!);
        consumer.start();

        const state = await processed(assetId, jobId);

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
      },
      LONG,
    );
  });

  describe('a rendition job killed mid-encode', () => {
    let worker: WorkerProcess | undefined;

    beforeAll(() => compileWorkerProcess(), LONG);

    afterEach(async () => {
      await worker?.kill();
      worker = undefined;
    });

    it(
      'is retried alone; the others keep their result, and finalize waits for all',
      async () => {
        const { assetId, jobId } = await uploaded(clips.landscape!);
        worker = spawnWorkerProcess('hang-on-rendition', {
          PIPELINE_VIDEO_ENABLED: 'true',
          WORKER_HANG_RENDITION: '480p',
          VIDEO_DISK_HEADROOM: '1MiB',
        });
        await vi.waitFor(
          () => expect(worker!.output()).toContain('HANG 480p'),
          {
            timeout: 90_000,
            interval: 200,
          },
        );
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
        const state = await processed(assetId, jobId);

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
        expect(state.asset.status).toBe('ready');
        expect((await queue.getJob(`${jobId}-480p`))?.stalledCounter).toBe(1);
        expect(workspaceEntries()).toEqual([]);
      },
      LONG,
    );
  });

  describe('playback in hls.js', () => {
    let server: Server;
    let origin: string;
    let browser: Browser;

    beforeAll(async () => {
      browser = await launchBrowser();
      // A local static proxy in front of MinIO, as the CDN will be:
      // /play/{assetId}/{path} → outputs/{assetId}/v1/{path}.
      const hlsJs = readFileSync('node_modules/hls.js/dist/hls.min.js');
      server = createServer((req, res) => {
        void (async () => {
          const path = new URL(req.url ?? '/', 'http://localhost').pathname;
          if (path === '/player.html') {
            res.writeHead(200, { 'Content-Type': 'text/html' }).end(PLAYER);
            return;
          }
          if (path === '/hls.js') {
            res
              .writeHead(200, { 'Content-Type': 'text/javascript' })
              .end(hlsJs);
            return;
          }
          const play =
            /^\/play\/(ast_[A-Za-z0-9]+)\/([a-z0-9_/]+\.[a-z0-9]+)$/.exec(path);
          if (!play) {
            res.writeHead(404).end();
            return;
          }
          try {
            const body = await bytes({
              bucket: 'outputs',
              key: `outputs/${play[1]}/v1/${play[2]}`,
            });
            res
              .writeHead(200, { 'Content-Type': contentType(play[2]!) })
              .end(body);
          } catch {
            res.writeHead(404).end();
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, LONG);

    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      server?.close();
    });

    /** Forces a level, then waits until hls.js has switched to it and buffered its video. */
    async function switchTo(page: Page, level: number): Promise<void> {
      const seen = await page.evaluate(() => {
        const { report } = window as unknown as Player;
        return { switched: report.switched.length, frags: report.frags.length };
      });
      await page.evaluate((l) => {
        (window as unknown as Player).hls.currentLevel = l;
      }, level);
      await page.waitForFunction(
        ({ l, seen }) => {
          const { report } = window as unknown as Player;
          return (
            report.switched.slice(seen.switched).includes(l) &&
            report.frags
              .slice(seen.frags)
              .some(([fragLevel, type]) => type === 'main' && fragLevel === l)
          );
        },
        { l: level, seen },
        { timeout: 30_000 },
      );
    }

    it(
      'plays the master from MinIO through a static proxy, and switches renditions',
      async () => {
        const { assetId, jobId } = await uploaded(clips.blackStart!);
        consumer.start();
        expect((await processed(assetId, jobId)).asset.status).toBe('ready');

        const page = await browser.newPage();
        try {
          await page.goto(
            `${origin}/player.html?src=/play/${assetId}/master.m3u8`,
          );
          await page.waitForFunction(
            () => (window as unknown as Player).report.frags.length > 0,
            null,
            { timeout: 30_000 },
          );
          const parsed = await page.evaluate(
            () => (window as unknown as Player).report,
          );
          expect(parsed.levels).toEqual([
            [640, 360],
            [854, 480],
            [1280, 720],
          ]);
          expect(parsed.audioTracks).toBe(1);

          // Up to the top rendition, then down to the lowest: both load and play.
          await switchTo(page, 2);
          await switchTo(page, 0);
          await page.waitForFunction(
            () => document.querySelector('video')!.currentTime > 3,
            null,
            { timeout: 30_000 },
          );

          const report = await page.evaluate(
            () => (window as unknown as Player).report,
          );
          expect(report.errors.filter(([, , fatal]) => fatal)).toEqual([]);
          expect(report.frags.some(([, type]) => type === 'audio')).toBe(true);
          // In sync: picture and sound both start at 0 (the B-frame delay and the AAC
          // priming are edit-list offsets, not shifts; ADR 021).
          expect(report.firstBuffered.video).toBeCloseTo(0, 2);
          expect(report.firstBuffered.audio).toBeCloseTo(0, 2);
        } finally {
          await page.close();
        }
      },
      LONG,
    );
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
    const started = Date.now();

    const error = await transcoder
      .encodeVideo({
        source: url,
        output: join(tmpdir(), `${randomUUID()}.mp4`),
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

/** What the player page exposes to the test. */
interface Player {
  hls: { currentLevel: number };
  report: {
    /** [width, height] per level, as hls.js orders them. */
    levels: [number, number][];
    audioTracks: number;
    /** Levels hls.js switched to (LEVEL_SWITCHED), in order. */
    switched: number[];
    /** [level, type] of each buffered fragment. */
    frags: [number, string][];
    /** [type, details, fatal] */
    errors: [string, string, boolean][];
    /** Where each SourceBuffer's first buffered range starts, in seconds. */
    firstBuffered: { video?: number; audio?: number };
  };
}

/** hls.js on a muted video, recording what it does for the test to read. */
const PLAYER = `<!doctype html><html><body>
<video muted playsinline></video>
<script src="/hls.js"></script>
<script>
  const report = { levels: [], audioTracks: 0, switched: [], frags: [], errors: [], firstBuffered: {} };
  const video = document.querySelector('video');
  const hls = new Hls({ startLevel: 0, capLevelToPlayerSize: false });
  window.report = report;
  window.hls = hls;
  hls.on(Hls.Events.MANIFEST_PARSED, (_e, d) => {
    report.levels = d.levels.map((l) => [l.width, l.height]);
    report.audioTracks = d.audioTracks.length;
    video.play().catch((e) => report.errors.push(['play', String(e), false]));
  });
  hls.on(Hls.Events.LEVEL_SWITCHED, (_e, d) => report.switched.push(d.level));
  hls.on(Hls.Events.FRAG_BUFFERED, (_e, d) => report.frags.push([d.frag.level, d.frag.type]));
  hls.on(Hls.Events.ERROR, (_e, d) => report.errors.push([d.type, d.details, d.fatal]));
  hls.on(Hls.Events.BUFFER_APPENDED, (_e, d) => {
    for (const [type, ranges] of Object.entries(d.timeRanges || {})) {
      if (ranges && ranges.length && !(type in report.firstBuffered)) {
        report.firstBuffered[type] = ranges.start(0);
      }
    }
  });
  hls.loadSource(new URLSearchParams(location.search).get('src'));
  hls.attachMedia(video);
</script></body></html>`;

function contentType(path: string): string {
  if (path.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (path.endsWith('.vtt')) return 'text/vtt';
  if (path.endsWith('.jpg')) return 'image/jpeg';
  return 'video/mp4';
}

/**
 * A branded Chrome or Edge: they decode H.264 and AAC, which hls.js needs (Playwright's own
 * Chromium build doesn't). `PLAYBACK_BROWSER_CHANNEL` picks one; CI runners ship Chrome.
 */
async function launchBrowser(): Promise<Browser> {
  const channels = [
    process.env.PLAYBACK_BROWSER_CHANNEL,
    'chrome',
    'msedge',
  ].filter((c): c is string => !!c);
  for (const channel of channels) {
    try {
      return await chromium.launch({
        channel,
        headless: true,
        args: ['--autoplay-policy=no-user-gesture-required'],
      });
    } catch {
      // not installed: try the next
    }
  }
  throw new Error(
    `No browser to play HLS in (tried ${channels.join(', ')}): install Google Chrome, or set PLAYBACK_BROWSER_CHANNEL`,
  );
}
