import { parseMediaPlaylist } from '../../common/media/hls-playlist.js';
import { codecString, segmentBitrates } from './ffmpeg-packager.js';

describe('parseMediaPlaylist', () => {
  it('reads the init segment and each segment with its duration', () => {
    const playlist = parseMediaPlaylist(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:6.000000,',
        'seg_0.m4s',
        '#EXTINF:2.000000,',
        'seg_1.m4s',
        '#EXT-X-ENDLIST',
      ].join('\n'),
    );

    expect(playlist).toEqual({
      map: 'init.mp4',
      segments: [
        { uri: 'seg_0.m4s', durationSeconds: 6 },
        { uri: 'seg_1.m4s', durationSeconds: 2 },
      ],
    });
  });
});

describe('segmentBitrates', () => {
  it('averages over all segments; the peak is the busiest segment', () => {
    const result = segmentBitrates(
      [
        { durationSeconds: 6, sizeBytes: 750_000 }, // 1 Mbps
        { durationSeconds: 6, sizeBytes: 1_500_000 }, // 2 Mbps
        { durationSeconds: 6, sizeBytes: 750_000 },
      ],
      6,
    );

    expect(result).toEqual({
      averageBitrate: 1_333_333,
      peakBitrate: 2_000_000,
    });
  });

  it('leaves a short last segment out of the peak', () => {
    const result = segmentBitrates(
      [
        { durationSeconds: 6, sizeBytes: 750_000 },
        { durationSeconds: 0.5, sizeBytes: 500_000 }, // 8 Mbps over half a second
      ],
      6,
    );

    // Not the tail's 8 Mbps; but never below the average, which the tail lifts to 1.54 Mbps.
    expect(result.peakBitrate).toBe(result.averageBitrate);
    expect(result.peakBitrate).toBe(1_538_462);
  });

  it('counts a single segment, however short', () => {
    expect(
      segmentBitrates([{ durationSeconds: 2, sizeBytes: 250_000 }], 6),
    ).toEqual({
      averageBitrate: 1_000_000,
      peakBitrate: 1_000_000,
    });
  });

  it('never reports a peak below the average', () => {
    const result = segmentBitrates(
      [
        { durationSeconds: 6, sizeBytes: 600_000 },
        { durationSeconds: 2.9, sizeBytes: 900_000 },
      ],
      6,
    );

    expect(result.peakBitrate).toBeGreaterThanOrEqual(result.averageBitrate);
  });
});

describe('codecString', () => {
  it.each([
    ['h264', 'High', 31, 'avc1.64001f'],
    ['h264', 'High', 40, 'avc1.640028'],
    ['h264', 'Main', 30, 'avc1.4d401e'],
    ['h264', 'Constrained Baseline', 30, 'avc1.42e01e'],
    ['aac', 'LC', undefined, 'mp4a.40.2'],
    ['aac', 'HE-AAC', undefined, 'mp4a.40.5'],
  ])('%s %s level %s → %s', (codec, profile, level, expected) => {
    expect(codecString(codec, profile, level)).toBe(expected);
  });

  it('refuses a codec HLS here has no string for', () => {
    expect(() => codecString('vp9', undefined, undefined)).toThrow();
  });
});
