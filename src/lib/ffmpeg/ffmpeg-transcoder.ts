import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MediaUnreadableError,
  TranscoderPort,
  type AudioEncoding,
  type EncodeRun,
  type MediaProbe,
  type VideoEncoding,
} from '../../common/media/transcoder.port.js';
import type { Env } from '../../config/env.schema.js';
import { runTool, toolFailure } from './run-tool.js';

const CHECK_TIMEOUT_MS = 10_000;
/** While a tool is missing, readiness re-checks at most this often. */
const RECHECK_INTERVAL_MS = 10_000;
/**
 * What encoding (ADR 020) and packaging (ADR 021) need from the ffmpeg build: zscale is the
 * zimg library; `select` picks the thumbnail frames; `hls` writes the segments.
 */
const REQUIRED_FILTERS = ['zscale', 'tonemap', 'fps', 'scale', 'select'];
const REQUIRED_ENCODERS = ['libx264', 'aac'];
const REQUIRED_MUXERS = ['hls', 'mp4'];

/**
 * `TranscoderPort` on FFmpeg, run as child processes (ADRs 019, 020). Paths come from
 * `FFMPEG_PATH` / `FFPROBE_PATH` (default: found on PATH); FFmpeg is installed on the
 * worker image, never bundled through npm. Every run takes the job's abort signal, so a
 * timeout kills the process; encodes also have a stall watchdog fed by FFmpeg's progress.
 */
@Injectable()
export class FfmpegTranscoder
  extends TranscoderPort
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(FfmpegTranscoder.name);
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;
  private readonly stallTimeoutMs: number;
  private healthy: Promise<void> | undefined;
  private checkedAt = 0;

  constructor(config: ConfigService<Env, true>) {
    super();
    this.ffmpegPath = config.get('FFMPEG_PATH', { infer: true });
    this.ffprobePath = config.get('FFPROBE_PATH', { infer: true });
    this.stallTimeoutMs = config.get('FFMPEG_STALL_TIMEOUT', { infer: true });
  }

  /** Checks the tools once at startup, so a missing or limited install shows right away. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.checkHealth();
    } catch (error) {
      this.logger.error(
        `FFmpeg is not usable (${describe(error)}); the worker reports not ready until it is. Install FFmpeg (with zimg) or set FFMPEG_PATH / FFPROBE_PATH.`,
      );
    }
  }

  checkHealth(): Promise<void> {
    const stale = Date.now() - this.checkedAt > RECHECK_INTERVAL_MS;
    if (!this.healthy || stale) {
      this.checkedAt = Date.now();
      // Keep a success for good; a failure is retried once the interval has passed.
      this.healthy = this.capabilities().then((version) => {
        this.checkedAt = Number.POSITIVE_INFINITY;
        this.logger.log(`FFmpeg ready: ${version}`);
      });
    }
    return this.healthy;
  }

  async probe(input: string, signal: AbortSignal): Promise<MediaProbe> {
    const network = /^https?:\/\//i.test(input);
    const run = await runTool(
      this.ffprobePath,
      [
        '-v',
        'error',
        // Give up on a stalled read instead of hanging until the job's timeout.
        ...(network ? ['-rw_timeout', '30000000'] : []),
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ],
      { signal, collect: true },
    );
    if (run.code !== 0) throw toolFailure('ffprobe', run);
    return parseProbe(run.stdout);
  }

  encodeVideo(run: EncodeRun & { encoding: VideoEncoding }): Promise<void> {
    return this.encode(videoArgs(run.source, run.output, run.encoding), run);
  }

  encodeAudio(run: EncodeRun & { encoding: AudioEncoding }): Promise<void> {
    return this.encode(audioArgs(run.source, run.output, run.encoding), run);
  }

  async captureFrame(input: {
    source: string;
    atSeconds: number;
    output: string;
    signal: AbortSignal;
  }): Promise<void> {
    const run = await runTool(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-nostdin',
        '-y',
        // Before -i: a fast seek to the keyframe, then decoding up to the exact time.
        '-ss',
        input.atSeconds.toFixed(3),
        '-i',
        input.source,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-loglevel',
        'error',
        input.output,
      ],
      { signal: input.signal },
    );
    if (run.code !== 0) throw toolFailure('ffmpeg', run);
  }

  async captureFrames(input: {
    source: string;
    everySeconds: number;
    width: number;
    outputDir: string;
    signal: AbortSignal;
  }): Promise<string[]> {
    const run = await runTool(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-i',
        input.source,
        '-map',
        '0:v:0',
        // The first frame, then the first frame at least everySeconds after the last kept one.
        '-vf',
        // The comma inside the expression is escaped for the filtergraph parser.
        `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${input.everySeconds})',scale=${input.width}:-2:flags=lanczos`,
        '-fps_mode',
        'vfr',
        '-loglevel',
        'error',
        'frame_%05d.png',
      ],
      { signal: input.signal, cwd: input.outputDir },
    );
    if (run.code !== 0) throw toolFailure('ffmpeg', run);
    return (await readdir(input.outputDir))
      .filter((name) => /^frame_\d{5}\.png$/.test(name))
      .sort()
      .map((name) => join(input.outputDir, name));
  }

  private async encode(args: string[], run: EncodeRun): Promise<void> {
    let lastUs = -1;
    const result = await runTool(this.ffmpegPath, args, {
      signal: run.signal,
      stallTimeoutMs: this.stallTimeoutMs,
      // `-progress pipe:1` writes key=value blocks; out_time_us is how far it has got.
      onLine: (line, alive) => {
        if (!line.startsWith('out_time_us=')) return;
        const us = Number(line.slice('out_time_us='.length));
        if (!Number.isFinite(us) || us <= lastUs) return;
        lastUs = us;
        alive();
        if (run.durationSeconds > 0) {
          run.onProgress?.(Math.min(1, us / 1_000_000 / run.durationSeconds));
        }
      },
    });
    if (result.code !== 0) throw toolFailure('ffmpeg', result);
  }

  /** The ffprobe version, once both tools run and ffmpeg has what encoding needs. */
  private async capabilities(): Promise<string> {
    const signal = () => AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const version = await runTool(this.ffprobePath, ['-version'], {
      signal: signal(),
      collect: true,
    });
    if (version.code !== 0) {
      throw new Error(`ffprobe -version exited with ${version.code}`);
    }
    for (const [list, required] of [
      ['-filters', REQUIRED_FILTERS],
      ['-encoders', REQUIRED_ENCODERS],
      ['-muxers', REQUIRED_MUXERS],
    ] as const) {
      const run = await runTool(this.ffmpegPath, ['-hide_banner', list], {
        signal: signal(),
        collect: true,
      });
      if (run.code !== 0)
        throw new Error(`ffmpeg ${list} exited with ${run.code}`);
      const missing = required.filter(
        (name) => !new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(run.stdout),
      );
      if (missing.length > 0) {
        throw new Error(
          `this ffmpeg build lacks ${missing.join(', ')} (zscale needs the zimg library)`,
        );
      }
    }
    return version.stdout.split('\n')[0]?.trim() ?? 'unknown version';
  }
}

/**
 * The rendition's filter chain (ADR 020): constant frame rate, scale to the rendition's
 * size (rotation is already applied by FFmpeg's autorotate), square pixels, then for HDR
 * sources tone mapping to SDR BT.709 (zscale + Hable), and 8-bit 4:2:0 last.
 */
export function videoFilters(encoding: VideoEncoding): string {
  const filters = [
    `fps=${encoding.frameRate}`,
    `scale=${encoding.width}:${encoding.height}:flags=lanczos`,
    'setsar=1',
  ];
  const from = encoding.toneMapFrom;
  if (from) {
    filters.push(
      `zscale=tin=${from.transfer}:min=${from.matrix}:pin=${from.primaries}:rin=${from.range}:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
    );
  }
  filters.push(`format=${encoding.pixelFormat}`);
  return filters.join(',');
}

export function videoArgs(
  source: string,
  output: string,
  encoding: VideoEncoding,
): string[] {
  const interval = encoding.keyframeIntervalSeconds;
  const gop = String(
    Math.max(1, Math.round(rate(encoding.frameRate) * interval)),
  );
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i',
    source,
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-vf',
    videoFilters(encoding),
    '-c:v',
    'libx264',
    '-profile:v',
    encoding.profile,
    '-preset',
    encoding.preset,
    '-crf',
    String(encoding.crf),
    '-maxrate',
    `${encoding.maxrateKbps}k`,
    '-bufsize',
    `${encoding.bufsizeKbps}k`,
    // A keyframe exactly every interval, aligned across renditions, and no scene-cut ones.
    '-g',
    gop,
    '-keyint_min',
    gop,
    '-sc_threshold',
    '0',
    '-force_key_frames',
    `expr:gte(t,n_forced*${interval})`,
    ...(encoding.toneMapFrom
      ? ['-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709']
      : []),
    '-fps_mode',
    'cfr',
    '-movflags',
    '+faststart',
    '-progress',
    'pipe:1',
    '-nostats',
    '-loglevel',
    'error',
    output,
  ];
}

export function audioArgs(
  source: string,
  output: string,
  encoding: AudioEncoding,
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i',
    source,
    '-map',
    '0:a:0',
    '-vn',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-c:a',
    encoding.codec,
    '-profile:a',
    encoding.profile,
    '-b:a',
    `${encoding.bitrateKbps}k`,
    '-ac',
    String(encoding.channels),
    '-ar',
    String(encoding.sampleRate),
    '-movflags',
    '+faststart',
    '-progress',
    'pipe:1',
    '-nostats',
    '-loglevel',
    'error',
    output,
  ];
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  channels?: number;
  sample_rate?: string;
  duration?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  color_transfer?: string;
  color_primaries?: string;
  color_space?: string;
  color_range?: string;
  sample_aspect_ratio?: string;
  disposition?: { attached_pic?: number };
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
}

interface ProbeJson {
  format?: { format_name?: string; duration?: string; bit_rate?: string };
  streams?: ProbeStream[];
}

export function parseProbe(json: string): MediaProbe {
  let data: ProbeJson;
  try {
    data = JSON.parse(json) as ProbeJson;
  } catch {
    throw new MediaUnreadableError('ffprobe returned no metadata');
  }
  const streams = data.streams ?? [];
  const video = streams.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
  );
  const audio = streams.find((s) => s.codec_type === 'audio');
  const frameRateRational =
    validRatio(video?.avg_frame_rate) ?? validRatio(video?.r_frame_rate);
  return {
    formatName: data.format?.format_name ?? null,
    durationSeconds: number(data.format?.duration) ?? number(video?.duration),
    bitRate: number(data.format?.bit_rate),
    video:
      video?.codec_name && video.width && video.height
        ? {
            codec: video.codec_name,
            width: video.width,
            height: video.height,
            frameRate: frameRateRational
              ? Math.round(rate(frameRateRational) * 1000) / 1000
              : null,
            frameRateRational,
            rotation: rotation(video),
            sampleAspectRatio: aspect(video.sample_aspect_ratio),
            pixelFormat: video.pix_fmt ?? null,
            bitDepth: bitDepth(video),
            colorTransfer: tag(video.color_transfer),
            colorPrimaries: tag(video.color_primaries),
            colorSpace: tag(video.color_space),
            colorRange: tag(video.color_range),
          }
        : null,
    audio: audio?.codec_name
      ? {
          codec: audio.codec_name,
          channels: audio.channels ?? null,
          sampleRate: number(audio.sample_rate),
        }
      : null,
  };
}

function number(value: string | undefined): number | null {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : null;
}

/** `30000/1001` or `25` → its value. */
export function rate(value: string): number {
  const [num, den = '1'] = value.split('/');
  return Number(num) / Number(den);
}

/** A usable rational (`0/0` and `N/A` aren't). */
function validRatio(value: string | undefined): string | null {
  if (!value) return null;
  const [num, den = 1] = value.split('/').map(Number);
  return num && den && Number.isFinite(num / den) ? value : null;
}

function aspect(value: string | undefined): number {
  const [num, den] = (value ?? '').split(':').map(Number);
  return num && den ? num / den : 1;
}

function bitDepth(stream: ProbeStream): number | null {
  const raw = number(stream.bits_per_raw_sample);
  if (raw) return raw;
  const fromFormat = /p(\d{1,2})(le|be)$/.exec(stream.pix_fmt ?? '');
  if (fromFormat) return Number(fromFormat[1]);
  return stream.pix_fmt ? 8 : null;
}

function tag(value: string | undefined): string | null {
  return value && value !== 'unknown' && value !== 'unspecified' ? value : null;
}

function rotation(stream: ProbeStream): number {
  const raw =
    stream.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ??
    number(stream.tags?.rotate) ??
    0;
  return (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
