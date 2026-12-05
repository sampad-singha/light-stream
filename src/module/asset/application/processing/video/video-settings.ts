import type { EncodingProfile } from '../../../domain/encoding-profile.js';

/** Video processing configuration (ADR 020), from env vars (`videoSettingsFromEnv`). */
export abstract class VideoSettings {
  /** The profile new videos are encoded with. */
  profile: EncodingProfile;
  maxDurationSeconds: number;
  maxLongSide: number;
  maxShortSide: number;
  /** Each rendition or audio job: duration × factor + extra, within min and max. */
  timeout: { factor: number; extraMs: number; minMs: number; maxMs: number };
  disk: {
    sourceFactor: number;
    headroomBytes: number;
    retryDelayMs: number;
    maxWaitMs: number;
    /** ±fraction applied to the retry delay. */
    jitter: number;
  };
  progressWriteIntervalMs: number;
  poster: {
    maxWidth: number;
    quality: number;
    blackLumaMax: number;
    flatStdevMax: number;
  };
  thumbnails: {
    enabled: boolean;
    intervalSeconds: number;
    width: number;
    columns: number;
    rows: number;
    quality: number;
  };
}

/** A child job's timeout for a source of this length (ADR 020). */
export function transcodeTimeoutMs(
  durationSeconds: number,
  timeout: VideoSettings['timeout'],
): number {
  const ms = durationSeconds * 1000 * timeout.factor + timeout.extraMs;
  return Math.round(Math.min(timeout.maxMs, Math.max(timeout.minMs, ms)));
}
