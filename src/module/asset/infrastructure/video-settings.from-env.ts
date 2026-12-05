import type { ConfigService } from '@nestjs/config';
import { ENCODING_PROFILES } from '../../../config/encoding-profiles.js';
import type { Env } from '../../../config/env.schema.js';
import type { VideoSettings } from '../application/processing/video/video-settings.js';

export function videoSettingsFromEnv(
  config: ConfigService<Env, true>,
): VideoSettings {
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  const profile = ENCODING_PROFILES[get('VIDEO_PROFILE_VERSION')];
  if (!profile) throw new Error('VIDEO_PROFILE_VERSION names no profile');
  return {
    profile,
    maxDurationSeconds: get('VIDEO_MAX_DURATION') / 1000,
    maxLongSide: get('VIDEO_MAX_LONG_SIDE'),
    maxShortSide: get('VIDEO_MAX_SHORT_SIDE'),
    timeout: {
      factor: get('TRANSCODE_TIMEOUT_FACTOR'),
      extraMs: get('TRANSCODE_TIMEOUT_EXTRA'),
      minMs: get('TRANSCODE_TIMEOUT_MIN'),
      maxMs: get('TRANSCODE_TIMEOUT_MAX'),
    },
    disk: {
      sourceFactor: get('VIDEO_DISK_SOURCE_FACTOR'),
      headroomBytes: get('VIDEO_DISK_HEADROOM'),
      retryDelayMs: get('VIDEO_DISK_RETRY_DELAY'),
      maxWaitMs: get('VIDEO_DISK_MAX_WAIT'),
      jitter: get('JOB_BACKOFF_JITTER'),
    },
    progressWriteIntervalMs: get('PROGRESS_WRITE_INTERVAL'),
    poster: {
      maxWidth: get('POSTER_MAX_WIDTH'),
      quality: get('POSTER_QUALITY'),
      blackLumaMax: get('POSTER_BLACK_LUMA_MAX'),
      flatStdevMax: get('POSTER_FLAT_STDEV_MAX'),
    },
    thumbnails: {
      enabled: get('THUMBNAILS_ENABLED'),
      intervalSeconds: get('THUMBNAIL_INTERVAL') / 1000,
      width: get('THUMBNAIL_WIDTH'),
      columns: get('THUMBNAIL_COLUMNS'),
      rows: get('THUMBNAIL_ROWS'),
      quality: get('THUMBNAIL_QUALITY'),
    },
  };
}
