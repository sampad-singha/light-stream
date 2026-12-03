import type { EncodingProfile } from '../module/asset/domain/encoding-profile.js';

/**
 * The versioned encoding profiles (ADR 020). `VIDEO_PROFILE_VERSION` picks the one new
 * videos get. A shipped profile never changes: to change the ladder, the preset or a
 * bitrate, add version 2 (re-encodes land under `v2/`, beside the live `v1/` files).
 */
export const ENCODING_PROFILES: Readonly<Record<number, EncodingProfile>> = {
  1: {
    version: 1,
    video: {
      codec: 'h264',
      profile: 'high',
      pixelFormat: 'yuv420p',
      preset: 'veryfast',
      crf: 23,
      maxFrameRate: 30,
      keyframeIntervalSeconds: 2,
      bufsizeFactor: 2,
    },
    renditions: [
      { name: '1080p', shortSide: 1080, maxrateKbps: 5000 },
      { name: '720p', shortSide: 720, maxrateKbps: 3000 },
      { name: '480p', shortSide: 480, maxrateKbps: 1500 },
      { name: '360p', shortSide: 360, maxrateKbps: 800 },
    ],
    audio: {
      codec: 'aac',
      profile: 'aac_low',
      bitrateKbps: 128,
      channels: 2,
      sampleRate: 48_000,
    },
    segmentSeconds: 6,
  },
};
