import { spawn } from 'node:child_process';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MediaUnreadableError,
  TranscoderPort,
  type MediaProbe,
} from '../../common/media/transcoder.port.js';
import type { Env } from '../../config/env.schema.js';

/** ffprobe's JSON is small; anything bigger than this is not what we asked for. */
const MAX_STDOUT = 16 * 1024 * 1024;
/** Kept for error messages. */
const MAX_STDERR = 8 * 1024;
const VERSION_TIMEOUT_MS = 10_000;
/** While the tool is missing, readiness re-checks at most this often. */
const RECHECK_INTERVAL_MS = 10_000;
/** ffprobe's words for input it can read but not make sense of. */
const UNREADABLE =
  /Invalid data found|moov atom not found|could not find codec parameters|Invalid argument|End of file|no such stream|unknown format/i;

interface ToolRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * `TranscoderPort` on FFmpeg, run as child processes (ADR 019). Paths come from
 * `FFMPEG_PATH` / `FFPROBE_PATH` (default: found on PATH); FFmpeg is installed on the
 * worker image, never bundled through npm. Every run takes the job's abort signal, so a
 * timeout kills the process.
 */
@Injectable()
export class FfmpegTranscoder
  extends TranscoderPort
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(FfmpegTranscoder.name);
  private readonly ffprobePath: string;
  private healthy: Promise<void> | undefined;
  private checkedAt = 0;

  constructor(config: ConfigService<Env, true>) {
    super();
    this.ffprobePath = config.get('FFPROBE_PATH', { infer: true });
  }

  /** Checks ffprobe once at startup, so a missing install shows in the log right away. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.checkHealth();
    } catch (error) {
      this.logger.error(
        `ffprobe is not usable (${describe(error)}); the worker reports not ready until it is. Install FFmpeg or set FFPROBE_PATH.`,
      );
    }
  }

  checkHealth(): Promise<void> {
    const stale = Date.now() - this.checkedAt > RECHECK_INTERVAL_MS;
    if (!this.healthy || stale) {
      this.checkedAt = Date.now();
      // Keep a success for good; a failure is retried once the interval has passed.
      this.healthy = this.version().then((version) => {
        this.checkedAt = Number.POSITIVE_INFINITY;
        this.logger.log(`ffprobe ready: ${version}`);
      });
    }
    return this.healthy;
  }

  async probe(input: string, signal: AbortSignal): Promise<MediaProbe> {
    const network = /^https?:\/\//i.test(input);
    const run = await this.run(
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
      signal,
    );
    if (run.code !== 0) {
      const detail = run.stderr.trim().split('\n').at(-1) ?? `exit ${run.code}`;
      if (UNREADABLE.test(run.stderr)) throw new MediaUnreadableError(detail);
      throw new Error(`ffprobe failed (exit ${run.code}): ${detail}`);
    }
    return parseProbe(run.stdout);
  }

  private async version(): Promise<string> {
    const run = await this.run(
      ['-version'],
      AbortSignal.timeout(VERSION_TIMEOUT_MS),
    );
    if (run.code !== 0) {
      throw new Error(`ffprobe -version exited with ${run.code}`);
    }
    return run.stdout.split('\n')[0]?.trim() ?? 'unknown version';
  }

  private run(args: readonly string[], signal: AbortSignal): Promise<ToolRun> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.ffprobePath, args, {
        signal,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > MAX_STDOUT) child.kill('SIGKILL');
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-MAX_STDERR);
      });
      child.once('error', (error: NodeJS.ErrnoException) =>
        reject(
          error.code === 'ENOENT'
            ? new Error(`ffprobe not found at "${this.ffprobePath}"`)
            : error,
        ),
      );
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
  }
}

interface ProbeJson {
  format?: { format_name?: string; duration?: string; bit_rate?: string };
  streams?: {
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    avg_frame_rate?: string;
    r_frame_rate?: string;
    channels?: number;
    sample_rate?: string;
    disposition?: { attached_pic?: number };
    tags?: { rotate?: string };
    side_data_list?: { rotation?: number }[];
  }[];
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
  return {
    formatName: data.format?.format_name ?? null,
    durationSeconds: number(data.format?.duration),
    bitRate: number(data.format?.bit_rate),
    video:
      video?.codec_name && video.width && video.height
        ? {
            codec: video.codec_name,
            width: video.width,
            height: video.height,
            frameRate: ratio(video.avg_frame_rate) ?? ratio(video.r_frame_rate),
            rotation: rotation(video),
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
  return value !== undefined && Number.isFinite(n) ? n : null;
}

/** `30000/1001` → 29.97; `0/0` → null. */
function ratio(value: string | undefined): number | null {
  const [num, den] = (value ?? '').split('/').map(Number);
  if (!num || !den) return null;
  return Math.round((num / den) * 1000) / 1000;
}

function rotation(stream: NonNullable<ProbeJson['streams']>[number]): number {
  const raw =
    stream.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ??
    number(stream.tags?.rotate) ??
    0;
  return (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
