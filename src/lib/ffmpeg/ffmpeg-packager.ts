import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PackagerPort,
  type HlsSegment,
  type PackagedTrack,
} from '../../common/media/packager.port.js';
import type { Env } from '../../config/env.schema.js';
import { parseMediaPlaylist } from '../../common/media/hls-playlist.js';
import { runTool, toolFailure } from './run-tool.js';

const PLAYLIST = 'index.m3u8';
const INIT = 'init.mp4';

/**
 * `PackagerPort` on FFmpeg's HLS muxer (ADR 021): `-c copy`, nothing re-encoded. Segments
 * cut at the keyframes (every 2 s) on multiples of the target, so every rendition's
 * boundaries line up. FFmpeg runs in the output directory, so every URI it writes is a
 * bare, relative file name.
 *
 * `-avoid_negative_ts disabled` keeps each track's own edit list: the video's B-frame delay
 * (2 frames) and the AAC priming (1024 samples) become media-time offsets in `init.mp4`, so
 * both tracks present from 0 and stay in sync. FFmpeg's default instead shifts every
 * timestamp of a track up to make it non-negative. Audio and video are packaged separately,
 * so the shifts differ: the picture would trail the sound by 60–80 ms (ADR 021).
 */
@Injectable()
export class FfmpegPackager extends PackagerPort {
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;

  constructor(config: ConfigService<Env, true>) {
    super();
    this.ffmpegPath = config.get('FFMPEG_PATH', { infer: true });
    this.ffprobePath = config.get('FFPROBE_PATH', { infer: true });
  }

  async packageHls(input: {
    source: string;
    outputDir: string;
    segmentSeconds: number;
    kind: 'video' | 'audio';
    signal: AbortSignal;
  }): Promise<PackagedTrack> {
    const codecs = await this.codecs(input.source, input.kind, input.signal);
    const run = await runTool(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-i',
        input.source,
        '-map',
        '0',
        '-c',
        'copy',
        '-avoid_negative_ts',
        'disabled',
        '-f',
        'hls',
        '-hls_time',
        String(input.segmentSeconds),
        '-hls_playlist_type',
        'vod',
        '-hls_segment_type',
        'fmp4',
        '-hls_fmp4_init_filename',
        INIT,
        '-hls_segment_filename',
        'seg_%d.m4s',
        '-hls_flags',
        'independent_segments',
        '-loglevel',
        'error',
        PLAYLIST,
      ],
      { signal: input.signal, cwd: input.outputDir },
    );
    if (run.code !== 0) throw toolFailure('ffmpeg', run);

    const playlist = parseMediaPlaylist(
      await readFile(join(input.outputDir, PLAYLIST), 'utf8'),
    );
    const segments: HlsSegment[] = [];
    for (const entry of playlist.segments) {
      const { size } = await stat(join(input.outputDir, entry.uri));
      segments.push({
        name: entry.uri,
        durationSeconds: entry.durationSeconds,
        sizeBytes: size,
      });
    }
    const mediaType = input.kind === 'video' ? 'video/mp4' : 'audio/mp4';
    const file = (name: string, contentType: string) => ({
      name,
      path: join(input.outputDir, name),
      contentType,
    });
    return {
      files: [
        file(playlist.map ?? INIT, mediaType),
        ...segments.map((s) => file(s.name, mediaType)),
        file(PLAYLIST, 'application/vnd.apple.mpegurl'),
      ],
      playlist: PLAYLIST,
      segments,
      durationSeconds: segments.reduce((sum, s) => sum + s.durationSeconds, 0),
      codecs,
      ...segmentBitrates(segments, input.segmentSeconds),
    };
  }

  /** The track's RFC 6381 codec string, from the encoded stream itself. */
  private async codecs(
    source: string,
    kind: 'video' | 'audio',
    signal: AbortSignal,
  ): Promise<string> {
    const run = await runTool(
      this.ffprobePath,
      [
        '-v',
        'error',
        '-select_streams',
        kind === 'video' ? 'v:0' : 'a:0',
        '-show_entries',
        'stream=codec_name,profile,level',
        '-of',
        'json',
        source,
      ],
      { signal, collect: true },
    );
    if (run.code !== 0) throw toolFailure('ffprobe', run);
    const stream = (
      JSON.parse(run.stdout) as {
        streams?: { codec_name?: string; profile?: string; level?: number }[];
      }
    ).streams?.[0];
    if (!stream?.codec_name) {
      throw new Error(`No ${kind} stream to package in ${source}`);
    }
    return codecString(stream.codec_name, stream.profile, stream.level);
  }
}

/** Average over all segments; peak over each, a short last segment left out (ADR 021). */
export function segmentBitrates(
  segments: readonly { durationSeconds: number; sizeBytes: number }[],
  targetSeconds: number,
): { averageBitrate: number; peakBitrate: number } {
  const seconds = segments.reduce((sum, s) => sum + s.durationSeconds, 0);
  const bits = segments.reduce((sum, s) => sum + s.sizeBytes * 8, 0);
  if (seconds <= 0) return { averageBitrate: 0, peakBitrate: 0 };
  const counted = segments.filter(
    (s, i) =>
      s.durationSeconds > 0 &&
      (i < segments.length - 1 ||
        segments.length === 1 ||
        s.durationSeconds >= targetSeconds / 2),
  );
  const peak = Math.max(
    ...counted.map((s) => (s.sizeBytes * 8) / s.durationSeconds),
  );
  return {
    averageBitrate: Math.round(bits / seconds),
    peakBitrate: Math.round(Math.max(peak, bits / seconds)),
  };
}

/** RFC 6381: `avc1.PPCCLL` (profile, constraints, level), `mp4a.40.2` (AAC-LC). */
export function codecString(
  codec: string,
  profile: string | undefined,
  level: number | undefined,
): string {
  if (codec === 'h264') {
    const profiles: Record<string, string> = {
      High: '6400',
      Main: '4d40',
      Baseline: '4200',
      'Constrained Baseline': '42e0',
    };
    const head = profiles[profile ?? ''] ?? '6400';
    const hex = (level ?? 31).toString(16).padStart(2, '0');
    return `avc1.${head}${hex}`;
  }
  if (codec === 'aac') {
    if (profile === 'HE-AAC') return 'mp4a.40.5';
    if (profile === 'HE-AACv2') return 'mp4a.40.29';
    return 'mp4a.40.2';
  }
  throw new Error(`No HLS codec string for ${codec}`);
}
