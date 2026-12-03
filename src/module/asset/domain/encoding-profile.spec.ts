import { ENCODING_PROFILES } from '../../../config/encoding-profiles.js';
import { outputFrameRate, planRenditions } from './encoding-profile.js';

const v1 = ENCODING_PROFILES[1]!;
const sizes = (source: { width: number; height: number }) =>
  planRenditions(v1, source).map((r) => `${r.name} ${r.width}x${r.height}`);

describe('encoding profile v1', () => {
  it('is H.264 High 8-bit, capped CRF 23, veryfast, 2 s keyframes, AAC-LC 128k stereo 48 kHz', () => {
    expect(v1.video).toEqual({
      codec: 'h264',
      profile: 'high',
      pixelFormat: 'yuv420p',
      preset: 'veryfast',
      crf: 23,
      maxFrameRate: 30,
      keyframeIntervalSeconds: 2,
      bufsizeFactor: 2,
    });
    expect(v1.audio).toEqual({
      codec: 'aac',
      profile: 'aac_low',
      bitrateKbps: 128,
      channels: 2,
      sampleRate: 48_000,
    });
    expect(v1.segmentSeconds % v1.video.keyframeIntervalSeconds).toBe(0);
  });
});

describe('planRenditions', () => {
  it('gives a 1080p landscape source all four rungs', () => {
    expect(sizes({ width: 1920, height: 1080 })).toEqual([
      '1080p 1920x1080',
      '720p 1280x720',
      '480p 854x480',
      '360p 640x360',
    ]);
  });

  it('never makes a rendition larger than the source', () => {
    expect(sizes({ width: 1280, height: 720 })).toEqual([
      '720p 1280x720',
      '480p 854x480',
      '360p 640x360',
    ]);
    // 1066 × 480 / 600 = 852.8 → 852 (even); not quite 16:9.
    expect(sizes({ width: 1066, height: 600 })).toEqual([
      '480p 852x480',
      '360p 640x360',
    ]);
  });

  it('measures rungs by the short side, so portrait videos stay portrait', () => {
    expect(sizes({ width: 720, height: 1280 })).toEqual([
      '720p 720x1280',
      '480p 480x854',
      '360p 360x640',
    ]);
  });

  it('keeps unusual aspect ratios, with even sides', () => {
    expect(sizes({ width: 2560, height: 1080 })[0]).toBe('1080p 2560x1080');
    expect(sizes({ width: 1080, height: 1080 })[3]).toBe('360p 360x360');
    for (const r of planRenditions(v1, { width: 1919, height: 1081 })) {
      expect(r.width % 2).toBe(0);
      expect(r.height % 2).toBe(0);
    }
  });

  it('gives a source below every rung one rendition at its own size', () => {
    expect(planRenditions(v1, { width: 320, height: 240 })).toEqual([
      {
        name: '240p',
        width: 320,
        height: 240,
        maxrateKbps: 800,
        bufsizeKbps: 1600,
      },
    ]);
  });

  it('sets maxrate per rung and bufsize to twice it', () => {
    expect(
      planRenditions(v1, { width: 3840, height: 2160 }).map((r) => [
        r.name,
        r.maxrateKbps,
        r.bufsizeKbps,
      ]),
    ).toEqual([
      ['1080p', 5000, 10000],
      ['720p', 3000, 6000],
      ['480p', 1500, 3000],
      ['360p', 800, 1600],
    ]);
  });
});

describe('outputFrameRate', () => {
  it.each([
    [{ frameRate: 25, frameRateRational: '25/1' }, '25/1'],
    [{ frameRate: 29.97, frameRateRational: '30000/1001' }, '30000/1001'],
    [{ frameRate: 30, frameRateRational: '30/1' }, '30/1'],
    [{ frameRate: 59.94, frameRateRational: '60000/1001' }, '30'],
    [{ frameRate: 120, frameRateRational: '120/1' }, '30'],
    [{ frameRate: null, frameRateRational: null }, '30'],
  ])('%j → %s', (source, expected) => {
    expect(outputFrameRate(source, 30)).toBe(expected);
  });
});
